/** Project legacy captures from immutable release source, never current source. */
import { relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { readPackageInventory } from "../package-inventory.ts";
import { type ApiSnapshot, compareApis } from "./api-model.ts";
import { DeclarationSnapshots } from "./api-symbols.ts";
import { git } from "./repository.ts";
import {
  documentationLockArgs,
  type OfflineDocumentation,
} from "./documentation.ts";

/** Provenance of the successfully verified capture-only migration. */
export interface BaselineCapture {
  base: string;
  sourceTree: string;
  lockMode: "tracked-root-lock" | "unlocked-manifests";
  dependencyResolutionSha256: string;
  projectionVerified: true;
}

/** Deterministic dependency identities, excluding machine-specific cache paths. */
function canonicalGraph(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalGraph);
  if (value === null || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.entries(value).filter(([key]) => key !== "localPath")
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([key, item]) => [key, canonicalGraph(item)]),
  );
}

async function dependencyResolution(
  source: string,
  entrypoints: readonly string[],
  mode: OfflineDocumentation,
): Promise<string> {
  const graphs: unknown[] = [];
  for (const entrypoint of entrypoints) {
    const output = await new Deno.Command(Deno.execPath(), {
      cwd: source,
      args: [
        "info",
        "--json",
        "--deny-import",
        "--node-modules-dir=none",
        ...documentationLockArgs(mode),
        entrypoint,
      ],
      env: {
        HTTP_PROXY: "http://127.0.0.1:9",
        HTTPS_PROXY: "http://127.0.0.1:9",
        NO_PROXY: "",
      },
    }).output();
    if (!output.success) {
      throw new Error(
        `Historical dependency graph unavailable: ${
          new TextDecoder().decode(output.stderr)
        }`,
      );
    }
    const graph = JSON.parse(new TextDecoder().decode(output.stdout));
    const rootUrl = pathToFileURL(entrypoint).href;
    if (
      graph?.version !== 1 || !Array.isArray(graph.roots) ||
      graph.roots.length !== 1 || graph.roots[0] !== rootUrl ||
      !Array.isArray(graph.modules) || !graph.modules.length ||
      graph.modules.some((
        module: { kind?: unknown; specifier?: unknown; error?: unknown } | null,
      ) =>
        module === null || typeof module.kind !== "string" ||
        typeof module.specifier !== "string" || module.error !== undefined
      ) || !graph.modules.some((module: { specifier: string }) =>
        module.specifier === rootUrl
      )
    ) {
      throw new Error("Invalid historical dependency graph roots/modules");
    }
    const modules: {
      kind: string;
      specifier: string;
      npmPackage?: unknown;
      dependencies?: unknown;
    }[] = graph.modules;
    const usesJsr = modules.some((module) =>
      module.specifier.startsWith("https://jsr.io/") ||
      module.specifier.startsWith("jsr:")
    );
    const usesNpm = modules.some((module) =>
      module.kind === "npm" || module.specifier.startsWith("npm:")
    );
    const packageMaps: Record<string, unknown> = {};
    for (
      const [key, required] of [["packages", usesJsr], [
        "npmPackages",
        usesNpm,
      ]] as const
    ) {
      const value = graph[key];
      // Pinned Deno omits JSR maps in dependency-free graphs. Their absence is
      // valid only when no corresponding resolved module is present.
      if (value === undefined && !required) {
        packageMaps[key] = {};
      } else if (
        value === null || typeof value !== "object" || Array.isArray(value)
      ) {
        throw new Error(`Historical dependency graph omits ${key}`);
      } else packageMaps[key] = value;
    }
    graphs.push({
      entrypoint: relative(source, entrypoint),
      ...packageMaps,
      modules: modules.filter((module) =>
        !module.specifier.startsWith("file:")
      )
        .map(({ kind, specifier, npmPackage, dependencies }) => ({
          kind,
          specifier,
          npmPackage,
          dependencies,
        })),
    });
  }
  const canonical = JSON.stringify(canonicalGraph(graphs));
  const digest = new Uint8Array(
    await crypto.subtle.digest("SHA-256", new TextEncoder().encode(canonical)),
  );
  return Array.from(digest, (byte) => byte.toString(16).padStart(2, "0")).join(
    "",
  );
}

function hasReferences(snapshot: ApiSnapshot): boolean {
  return Object.values(snapshot).some((symbols) =>
    Object.keys(symbols).some((name) => name.endsWith("::references"))
  );
}

function legacyProjection(snapshot: ApiSnapshot): ApiSnapshot {
  return Object.fromEntries(
    Object.entries(snapshot).map(([entrypoint, symbols]) => [
      entrypoint,
      Object.fromEntries(
        Object.entries(symbols).filter(([name]) =>
          !name.endsWith("::references")
        ),
      ),
    ]),
  );
}

async function extract(
  root: string,
  ref: string,
  destination: string,
): Promise<void> {
  const archive = await new Deno.Command("git", {
    cwd: root,
    args: ["archive", "--format=tar", ref],
  }).output();
  if (!archive.success) throw new Error(`Git archive failed: ${ref}`);
  const tar = new Deno.Command("tar", {
    args: ["-xf", "-", "-C", destination],
    stdin: "piped",
    stdout: "null",
    stderr: "piped",
  }).spawn();
  const writer = tar.stdin.getWriter();
  await writer.write(archive.stdout);
  await writer.close();
  const result = await tar.output();
  if (!result.success) {
    throw new Error(
      `Git archive extraction failed: ${
        new TextDecoder().decode(result.stderr)
      }`,
    );
  }
}

