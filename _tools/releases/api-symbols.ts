import { relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { type Json, normalizeDeclaration } from "./api-model.ts";
import {
  generateDocumentation,
  type OfflineDocumentation,
} from "./documentation.ts";

type Declaration = {
  location: { filename: string };
  kind: string;
  def?: { tsType?: Json };
};
type Symbol = { name: string; declarations: Declaration[] };
type Import = { importedName: string; originalName?: string; src: string };
type Module = { imports?: Import[]; symbols: Symbol[] };
type Reference = { name: string; imported?: string };
type Target = { filename: string; name?: string };

function record(value: Json | undefined): Record<string, Json> | undefined {
  if (value && typeof value === "object" && !Array.isArray(value)) return value;
}

/** Find names in a type expression, including generic arguments and object types. */
function* references(value: Json | undefined): Generator<Reference> {
  if (Array.isArray(value)) {
    for (const item of value) yield* references(item);
    return;
  }
  const node = record(value);
  if (!node) return;
  if (node.kind === "typeQuery" && typeof node.value === "string") {
    yield { name: node.value };
  }
  const ref = node.kind === "typeRef" ? record(node.value) : undefined;
  if (ref && typeof ref.typeName === "string") {
    const resolution = record(ref.resolution);
    // Type parameters can shadow an imported name. They have no declaration
    // dependency of their own; the containing generic definition is retained.
    if (resolution?.kind !== "typeParam") {
      yield {
        name: ref.typeName,
        imported: resolution?.kind === "import" &&
            typeof resolution.name === "string"
          ? resolution.name
          : undefined,
      };
    }
  }
  for (const [key, item] of Object.entries(node)) {
    if (key !== "resolution" && key !== "location" && key !== "jsDoc") {
      yield* references(item);
    }
  }
}

/** Snapshot local named aliases without pretending to substitute generic types. */
export class DeclarationSnapshots {
  private readonly cache = new Map<string, Module>();
  private readonly rootUrl: string;

  constructor(
    private readonly root: string,
    private readonly offline: false | OfflineDocumentation = false,
  ) {
    this.rootUrl = pathToFileURL(resolve(root) + "/").href;
  }

  private async load(filename: string): Promise<Module> {
    const known = this.cache.get(filename);
    if (known) return known;
    const data = JSON.parse(
      await generateDocumentation(this.root, filename, this.offline),
    );
    if (data.version !== 2) {
      throw new Error("API_SCHEMA: unsupported Deno doc JSON version");
    }
    const module = data.nodes[pathToFileURL(filename).href] as
      | Module
      | undefined;
    if (!Array.isArray(module?.symbols)) {
      throw new Error(`API_MISSING_ENTRYPOINT: ${filename}`);
    }
    this.cache.set(filename, module);
    return module;
  }

  private symbolMap(symbols: Symbol[]): Record<string, Json> {
    return Object.fromEntries(
      symbols.map((symbol): [string, Json] => [
        symbol.name,
        normalizeDeclaration(
          symbol.declarations as unknown as Json,
          this.rootUrl,
        ),
      ]).sort(([a], [b]) => a.localeCompare(b)),
    );
  }

  private target(
    ref: Reference,
    filename: string,
    module: Module,
  ): Target | undefined {
    const [head, member] = ref.name.split(".");
    const binding = module.imports?.find((entry) =>
      entry.importedName === head
    );
    if (binding) {
      // External SDK/dependency declarations remain the responsibility of the
      // installed consumer matrix; never follow them into a machine's cache.
      if (!binding.src.startsWith(this.rootUrl)) return undefined;
      const imported = fileURLToPath(binding.src);
      if (
        relative(this.root, imported).split(/[\\/]/).includes("node_modules")
      ) {
        return undefined;
      }
      return {
        filename: imported,
        name: binding.originalName ?? ref.imported ?? member,
      };
    }
    if (module.symbols.some((symbol) => symbol.name === head)) {
      return { filename, name: head };
    }
  }

  private async targets(declaration: Declaration): Promise<Target[]> {
    if (declaration.kind !== "variable" && declaration.kind !== "typeAlias") {
      return [];
    }
    if (!declaration.location.filename.startsWith(this.rootUrl)) return [];
    const refs = [...references(declaration.def?.tsType)];
    if (!refs.length) return [];
    // A barrel's declaration location belongs to its source module. Reading
    // that module's structured import table preserves renamed package aliases.
    const filename = fileURLToPath(declaration.location.filename);
    const module = await this.load(filename);
    return refs.flatMap((ref) => {
      const target = this.target(ref, filename, module);
      return target ? [target] : [];
    });
  }

  private async collect(
    target: Target,
    found: Map<string, Json>,
  ): Promise<void> {
    const name = target.name ?? "*";
    const key = `${
      relative(this.root, target.filename).replaceAll("\\", "/")
    }#${name}`;
    if (found.has(key)) return;
    const module = await this.load(target.filename);
    const symbols = target.name
      ? module.symbols.filter((symbol) => symbol.name === target.name)
      : module.symbols;
    if (!symbols.length) {
      throw new Error(`API_REFERENCE_MISSING: ${key}`);
    }
    // Mark before traversing to terminate recursive imported alias graphs.
    found.set(
      key,
      target.name
        ? normalizeDeclaration(
          symbols[0].declarations as unknown as Json,
          this.rootUrl,
        )
        : this.symbolMap(symbols),
    );
    for (const symbol of symbols) {
      for (const declaration of symbol.declarations) {
        for (const next of await this.targets(declaration)) {
          await this.collect(next, found);
        }
      }
    }
  }

  /** Keep the original public signatures plus reachable local alias definitions. */
  async snapshot(filename: string): Promise<Record<string, Json>> {
    const module = await this.load(resolve(filename));
    const result = this.symbolMap(module.symbols);
    for (const symbol of module.symbols) {
      const found = new Map<string, Json>();
      for (const declaration of symbol.declarations) {
        for (const target of await this.targets(declaration)) {
          if (!target.name) {
            // Preserve the reviewed namespace representation and change keys.
            result[`${symbol.name}::members`] = this.symbolMap(
              (await this.load(target.filename)).symbols,
            );
          } else {
            await this.collect(target, found);
          }
        }
      }
      if (found.size) {
        result[`${symbol.name}::references`] = Object.fromEntries(
          [...found.entries()].sort(([a], [b]) => a.localeCompare(b)),
        );
      }
    }
    return result;
  }
}
