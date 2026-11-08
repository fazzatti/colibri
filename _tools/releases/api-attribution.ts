/** Attribute reference-only drift without hiding any public declaration changes. */
import { isAbsolute, relative, resolve } from "node:path";
import { type WorkspacePackage } from "../package-inventory.ts";
import { type ApiChange, type ApiSnapshot, type Json } from "./api-model.ts";
import { type ReleasePlan } from "./model.ts";
import { colibriDependencies } from "./repository.ts";

/** A complete reference record reviewed by another direct workspace provider. */
export type ReferenceAttribution = {
  entrypoint: string;
  symbol: string;
  provider: string;
  targets: string[];
};

function record(value: Json | undefined): Record<string, Json> | undefined {
  if (value !== null && typeof value === "object" && !Array.isArray(value)) {
    return value;
  }
}

function targetProvider(
  root: string,
  target: string,
  packages: readonly WorkspacePackage[],
): WorkspacePackage | undefined {
  const separator = target.lastIndexOf("#");
  if (separator <= 0 || separator === target.length - 1) return;
  const file = target.slice(0, separator);
  if (isAbsolute(file) || relative(root, resolve(root, file)) !== file) return;
  const owners = packages.filter((pkg) => file.startsWith(`${pkg.root}/`));
  if (owners.length === 1) return owners[0];
}

function attribute(
  root: string,
  before: ApiSnapshot,
  after: ApiSnapshot,
  change: ApiChange,
  owner: WorkspacePackage,
  dependencies: Record<string, string>,
  packages: readonly WorkspacePackage[],
  plan: ReleasePlan,
): ReferenceAttribution[] {
  if (change.kind !== "changed" || !change.symbol.endsWith("::references")) {
    return [];
  }
  const previous = record(before[change.entrypoint]?.[change.symbol]);
  const current = record(after[change.entrypoint]?.[change.symbol]);
  if (!previous || !current) return [];
  const keys = Object.keys(previous).sort();
  if (JSON.stringify(keys) !== JSON.stringify(Object.keys(current).sort())) {
    return [];
  }
  const targets = keys.filter((key) =>
    JSON.stringify(previous[key]) !== JSON.stringify(current[key])
  );
  const providers = new Map<string, string[]>();
  for (const target of targets) {
    const provider = targetProvider(root, target, packages);
    if (
      !provider || provider.name === owner.name ||
      !Object.hasOwn(dependencies, provider.name) ||
      !plan.packages[provider.name]?.apiReview?.trim()
    ) return [];
    const known = providers.get(provider.name) ?? [];
    known.push(target);
    providers.set(provider.name, known);
  }
  return [...providers].sort(([a], [b]) => a.localeCompare(b)).map(
    ([provider, targets]) => ({
      entrypoint: change.entrypoint,
      symbol: change.symbol,
      provider,
      targets,
    }),
  );
}

/** Every changed target must satisfy the same direct-dependency review policy. */
export async function referenceAttributions(
  root: string,
  before: ApiSnapshot,
  after: ApiSnapshot,
  changes: readonly ApiChange[],
  packages: readonly WorkspacePackage[],
  plan: ReleasePlan,
): Promise<ReferenceAttribution[]> {
  const declarations = new Map(
    await Promise.all(packages.map(async (pkg) => {
      const manifest = JSON.parse(
        await Deno.readTextFile(resolve(root, pkg.root, "deno.json")),
      );
      return [pkg.name, colibriDependencies(manifest)] as const;
    })),
  );
  return changes.flatMap((change) => {
    const owner = packages.find((pkg) =>
      change.entrypoint === pkg.name ||
      change.entrypoint.startsWith(`${pkg.name}/`)
    );
    if (!owner) return [];
    return attribute(
      root,
      before,
      after,
      change,
      owner,
      declarations.get(owner.name)!,
      packages,
      plan,
    );
  });
}