/** Export attributes and transforms cannot silently change the release source. */
async function verifyTree(
  root: string,
  ref: string,
  destination: string,
): Promise<void> {
  const tree = await git(root, "ls-tree", "-rz", ref);
  const encoder = new TextEncoder();
  for (const entry of tree.split("\0").filter(Boolean)) {
    const separator = entry.indexOf("\t");
    const [mode, type, expected] = entry.slice(0, separator).split(" ");
    const path = entry.slice(separator + 1);
    if (type !== "blob" || !["100644", "100755"].includes(mode)) {
      throw new Error(`Unsupported release source entry: ${path} (${mode})`);
    }
    const bytes = await Deno.readFile(resolve(destination, path));
    const header = encoder.encode(`blob ${bytes.length}\0`);
    const object = new Uint8Array(header.length + bytes.length);
    object.set(header);
    object.set(bytes, header.length);
    const algorithm = expected.length === 40 ? "SHA-1" : "SHA-256";
    const digest = new Uint8Array(
      await crypto.subtle.digest(algorithm, object),
    );
    const actual = Array.from(
      digest,
      (byte) => byte.toString(16).padStart(2, "0"),
    ).join("");
    if (actual !== expected) {
      throw new Error(`Release source blob mismatch: ${path}`);
    }
  }
}

async function capture(
  source: string,
  mode: OfflineDocumentation,
): Promise<{ snapshot: ApiSnapshot; dependencyResolutionSha256: string }> {
  const packages = await readPackageInventory(source);
  const paths = packages.flatMap((pkg) =>
    Object.values(pkg.exports).map((path) => resolve(source, pkg.root, path))
  );
  // Deno doc lacks --cached-only. Preflight the exact historical graph, then use
  // deny-import and a blocked child-only proxy for every documentation process.
  const check = await new Deno.Command(Deno.execPath(), {
    cwd: source,
    args: [
      "check",
      "--cached-only",
      ...documentationLockArgs(mode),
      "--node-modules-dir=none",
      ...paths,
    ],
  }).output();
  if (!check.success) {
    throw new Error(
      `Historical graph unavailable in offline cache: ${
        new TextDecoder().decode(check.stderr)
      }`,
    );
  }
  const dependencyResolutionSha256 = await dependencyResolution(
    source,
    paths,
    mode,
  );
  const declarations = new DeclarationSnapshots(source, mode);
  const result: ApiSnapshot = {};
  for (const pkg of packages) {
    for (const [name, path] of Object.entries(pkg.exports)) {
      const entrypoint = `${pkg.name}${name === "." ? "" : name.slice(1)}`;
      result[entrypoint] = await declarations.snapshot(
        resolve(source, pkg.root, path),
      );
    }
  }
  if (
    await dependencyResolution(source, paths, mode) !==
      dependencyResolutionSha256
  ) {
    throw new Error("Historical dependency resolution changed during capture");
  }
  return { snapshot: result, dependencyResolutionSha256 };
}

/** Already-enriched and absent baselines keep their ordinary strict comparison. */
export async function releaseBaseline(
  root: string,
  ref: string,
  stored: ApiSnapshot,
  captured?: (report: BaselineCapture) => void,
): Promise<ApiSnapshot> {
  if (!Object.keys(stored).length || hasReferences(stored)) return stored;
  const source = await Deno.realPath(
    await Deno.makeTempDir({ prefix: "colibri-api-baseline-" }),
  );
  let projected: ApiSnapshot;
  let dependencyResolutionSha256: string;
  const sourceTree = await git(root, "rev-parse", `${ref}^{tree}`);
  const trackedLock = await git(
    root,
    "ls-tree",
    "--name-only",
    ref,
    "--",
    "deno.lock",
  );
  const mode: OfflineDocumentation = trackedLock ? "frozen" : "unlocked";
  try {
    await extract(root, ref, source);
    await verifyTree(root, ref, source);
    const result = await capture(source, mode);
    projected = result.snapshot;
    dependencyResolutionSha256 = result.dependencyResolutionSha256;
    await verifyTree(root, ref, source);
  } catch (cause) {
    throw new Error(
      `API_BASELINE_CAPTURE_FAILED: ${ref}: ${
        cause instanceof Error ? cause.message : String(cause)
      }`,
      { cause },
    );
  } finally {
    await Deno.remove(source, { recursive: true });
  }
  const mismatch = compareApis(stored, legacyProjection(projected));
  if (mismatch.length) {
    throw new Error(
      `API_BASELINE_CAPTURE_MISMATCH: ${ref}: ${JSON.stringify(mismatch)}`,
    );
  }
  if (hasReferences(projected)) {
    captured?.({
      base: ref,
      sourceTree,
      lockMode: trackedLock ? "tracked-root-lock" : "unlocked-manifests",
      dependencyResolutionSha256,
      projectionVerified: true,
    });
  }
  return projected;
}
