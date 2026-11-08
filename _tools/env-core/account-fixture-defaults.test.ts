import assert from "node:assert/strict";
import { Keypair } from "stellar-sdk";
import { recordColibriTests } from "colibri-internal/tests/recorder/suite.ts";
import {
  type CoreAccountFixtureOptions,
  type CoreFixtureProducerOptions,
  type CoreStateSnapshot,
  produceCoreAccountFixture,
} from "colibri-native-core-internal/index.ts";
import * as ERROR from "colibri-native-core-internal/error.ts";
import { verifyCoreAccountFixtureDefaults } from "colibri-tools/env-core/account-fixture-scenario.ts";

const configPath = Deno.args[0];
assert(configPath, "supply an explicit synthetic native fixture configuration");
const config = JSON.parse(await Deno.readTextFile(configPath)) as {
  synthetic: boolean;
  statePath: string;
  sourceAccount: string;
  options: CoreFixtureProducerOptions;
  outputPath: string;
};
assert.equal(config.synthetic, true);
const previous = JSON.parse(
  await Deno.readTextFile(config.statePath),
) as CoreStateSnapshot;
const original = JSON.stringify(previous);
const source = Keypair.fromPublicKey(config.sourceAccount).xdrAccountId();
const { describe, it, afterAll } = recordColibriTests(import.meta.url);
let native:
  | Awaited<ReturnType<typeof verifyCoreAccountFixtureDefaults>>
  | undefined;
let invalidInputs = 0;
let defaultTimeouts = false;

describe("Actual Core29 canonical account fixture defaults", () => {
  afterAll(async () => {
    await Deno.writeTextFile(
      config.outputPath,
      JSON.stringify(
        {
          status: native && invalidInputs === 10 && defaultTimeouts
            ? "PASS"
            : "INCOMPLETE",
          native,
          invalidInputs,
          defaultTimeouts,
          parentUnchanged: JSON.stringify(previous) === original,
        },
        null,
        2,
      ) + "\n",
    );
  });

  it("persists the Rust-derived default and explicit controls without fees, ledger advance or overwrite", async () => {
    native = await verifyCoreAccountFixtureDefaults(
      previous,
      source,
      config.options,
    );
    assert.equal(native.rows.length, 3);
  });

  it("uses omitted capture deadlines without changing any canonical native fixture result", async () => {
    assert(native, "the explicit deadline control must run first");
    const options = { ...config.options };
    delete options.startupTimeoutMs;
    delete options.requestTimeoutMs;
    const actual = await verifyCoreAccountFixtureDefaults(
      previous,
      source,
      options,
    );
    assert.deepEqual(actual, native);
    assert.equal(JSON.stringify(previous), original);
    defaultTimeouts = true;
  });

  it("rejects malformed balances and overrides while preserving the original native snapshot", async () => {
    const address = Keypair.fromRawEd25519Seed(new Uint8Array(32).fill(220))
      .publicKey();
    const badBalances: unknown[] = [
      -1n,
      9_223_372_036_854_775_808n,
      0,
      undefined,
    ];
    const badSequences: unknown[] = [
      -1n,
      9_223_372_036_854_775_808n,
      0,
      null,
      NaN,
      "7",
    ];
    const inputs = [
      ...badBalances.map((balanceStroops) => ({ address, balanceStroops })),
      ...badSequences.map((sequence) => ({
        address,
        balanceStroops: 17n,
        sequence,
      })),
    ];
    for (const value of inputs) {
      await assert.rejects(
        () =>
          produceCoreAccountFixture(
            previous,
            value as CoreAccountFixtureOptions,
            config.options,
          ),
        ERROR.INVALID_CONFIGURATION,
      );
      assert.equal(JSON.stringify(previous), original);
      invalidInputs++;
    }
  });
});
