import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import { describe, it } from "@std/testing/bdd";
import { dirname, resolve } from "node:path";
import { git } from "./repository.ts";

type Scenario =
  | "provider"
  | "undeclared"
  | "transitive"
  | "unknown"
  | "local"
  | "mixed"
  | "missing-review"
  | "added-target"
  | "removed-target"
  | "direct-export";

async function write(
  root: string,
  path: string,
  value: unknown,
): Promise<void> {
  const filename = resolve(root, path);
  await Deno.mkdir(dirname(filename), { recursive: true });
  await Deno.writeTextFile(
    filename,
    typeof value === "string" ? value : JSON.stringify(value, null, 2) + "\n",
  );
}

async function execute(root: string, ...args: string[]) {
  const output = await new Deno.Command(Deno.execPath(), {
    cwd: root,
    args: [
      "run",
      "--cached-only",
      "--node-modules-dir=none",
      "-A",
      "_tools/releases/api.ts",
      ...args,
    ],
  }).output();
  return {
    success: output.success,
    stdout: new TextDecoder().decode(output.stdout),
    stderr: new TextDecoder().decode(output.stderr),
  };
}

/** Actual workspace manifests, compiler declarations and immutable Git baseline. */
async function fixture(
  scenario: Scenario,
  run: (root: string) => Promise<void>,
): Promise<void> {
  const root = await Deno.realPath(
    await Deno.makeTempDir({ prefix: "colibri-api-attribution-" }),
  );
  try {
    await write(root, "deno.json", {
      workspace: ["core", "dependent", "other"],
      lock: false,
    });
    for (const name of ["core", "dependent", "other"]) {
      await write(root, `${name}/deno.json`, {
        name: `@colibri/${name}`,
        version: "1.0.0",
        exports: "./mod.ts",
        imports: name === "dependent"
          ? scenario === "undeclared"
            ? {}
            : scenario === "transitive"
            ? { "@colibri/other": "jsr:@colibri/other@^1.0.0" }
            : { "@colibri/core": "jsr:@colibri/core@^1.0.0" }
          : name === "other"
          ? { "@colibri/core": "jsr:@colibri/core@^1.0.0" }
          : {},
      });
    }
    await write(
      root,
      "core/model.ts",
      "export interface Details { value: string }\n",
    );
    await write(
      root,
      "core/extra.ts",
      "export interface Extra { extra: string }\n",
    );
    await write(
      root,
      "core/mod.ts",
      [
        'import type { Details } from "./model.ts";',
        ...(scenario === "removed-target"
          ? ['import type { Extra } from "./extra.ts";']
          : []),
        `export type Provider = Details${
          scenario === "removed-target" ? " & Extra" : ""
        };`,
      ].join("\n"),
    );
    await write(root, "other/mod.ts", "export const unrelated: number = 1;\n");
    await write(root, "loose.ts", "export interface Loose { value: string }\n");
    await write(
      root,
      "dependent/local.ts",
      "export interface Local { local: string }\n",
    );
    await write(
      root,
      "dependent/mod.ts",
      [
        'import type { Provider } from "../core/mod.ts";',
        'import type { Local } from "./local.ts";',
        'import type { Loose } from "../loose.ts";',
        `export type Input = ${
          scenario === "unknown"
            ? "Loose"
            : scenario === "local"
            ? "Local"
            : scenario === "mixed"
            ? "Provider & Local"
            : "Provider"
        };`,
        "export const stable: number = 1;",
      ].join("\n"),
    );
    for await (const entry of Deno.readDir(new URL("./", import.meta.url))) {
      if (
        !entry.isFile || !entry.name.endsWith(".ts") ||
        entry.name.endsWith(".test.ts")
      ) continue;
      await write(
        root,
        `_tools/releases/${entry.name}`,
        await Deno.readTextFile(new URL(entry.name, import.meta.url)),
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
      "Reviewed dependency baseline",
    );
    await write(root, "_tools/releases/plan.json", {
      schema: 1,
      base: await git(root, "rev-parse", "HEAD"),
      packages: {
        "@colibri/core": {
          bump: "minor",
          reason: "Provider fixture change",
          ...(scenario === "missing-review"
            ? {}
            : { apiReview: "Reviewed provider declaration addition" }),
        },
      },
    });
    if (
      [
        "provider",
        "undeclared",
        "transitive",
        "mixed",
        "missing-review",
        "direct-export",
      ].includes(scenario)
    ) {
      await write(
        root,
        "core/model.ts",
        "export interface Details { value: string; optional?: boolean }\n",
      );
    }
    if (["local", "mixed"].includes(scenario)) {
      await write(
        root,
        "dependent/local.ts",
        "export interface Local { local: string; own?: boolean }\n",
      );
    }
    if (scenario === "unknown") {
      await write(
        root,
        "loose.ts",
        "export interface Loose { value: string; unknown?: boolean }\n",
      );
    }
    if (scenario === "added-target") {
      await write(
        root,
        "core/mod.ts",
        'import type { Details } from "./model.ts";\nimport type { Extra } from "./extra.ts";\nexport type Provider = Details & Extra;\n',
      );
    }
    if (scenario === "removed-target") {
      await write(
        root,
        "core/mod.ts",
        'import type { Details } from "./model.ts";\nexport type Provider = Details;\n',
      );
    }
    if (scenario === "direct-export") {
      await Deno.writeTextFile(
        resolve(root, "dependent/mod.ts"),
        "\nexport const ownAdded: number = 1;\n",
        { append: true },
      );
    }
    const current = await execute(root, "--update");
    assertEquals(current.success, true, current.stderr);
    await run(root);
  } finally {
    await Deno.remove(root, { recursive: true });
  }
}

describe("review attribution for direct workspace dependency references", () => {
  it("retains complete changed references and attributes only their reviewed provider", async () => {
    await fixture("provider", async (root) => {
      const check = await execute(root);
      assertEquals(check.success, true, check.stderr);
      const report = JSON.parse(check.stdout);
      assert(
        report.changes.some((change: { entrypoint: string; symbol: string }) =>
          change.entrypoint === "@colibri/dependent" &&
          change.symbol === "Input::references"
        ),
      );
      assertEquals(report.referenceAttributions, [{
        entrypoint: "@colibri/dependent",
        symbol: "Input::references",
        provider: "@colibri/core",
        targets: ["core/model.ts#Details"],
      }]);
      const plan = JSON.parse(
        await Deno.readTextFile(resolve(root, "_tools/releases/plan.json")),
      );
      assertEquals(Object.keys(plan.packages), ["@colibri/core"]);
    });
  });

  for (
    const scenario of [
      "undeclared",
      "transitive",
      "unknown",
      "local",
      "mixed",
      "missing-review",
      "added-target",
      "removed-target",
      "direct-export",
    ] as const
  ) {
    it(`requires owning-package review for ${scenario} deltas`, async () => {
      await fixture(scenario, async (root) => {
        const check = await execute(root);
        assertEquals(check.success, false);
        const report = JSON.parse(check.stdout);
        assertStringIncludes(report.error, "API_REVIEW_MISSING");
        assert(
          report.changes.some((change: { entrypoint: string }) =>
            change.entrypoint === "@colibri/dependent"
          ),
        );
        if (scenario === "direct-export") {
          assertEquals(report.referenceAttributions.length, 1);
          assertStringIncludes(report.error, "@colibri/dependent");
        } else assertEquals(report.referenceAttributions, undefined);
      });
    });
  }
});
