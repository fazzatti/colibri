import { assert, assertEquals, assertRejects } from "@std/assert";
import { stub } from "@std/testing/mock";
import { Env } from "@colibri/test-tooling/env";
import { host28Engine } from "@colibri/test-ledger-engines";
import * as ERROR from "@/env/error.ts";
import { recordColibriTests } from "colibri-internal/tests/recorder/suite.ts";
import { runDiagnosticConsumer } from "colibri-tools/env-consumers/diagnostics.ts";

const { describe, it } = recordColibriTests(import.meta.url);
describe("Env public diagnostic rejection", () => {
  it("fails qualification if a faulty import accepts the malformed snapshot or loses its bridge diagnostic", async () => {
    for (const fault of ["accepted-malformed", "lost-bridge"] as const) {
      const env = await Env.create({
        profile: host28Engine,
        seed: "diagnostic-negative-" + fault,
      });
      const dispose = env.dispose.bind(env);
      let disposals = 0;
      let beforeImport: Uint8Array | undefined;
      using _create = stub(Env, "create", () => Promise.resolve(env));
      using _dispose = stub(env, "dispose", () => {
        disposals++;
        return Promise.resolve();
      });
      using _import = stub(env.snapshots, "import", async (bytes) => {
        assert(bytes.length > 2 * 1024 * 1024);
        beforeImport = await env.snapshots.export(
          await env.snapshots.capture(),
        );
        // Only the public reply is controlled. The actual world stays intact;
        // this must fail the consumer rather than certify a faulty provider.
        if (fault === "accepted-malformed") {
          return await env.snapshots.capture();
        }
        throw new ERROR.SnapshotError(
          "Controlled snapshot rejection",
          new Error("Bridge diagnostic was lost"),
        );
      });
      try {
        const error = await assertRejects(
          () => runDiagnosticConsumer(),
          Error,
          fault === "accepted-malformed"
            ? "Diagnostic consumer: typed public error"
            : "Diagnostic consumer: bridge cause preserved",
        );
        assertEquals(error instanceof ERROR.EnvError, false);
        assertEquals(_create.calls.length, 1);
        assertEquals(_import.calls.length, 1);
        assertEquals(disposals, 1);
        assert(beforeImport);
        assertEquals(
          await env.snapshots.export(await env.snapshots.capture()),
          beforeImport,
        );
      } finally {
        await dispose();
      }
    }
  });

  it("preserves the complete Rust diagnostic through snapshot import on both profiles", async () => {
    const results = await runDiagnosticConsumer();
    assertEquals(results.map((row) => row.protocol), [28, 29]);
    assertEquals(
      results.every((row) =>
        row.bridgeVersion === 9 && row.diagnosticBytes > 2 * 1024 * 1024
      ),
      true,
    );
  });
});
