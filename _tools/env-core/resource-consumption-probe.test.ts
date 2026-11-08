/** Bounded actual-WASM observations, not submitted-transaction/Core parity. */
import { assert, assertEquals } from "@std/assert";
import { createEngineProfile, Env } from "@colibri/test-tooling/env";
import { nativeToScVal } from "stellar-sdk";
import { recordColibriTests } from "colibri-internal/tests/recorder/suite.ts";
import { b64, hex, sha } from "colibri-env-internal/engine/codec.ts";
import { HostExecutionError } from "colibri-env-internal/error.ts";

interface Input {
  artifactRoot: string;
  guestPath: string;
  guestSha256: string;
  outputPath: string;
}
const input = JSON.parse(await Deno.readTextFile(Deno.args[0])) as Input;
const guest = await Deno.readFile(input.guestPath);
assertEquals(hex(sha(guest)), input.guestSha256);
assert(WebAssembly.validate(guest));
const { describe, it, beforeAll, afterAll } = recordColibriTests(
  import.meta.url,
);
const cases: {
  name: string;
  method: string;
  args: (number | boolean)[];
  success?: boolean;
}[] = [
  ...[0, 10_000, 1_000_000, 10_000_000].map((n) => ({
    name: `cpu-${n}`,
    method: "burn",
    args: [n],
    success: n <= 10_000 ? true : undefined,
  })),
  ...[0, 1, 256, 512, 600, 1024].map((n) => ({
    name: `memory-pages-${n}`,
    method: "grow",
    args: [n],
    success: n <= 1 ? true : n === 1024 ? false : undefined,
  })),
  ...[0, 16_360, 16_368, 16_376, 16_384, 16_388].map((n) => ({
    name: `return-bytes-${n}`,
    method: "output",
    args: [0, n],
    success: n === 0 ? true : undefined,
  })),
  ...[16_200, 16_360, 16_384].map((n) => ({
    name: `event-bytes-${n}`,
    method: "output",
    args: [n, 0],
  })),
  { name: "combined-output", method: "output", args: [8192, 8192] },
  ...[false, true].flatMap((temporary) =>
    [65_400, 65_536].map((n) => ({
      name: `entry-bytes-${temporary ? "temporary" : "persistent"}-${n}`,
      method: "store",
      args: [n, temporary],
    }))
  ),
  ...[0, 1, 99, 100, 101].map((n) => ({
    name: `value-depth-${n}`,
    method: "deep",
    args: [n],
    success: n <= 1 ? true : undefined,
  })),
];
for (const protocol of [28, 29]) {
  const version = protocol === 28 ? "28-0-2" : "29-0-1";
  const stem = `${input.artifactRoot}/artifacts-p${protocol}/host-${version}`;
  const profile = createEngineProfile(
    JSON.parse(await Deno.readTextFile(stem + ".json")),
    () => Deno.readFile(stem + ".wasm.gz").then(b64),
  );
  describe(`Actual resource guest observations P${protocol}`, () => {
    let env: Env;
    let contract: string;
    let snapshot: Awaited<ReturnType<Env["snapshots"]["capture"]>>;
    beforeAll(async () => {
      env = await Env.create({ profile });
      const code = await env.contracts.install(guest);
      contract = (await env.contracts.deploy({ code })).address;
      snapshot = await env.snapshots.capture();
    });
    afterAll(async () => {
      await env?.dispose();
    });
    for (const row of cases) {
      it(row.name, async () => {
        await env.snapshots.restore(snapshot);
        const configuration = await env.testing.network.getConfiguration();
        assertEquals(configuration.executionBudgetOverride, null);
        assertEquals(configuration.parameters.txMaxInstructions, 400_000_000n);
        assertEquals(env.inspect().config.envelope_auth, "enforce");
        assertEquals(env.inspect().config.contract_auth, "enforce");
        let observed;
        try {
          const receipt = await env.contracts.invoke({
            contract,
            method: row.method,
            args: row.args.map((v) =>
              typeof v === "number"
                ? nativeToScVal(v, { type: "u32" })
                : nativeToScVal(v)
            ),
          });
          assert(
            receipt.instructions <=
              Number(configuration.parameters.txMaxInstructions),
          );
          assert(receipt.memory <= configuration.parameters.txMemoryLimit);
          assertEquals(receipt.settlement, { kind: "none" });
          observed = {
            success: true,
            instructions: receipt.instructions,
            memory: receipt.memory,
            returnXdr: receipt.valueXdr.toXDR("base64"),
            eventXdr: receipt.events.map((e) => e.toXDR("base64")),
            effects: receipt.effects.length,
          };
        } catch (error) {
          if (!(error instanceof HostExecutionError)) throw error;
          assertEquals((await env.snapshots.capture()).bytes, snapshot.bytes);
          observed = {
            success: false,
            hostError: error.message,
            instructions: error.receipt.meta.instructions,
            memory: error.receipt.meta.memory,
            operationStateRolledBack: true,
            diagnosticBlobLengths: error.receipt.blobs.map((b) => b.length),
          };
        }
        await Deno.writeTextFile(
          input.outputPath,
          JSON.stringify({
            protocol,
            name: row.name,
            method: row.method,
            args: row.args,
            guestSha256: input.guestSha256,
            directHelperOnly: true,
            notCoreComparisonOrAcceptance: true,
            ...observed,
          }) + "\n",
          { append: true },
        );
        if (row.success !== undefined) {
          assertEquals(observed.success, row.success);
        }
        assertEquals(
          await env.testing.network.getConfiguration(),
          configuration,
        );
      });
    }
  });
}
