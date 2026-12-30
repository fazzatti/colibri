import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import { describe, it } from "@std/testing/bdd";
import { stub } from "@std/testing/mock";
import { join } from "node:path";
import { mergeReports } from "./merge.ts";
import type { RecorderReport } from "@colibri/test-tooling/recorder/report";

describe("repository test evidence aggregation", () => {
  it("preserves failed runs, isolates record IDs and diagnoses missing or corrupt shards", async () => {
    const root = await Deno.makeTempDir();
    try {
      const input = join(root, "shards");
      const shard = async (name: string, runId: string, exitCode = 0) => {
        const path = join(input, `test-evidence-${name}`, runId);
        await Deno.mkdir(path, { recursive: true });
        const report: RecorderReport = {
          schemaVersion: 1,
          runId,
          exitCode,
          complete: true,
          diagnostics: [],
          records: [{
            id: "test",
            kind: "test",
            name,
            file: `${name}.ts`,
            status: "passed",
            runnerStatus: "passed",
            startedAt: "now",
          }, {
            id: "call",
            kind: "call",
            name: "call",
            file: `${name}.ts`,
            status: "passed",
            startedAt: "now",
            parentId: "test",
            testId: "test",
            callId: "test",
          }],
        };
        await Deno.writeTextFile(
          join(path, "report.json"),
          JSON.stringify(report),
        );
      };
      const empty = await mergeReports(
        join(root, "empty"),
        join(root, "missing"),
        ["core"],
      );
      assert(!empty.complete);
      assert(empty.diagnostics.includes("Missing test shard: core"));
      await shard("core", "one");
      await shard("react", "two", 1);
      // Reproduce a filesystem that enumerates React before Core.
      const readDir = Deno.readDir;
      using _reverse = stub(Deno, "readDir", async function* (directory) {
        const entries = await Array.fromAsync(readDir(directory));
        yield* entries.toSorted((a, b) => b.name.localeCompare(a.name));
      });
      const output = join(root, "combined");
      const report = await mergeReports(input, output, ["core", "react"]);
      assertEquals(report.records.length, 4);
      assertEquals(report.records[1].testId, "one:test");
      assertEquals(report.records[3].callId, "two:test");
      assertEquals(report.exitCode, 1);
      assert(report.complete);
      assertStringIncludes(
        await Deno.readTextFile(join(output, "report.html")),
        "Colibri test evidence",
      );
      await shard("core", "zero");
      const nested = await mergeReports(input, output, ["core", "react"]);
      assertEquals(nested.records.map((record) => record.id), [
        "one:test",
        "one:call",
        "zero:test",
        "zero:call",
        "two:test",
        "two:call",
      ]);
      assertEquals(
        JSON.parse(await Deno.readTextFile(join(output, "sources.json"))),
        [
          { shard: "core", runId: "one", exitCode: 0 },
          { shard: "core", runId: "zero", exitCode: 0 },
          { shard: "react", runId: "two", exitCode: 1 },
        ],
      );
      const missing = await mergeReports(input, output, ["core", "webauth"]);
      assert(!missing.complete);
      assert(missing.diagnostics.includes("Missing test shard: webauth"));
      await shard("duplicate", "one");
      const duplicate = await mergeReports(input, output);
      assert(!duplicate.complete);
      assert(
        duplicate.diagnostics.some((s) => s.includes("Duplicate recorder run")),
      );
    } finally {
      await Deno.remove(root, { recursive: true });
    }
  });
});
