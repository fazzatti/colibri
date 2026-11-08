import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import { describe, it } from "@std/testing/bdd";
import { dirname, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { type ReleasePlan } from "./model.ts";
import { git } from "./repository.ts";

async function write(
  root: string,
  path: string,
  value: unknown,
): Promise<void> {
  const destination = resolve(root, path);
  await Deno.mkdir(dirname(destination), { recursive: true });
  await Deno.writeTextFile(
    destination,
    typeof value === "string" ? value : JSON.stringify(value, null, 2) + "\n",
  );
}

async function execute(root: string, ...args: string[]) {
  const output = await new Deno.Command(Deno.execPath(), {
    cwd: root,
    args: ["run", "-A", "_tools/releases/api.ts", ...args],
  }).output();
  return {
    success: output.success,
    code: output.code,
    stdout: new TextDecoder().decode(output.stdout),
    stderr: new TextDecoder().decode(output.stderr),
  };
}

/** Exercise the real CLI, Deno declarations and Git baseline in an isolated repo. */
async function fixture(
  run: (root: string, plan: ReleasePlan) => Promise<void>,
): Promise<void> {
  const root = await Deno.realPath(
    await Deno.makeTempDir({ prefix: "colibri-api-report-" }),
  );
  try {
    await write(root, "deno.json", { workspace: ["core"], lock: false });
    await write(root, "core/deno.json", {
      name: "@colibri/core",
      version: "1.0.0",
      exports: "./mod.ts",
    });
    await write(root, "core/mod.ts", "export const existing: number = 1;\n");
    for await (const entry of Deno.readDir(new URL("./", import.meta.url))) {
      if (
        !entry.isFile || !entry.name.endsWith(".ts") ||
        entry.name.endsWith(".test.ts")
      ) continue;
      const file = entry.name;
      await write(
        root,
        `_tools/releases/${file}`,
        await Deno.readTextFile(new URL(file, import.meta.url)),
      );
    }
    await write(
      root,
      "_tools/package-inventory.ts",
      await Deno.readTextFile(
        new URL("../package-inventory.ts", import.meta.url),
      ),
    );
    const update = await execute(root, "--update");
    assertEquals(update.success, true, update.stderr);
    await git(root, "init", "-b", "fixture");
    await git(root, "add", ".");
    await git(
      root,
      "-c",
      "user.name=Colibri fixture",
      "-c",
      "user.email=fixture@example.invalid",
      "-c",
      "commit.gpgsign=false",
      "commit",
      "-m",
      "API fixture baseline",
    );
    const plan: ReleasePlan = {
      schema: 1,
      base: await git(root, "rev-parse", "HEAD"),
      packages: {
        "@colibri/core": {
          bump: "minor",
          reason: "Fixture API addition",
          apiReview: "Fixture reviewed",
        },
      },
    };
    await write(root, "_tools/releases/plan.json", plan);
    await run(root, plan);
  } finally {
    await Deno.remove(root, { recursive: true });
  }
}

/** Commit a genuine source/snapshot pair in the legacy or enriched format. */
async function aliasBaseline(
  root: string,
  plan: ReleasePlan,
  format: "legacy" | "enriched" = "legacy",
  corruptProjection = false,
): Promise<void> {
  await write(
    root,
    "core/model.ts",
    "export class Box<T> { put(value: T): T { return value; } }\n",
  );
  await write(
    root,
    "core/mod.ts",
    [
      'import { Box as InternalBox } from "./model.ts";',
      "export const existing: number = 1;",
      "export const Box: typeof InternalBox<string> = InternalBox<string>;",
      "export type Box = InternalBox<string>;",
      "",
    ].join("\n"),
  );
  const update = await execute(root, "--update");
  assertEquals(update.success, true, update.stderr);
  const path = resolve(root, "_tools/releases/public-api.json");
  const snapshot = JSON.parse(await Deno.readTextFile(path));
  if (format === "legacy") {
    for (const symbols of Object.values(snapshot)) {
      for (const name of Object.keys(symbols as object)) {
        if (name.endsWith("::references")) {
          delete (symbols as Record<string, unknown>)[name];
        }
      }
    }
  }
  if (corruptProjection) delete snapshot["@colibri/core"].existing;
  await write(root, "_tools/releases/public-api.json", snapshot);
  await git(root, "add", ".");
  await git(
    root,
    "-c",
    "user.name=Colibri fixture",
    "-c",
    "user.email=fixture@example.invalid",
    "-c",
    "commit.gpgsign=false",
    "commit",
    "-m",
    "Alias release baseline",
  );
  plan.base = await git(root, "rev-parse", "HEAD");
  plan.packages = {};
  await write(root, "_tools/releases/plan.json", plan);
}

describe("legacy declaration capture migration", () => {
  it("accepts unchanged legacy aliases without inventing a release intent", async () => {
    await fixture(async (root, plan) => {
      await aliasBaseline(root, plan);
      assertEquals((await execute(root, "--update")).success, true);
      const check = await execute(root);
      assertEquals(check.success, true, check.stderr);
      assertEquals(JSON.parse(check.stdout).changes, []);
      const { dependencyResolutionSha256, ...capture } =
        JSON.parse(check.stdout).baselineCapture;
      assert(/^[a-f0-9]{64}$/.test(dependencyResolutionSha256));
      assertEquals(capture, {
        base: plan.base,
        sourceTree: await git(root, "rev-parse", `${plan.base}^{tree}`),
        lockMode: "unlocked-manifests",
        projectionVerified: true,
      });
      assertEquals(
        JSON.parse(
          await Deno.readTextFile(resolve(root, "_tools/releases/plan.json")),
        ).packages,
        {},
      );
    });
  });

  for (const valid of [true, false]) {
    it(`uses a tracked root lock even when config disables it (${valid ? "valid" : "invalid"})`, async () => {
      await fixture(async (root, plan) => {
        await aliasBaseline(root, plan);
        // A dependency-free Deno graph does not write an empty lock itself.
        await write(
          root,
          "deno.lock",
          valid ? { version: "5" } : "invalid lock fixture",
        );
        await git(root, "add", "deno.lock");
        await git(
          root,
          "-c",
          "user.name=Colibri fixture",
          "-c",
          "user.email=fixture@example.invalid",
          "-c",
          "commit.gpgsign=false",
          "commit",
          "-m",
          "Tracked root lock fixture",
        );
        plan.base = await git(root, "rev-parse", "HEAD");
        await write(root, "_tools/releases/plan.json", plan);
        assertEquals((await execute(root, "--update")).success, true);
        const check = await execute(root);
        const report = JSON.parse(check.stdout);
        assertEquals(check.success, valid, check.stderr);
        if (valid) {
          assertEquals(report.changes, []);
          assertEquals(report.baselineCapture.lockMode, "tracked-root-lock");
          assertEquals(report.baselineCapture.base, plan.base);
        } else {
          assertStringIncludes(report.error, "API_BASELINE_CAPTURE_FAILED");
          assertEquals(report.changes, []);
        }
      });
    });
  }

  it("hashes cached dependencies reachable only through a secondary entrypoint", async () => {
    await fixture(async (root, plan) => {
      await write(root, "core/deno.json", {
        name: "@colibri/core",
        version: "1.0.0",
        exports: { ".": "./mod.ts", "./secondary": "./secondary.ts" },
      });
      await write(
        root,
        "core/secondary.ts",
        "export type Secondary = string;\n",
      );
      await aliasBaseline(root, plan);
      assertEquals((await execute(root, "--update")).success, true);
      const before = await execute(root);
      assertEquals(before.success, true, before.stderr);
      await write(
        root,
        "core/secondary.ts",
        'import "jsr:@std/assert@1.0.19/assert";\nexport type Secondary = string;\n',
      );
      await aliasBaseline(root, plan);
      assertEquals((await execute(root, "--update")).success, true);
      const after = await execute(root);
      assertEquals(after.success, true, after.stderr);
      assertEquals(JSON.parse(after.stdout).changes, []);
      assert(
        JSON.parse(before.stdout).baselineCapture.dependencyResolutionSha256 !==
          JSON.parse(after.stdout).baselineCapture.dependencyResolutionSha256,
        "Secondary JSR dependencies must contribute to the resolution hash",
      );
    });
  });

  for (const format of ["legacy", "enriched"] as const) {
    it(`requires review of a hidden member change against a ${format} release`, async () => {
      await fixture(async (root, plan) => {
        await aliasBaseline(root, plan, format);
        await write(
          root,
          "core/model.ts",
          "export class Box<T> { put(value: T, count: number): T { void count; return value; } }\n",
        );
        assertEquals((await execute(root, "--update")).success, true);
        const check = await execute(root);
        assertEquals(check.success, false);
        const report = JSON.parse(check.stdout);
        assertStringIncludes(report.error, "API_REVIEW_MISSING");
        assertEquals(report.changes, [{
          entrypoint: "@colibri/core",
          symbol: "Box::references",
          kind: "changed",
        }]);
      });
    });
  }

  it("rejects a legacy capture whose original projection disagrees with its source", async () => {
    await fixture(async (root, plan) => {
      await aliasBaseline(root, plan, "legacy", true);
      assertEquals((await execute(root, "--update")).success, true);
      const check = await execute(root);
      assertEquals(check.success, false);
      assertStringIncludes(
        JSON.parse(check.stdout).error,
        "API_BASELINE_CAPTURE_MISMATCH",
      );
      assertEquals(JSON.parse(check.stdout).changes, []);
    });
  });

  it("fails closed when historical dependencies are absent from the offline cache", async () => {
    await fixture(async (root, plan) => {
      await aliasBaseline(root, plan);
      await write(
        root,
        "core/model.ts",
        'export { Box } from "http://127.0.0.1:9/uncached-baseline.ts";\n',
      );
      await git(root, "add", "core/model.ts");
      await git(
        root,
        "-c",
        "user.name=Colibri fixture",
        "-c",
        "user.email=fixture@example.invalid",
        "-c",
        "commit.gpgsign=false",
        "commit",
        "-m",
        "Missing historical cache fixture",
      );
      plan.base = await git(root, "rev-parse", "HEAD");
      await write(root, "_tools/releases/plan.json", plan);
      await write(
        root,
        "core/model.ts",
        "export class Box<T> { put(value: T): T { return value; } }\n",
      );
      assertEquals((await execute(root, "--update")).success, true);
      const check = await execute(root);
      assertEquals(check.success, false);
      assertStringIncludes(
        JSON.parse(check.stdout).error,
        "API_BASELINE_CAPTURE_FAILED",
      );
      assertEquals(JSON.parse(check.stdout).changes, []);
    });
  });
});

describe("API CLI reports survive failed checks", () => {
  it("detects a breaking named generic constructor alias hidden from public Deno doc", async () => {
    await fixture(async (root) => {
      await write(
        root,
        "core/model.ts",
        `
/** @internal */
export class Box<T> {
  /** Store a value. */
  put(value: T): T { return value; }
}
/** @internal */
export interface Snapshots<T> { restore(value: T): Promise<Box<T>>; }
`,
      );
      await write(
        root,
        "core/mod.ts",
        `
import { Box as InternalBox, type Snapshots as InternalSnapshots } from "./model.ts";
export const existing: number = 1;
/** Public specialized constructor. */
export const Box: typeof InternalBox<string> = InternalBox<string>;
/** Public specialized instance. */
export type Box = InternalBox<string>;
/** Public generic snapshot contract. */
export type Snapshots = InternalSnapshots<string>;
`,
      );
      await write(
        root,
        "consumer.ts",
        `
import { Box, type Snapshots } from "./core/mod.ts";
const value: string = new Box().put("value");
const restore = (snapshots: Snapshots): ((state: string) => Promise<Box>) => snapshots.restore;
void value; void restore;
`,
      );
      const checkConsumer = async () => {
        const result = await new Deno.Command(Deno.execPath(), {
          cwd: root,
          args: ["check", "--cached-only", "consumer.ts"],
        }).output();
        return {
          success: result.success,
          error: new TextDecoder().decode(result.stderr),
        };
      };
      assertEquals((await checkConsumer()).success, true);
      assertEquals((await execute(root, "--update")).success, true);
      const stable = await execute(root);
      assertEquals(stable.success, true, stable.stderr);
      await write(
        root,
        "core/model.ts",
        `
/** @internal */
export class Box<T> {
  /** Store a value with the new required count. */
  put(value: T, count: number): T { void count; return value; }
}
/** @internal */
export interface Snapshots<T> { restore(value: T): Promise<Box<T>>; }
`,
      );
      const brokenConsumer = await checkConsumer();
      assertEquals(brokenConsumer.success, false);
      assertStringIncludes(
        brokenConsumer.error,
        "Expected 2 arguments, but got 1",
      );
      const changed = await execute(root);
      assertEquals(
        changed.success,
        false,
        "The API guard must detect the same breaking method change as its consumer",
      );
      const report = JSON.parse(changed.stdout);
      assertStringIncludes(report.error, "API_UNREVIEWED");
      assert(
        report.unreviewed.some((change: { kind: string }) =>
          change.kind === "changed"
        ),
      );
    });
  });

  it("captures imported generic interface members and recursive renamed alias chains deterministically", async () => {
    await fixture(async (root) => {
      await write(
        root,
        "core/node.ts",
        `
import type { Link } from "./link.ts";
export type Node<T> = { value: T; next: Link<T> | null };
export interface Snapshots<T> { restore(value: T): Promise<Node<T>>; }
`,
      );
      await write(
        root,
        "core/link.ts",
        `
import type { Node } from "./node.ts";
export type Link<T> = { previous: Node<T>; tag: string };
`,
      );
      await write(
        root,
        "core/aliases.ts",
        `
import type { Node as InternalNode, Snapshots as InternalSnapshots } from "./node.ts";
export type Node<T> = InternalNode<T>;
export type Snapshots<T> = InternalSnapshots<T>;
`,
      );
      await write(
        root,
        "core/mod.ts",
        `
import type { Node as RenamedNode, Snapshots as RenamedSnapshots } from "./aliases.ts";
export const existing: number = 1;
export type Node = RenamedNode<string>;
export type Snapshots = RenamedSnapshots<string>;
`,
      );
      assertEquals((await execute(root, "--update")).success, true);
      const before = await Deno.readTextFile(
        resolve(root, "_tools/releases/public-api.json"),
      );
      assertEquals((await execute(root, "--update")).success, true);
      assertEquals(
        await Deno.readTextFile(
          resolve(root, "_tools/releases/public-api.json"),
        ),
        before,
      );
      assertEquals(before.includes(pathToFileURL(root).href), false);
      await write(
        root,
        "core/link.ts",
        `
import type { Node } from "./node.ts";
export type Link<T> = { previous: Node<T>; tag: number };
`,
      );
      const changed = await execute(root);
      assertEquals(
        changed.success,
        false,
        "Recursive imported alias member changes must be reviewed",
      );
      assertStringIncludes(JSON.parse(changed.stdout).error, "API_UNREVIEWED");
      assertEquals((await execute(root, "--update")).success, true);
      await write(
        root,
        "core/node.ts",
        `
import type { Link } from "./link.ts";
export type Node<T> = { value: T; next: Link<T> | null };
export interface Snapshots<T> { restore(value: T, count: number): Promise<Node<T>>; }
`,
      );
      const interfaceChanged = await execute(root);
      assertEquals(
        interfaceChanged.success,
        false,
        "Named interface member changes must be reviewed",
      );
      assertStringIncludes(
        JSON.parse(interfaceChanged.stdout).error,
        "API_UNREVIEWED",
      );
    });
  });

  it("preserves namespace typeof member snapshots and detects their drift", async () => {
    await fixture(async (root) => {
      await write(
        root,
        "core/members.ts",
        "export function read(): number { return 1; }\n",
      );
      await write(
        root,
        "core/mod.ts",
        'import * as Internal from "./members.ts";\nexport const existing: number = 1;\nexport const Members: typeof Internal = Internal;\n',
      );
      assertEquals((await execute(root, "--update")).success, true);
      const before = JSON.parse(
        await Deno.readTextFile(
          resolve(root, "_tools/releases/public-api.json"),
        ),
      );
      assert(Array.isArray(before["@colibri/core"]["Members::members"].read));
      await write(
        root,
        "core/members.ts",
        'export function read(): string { return "changed"; }\n',
      );
      const changed = await execute(root);
      assertEquals(changed.success, false);
      assert(
        JSON.parse(changed.stdout).unreviewed.some((item: { symbol: string }) =>
          item.symbol === "Members::members"
        ),
      );
    });
  });

  it("stores portable targets for real namespace re-export declarations", async () => {
    await fixture(async (root) => {
      await write(root, "core/values.ts", "export type Value = string;\n");
      await write(
        root,
        "core/mod.ts",
        'export const existing: number = 1;\nexport * from "./values.ts";\nexport * as Types from "./values.ts";\n',
      );
      const update = await execute(root, "--update");
      assertEquals(update.success, true, update.stderr);
      const snapshot = await Deno.readTextFile(
        resolve(root, "_tools/releases/public-api.json"),
      );
      assertStringIncludes(snapshot, '"filename": "core/values.ts"');
      assertEquals(snapshot.includes(pathToFileURL(root).href), false);
      const check = await execute(root);
      assertEquals(check.success, true, check.stderr);
      assertEquals(JSON.parse(check.stdout).unreviewed, []);
    });
  });

  it("emits valid JSON and exits successfully for reviewed declarations", async () => {
    await fixture(async (root) => {
      const output = await execute(root);
      assertEquals(output.success, true, output.stderr);
      assertEquals(JSON.parse(output.stdout), {
        toolchain: Deno.version,
        changes: [],
        unreviewed: [],
      });
    });
  });

  it("reports unreviewed declarations before exiting unsuccessfully", async () => {
    await fixture(async (root) => {
      await write(
        root,
        "core/mod.ts",
        "export const existing: number = 1;\nexport const added: number = 2;\n",
      );
      const output = await execute(root);
      assertEquals(output.success, false);
      assert(output.code !== 0);
      const report = JSON.parse(output.stdout);
      assertEquals(report.unreviewed, [{
        entrypoint: "@colibri/core",
        symbol: "added",
        kind: "added",
      }]);
      assertStringIncludes(report.error, "API_UNREVIEWED");
      assertStringIncludes(output.stderr, "API_UNREVIEWED");
    });
  });

  it("preserves baseline changes when release intent lacks API approval", async () => {
    await fixture(async (root, plan) => {
      await write(
        root,
        "core/mod.ts",
        "export const existing: number = 1;\nexport const added: number = 2;\n",
      );
      assertEquals((await execute(root, "--update")).success, true);
      delete plan.packages["@colibri/core"].apiReview;
      await write(root, "_tools/releases/plan.json", plan);
      const failed = await execute(root);
      assertEquals(failed.success, false);
      const report = JSON.parse(failed.stdout);
      assertEquals(report.changes, [{
        entrypoint: "@colibri/core",
        symbol: "added",
        kind: "added",
      }]);
      assertStringIncludes(report.error, "API_REVIEW_MISSING");
      assertStringIncludes(failed.stderr, "API_REVIEW_MISSING");

      plan.packages["@colibri/core"].apiReview = "Explicitly reviewed";
      await write(root, "_tools/releases/plan.json", plan);
      const approved = await execute(root);
      assertEquals(approved.success, true, approved.stderr);
      assertEquals(JSON.parse(approved.stdout).changes, report.changes);
    });
  });

  it("retains the major-release requirement and reports removed symbols", async () => {
    await fixture(async (root, plan) => {
      await write(
        root,
        "core/mod.ts",
        "export const replacement: number = 2;\n",
      );
      assertEquals((await execute(root, "--update")).success, true);
      const failed = await execute(root);
      assertEquals(failed.success, false);
      const report = JSON.parse(failed.stdout);
      assertEquals(report.changes[0], {
        entrypoint: "@colibri/core",
        symbol: "existing",
        kind: "removed",
      });
      assertStringIncludes(report.error, "API_REMOVAL_REQUIRES_MAJOR");
      assertStringIncludes(failed.stderr, "API_REMOVAL_REQUIRES_MAJOR");

      plan.packages["@colibri/core"].bump = "major";
      await write(root, "_tools/releases/plan.json", plan);
      const approved = await execute(root);
      assertEquals(approved.success, true, approved.stderr);
      assertEquals(JSON.parse(approved.stdout).changes, report.changes);
    });
  });

  it("emits diagnostics even when declaration generation cannot complete", async () => {
    await fixture(async (root) => {
      await write(root, "core/mod.ts", "export type Broken = ;\n");
      const output = await execute(root);
      assertEquals(output.success, false);
      assertStringIncludes(JSON.parse(output.stdout).error, "API_DOC_FAILED");
      assertStringIncludes(output.stderr, "API_DOC_FAILED");
    });
  });

  it("keeps update-mode failures on stderr without claiming a check report", async () => {
    await fixture(async (root) => {
      await write(root, "core/mod.ts", "export type Broken = ;\n");
      const output = await execute(root, "--update");
      assertEquals(output.success, false);
      assertEquals(output.stdout, "");
      assertStringIncludes(output.stderr, "API_DOC_FAILED");
    });
  });

  it("uploads reports after failures without running when their producer was skipped", async () => {
    const workflow = await Deno.readTextFile(
      new URL("../../.github/workflows/deno.yml", import.meta.url),
    );
    assertStringIncludes(
      workflow,
      "      - name: Check reviewed public declarations\n        id: public-api\n",
    );
    assertStringIncludes(
      workflow,
      "      - name: Upload public API change report\n        if: ${{ !cancelled() && steps.public-api.outcome != 'skipped' }}\n",
    );
    assertStringIncludes(
      workflow,
      'run: deno task release:api:check > "${{ runner.temp }}/public-api-changes.json"',
    );
  });
});
