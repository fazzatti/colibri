/** Generate declarations using one pinned compiler, independent of runtime lanes. */
import { resolve } from "node:path";
import { readPackageInventory } from "../package-inventory.ts";
import { type ApiChange, type ApiSnapshot, compareApis } from "./api-model.ts";
import { readPlan } from "./model.ts";
import { DeclarationSnapshots } from "./api-symbols.ts";
import { type BaselineCapture, releaseBaseline } from "./api-baseline.ts";
import {
  type ReferenceAttribution,
  referenceAttributions,
} from "./api-attribution.ts";
import { git, planPath, repositoryRoot } from "./repository.ts";

const update = Deno.args.includes("--update");
const report = {
  toolchain: Deno.version,
  changes: [] as ApiChange[],
  unreviewed: [] as ApiChange[],
  baselineCapture: undefined as BaselineCapture | undefined,
  referenceAttributions: undefined as ReferenceAttribution[] | undefined,
};

try {
  if (Deno.version.deno !== "2.9.6") {
    throw new Error(
      "API_TOOLCHAIN: use Deno 2.9.6 to generate or check declaration snapshots",
    );
  }
  const baselinePath = "_tools/releases/public-api.json";
  const packages = await readPackageInventory(repositoryRoot);
  const declarations = new DeclarationSnapshots(repositoryRoot);
  const current: ApiSnapshot = {};
  for (const pkg of packages) {
    for (const [name, path] of Object.entries(pkg.exports)) {
      const absolute = resolve(repositoryRoot, pkg.root, path);
      const entrypoint = `${pkg.name}${name === "." ? "" : name.slice(1)}`;
      current[entrypoint] = await declarations.snapshot(absolute);
    }
  }
  const serialized = JSON.stringify(current, null, 2) + "\n";
  if (update) {
    await Deno.writeTextFile(resolve(repositoryRoot, baselinePath), serialized);
    console.log(
      "Public declarations updated. Review the diff and document API decisions in the release plan.",
    );
  } else {
    const approved = JSON.parse(
      await Deno.readTextFile(resolve(repositoryRoot, baselinePath)),
    );
    const unreviewed = compareApis(approved, current);
    report.unreviewed = unreviewed;
    if (unreviewed.length) {
      throw new Error(
        `API_UNREVIEWED: ${
          JSON.stringify(unreviewed)
        }; run release:api:update and review the declaration diff`,
      );
    }
    const plan = readPlan(
      await Deno.readTextFile(resolve(repositoryRoot, planPath)),
    );
    const exists = await git(
      repositoryRoot,
      "ls-tree",
      "--name-only",
      plan.base,
      "--",
      baselinePath,
    );
    const before = exists
      ? JSON.parse(
        await git(repositoryRoot, "show", `${plan.base}:${baselinePath}`),
      )
      : {};
    const baseline = await releaseBaseline(
      repositoryRoot,
      plan.base,
      before,
      (capture) => {
        report.baselineCapture = capture;
      },
    );
    const changes = compareApis(baseline, current);
    report.changes = changes;
    const attributions = await referenceAttributions(
      repositoryRoot,
      baseline,
      current,
      changes,
      packages,
      plan,
    );
    if (attributions.length) report.referenceAttributions = attributions;
    const reviewedReferences = new Set(
      attributions.map((item) =>
        JSON.stringify([item.entrypoint, item.symbol])
      ),
    );
    for (const pkg of packages) {
      const relevant = changes.filter((change) =>
        (change.entrypoint === pkg.name ||
          change.entrypoint.startsWith(`${pkg.name}/`)) &&
        !reviewedReferences.has(
          JSON.stringify([change.entrypoint, change.symbol]),
        )
      );
      if (!relevant.length) continue;
      const intent = plan.packages[pkg.name];
      if (!intent?.apiReview) {
        throw new Error(`API_REVIEW_MISSING: ${pkg.name}`);
      }
      if (
        relevant.some((change) => change.kind === "removed") &&
        Number(pkg.version.split(".")[0]) > 0 && intent.bump !== "major"
      ) {
        throw new Error(`API_REMOVAL_REQUIRES_MAJOR: ${pkg.name}`);
      }
    }
    console.log(JSON.stringify(report, null, 2));
  }
} catch (error) {
  // Keep stdout machine-readable even when validation stops before completion.
  // Rethrowing preserves the non-zero exit status and the original stderr stack.
  if (!update) {
    console.log(JSON.stringify(
      {
        ...report,
        error: error instanceof Error ? error.message : String(error),
      },
      null,
      2,
    ));
  }
  throw error;
}
