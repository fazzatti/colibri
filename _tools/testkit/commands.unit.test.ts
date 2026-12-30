import { assert, assertEquals } from "@std/assert";
import { describe, it } from "@std/testing/bdd";
import { executePlan, reportOptions, workspacePlan } from "./commands.ts";

describe("paired workspace test commands", () => {
  it("runs the integration originals and both ledger groups even when an external provider fails", async () => {
    const options = [
      "--coverage=out",
      "--coverage-raw-data-only",
      "--junit-path=report.xml",
      "--lock=sdk.lock",
    ];
    const plan = workspacePlan("integration", ["--clean", ...options]);
    assertEquals(plan, [
      [
        "test",
        "-A",
        "--parallel",
        "--clean",
        "--ignore=_*/",
        "--ignore=**/*.unit.test.ts",
        ...options,
      ],
      ["task", "test:env", "--with-builds", ...options],
    ]);
    const called: string[][] = [];
    const result = await executePlan(plan, (args) => {
      called.push(args);
      return Promise.resolve(called.length === 1 ? 7 : 0);
    });
    assertEquals(called, plan);
    assertEquals(result, 7);
    assertEquals(await executePlan(plan, () => Promise.resolve(0)), 0);
    assertEquals(
      await executePlan(
        plan,
        ([cmd]) => Promise.resolve(cmd === "task" ? 3 : 0),
      ),
      3,
    );
  });
  it("collects tooling in the full suite and reports combined coverage after all tests", () => {
    const [originals, clients, tooling, summary] = workspacePlan("all", [
      "--junit-path",
      "test.xml",
    ]);
    assert(originals.includes("--clean"));
    assert(!originals.includes("--ignore=**/*.unit.test.ts"));
    for (const command of [clients, tooling]) {
      assert(!command.includes("--clean"));
      assert(command.includes("--coverage=coverage"));
      assert(command.includes("--coverage-raw-data-only"));
    }
    assertEquals(tooling.slice(0, 2), ["task", "test:env:tooling"]);
    assertEquals(tooling.at(-1), "test.ledger-tooling.xml");
    assertEquals(summary, ["coverage", "coverage"]);
    assertEquals(workspacePlan("all", ["--coverage=chosen"]).at(-1), [
      "coverage",
      "chosen",
    ]);
  });
  it("keeps distinct JUnit outputs for each backend and passes through filters", () => {
    assertEquals(
      reportOptions(
        ["--junit-path=report.xml", "--filter", "a.xml"],
        "ledger-clients",
      ),
      ["--junit-path=report.ledger-clients.xml", "--filter", "a.xml"],
    );
    assertEquals(reportOptions(["--junit-path", "report"], "ledger-builds"), [
      "--junit-path",
      "report.ledger-builds.xml",
    ]);
  });
});
