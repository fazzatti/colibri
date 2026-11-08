/** Compare fixture sequence boundaries with the actual pinned Core helper, not a JS formula. */
import assert from "node:assert/strict";
import { hash, Keypair } from "stellar-sdk";
import { createEngineProfile, Env } from "@colibri/test-tooling/env";
import { b64 } from "colibri-env-internal/engine/codec.ts";
import { recordColibriTests } from "colibri-internal/tests/recorder/suite.ts";

const configPath = Deno.args[0];
assert(configPath, "supply an explicit pinned helper-witness configuration");
const config = JSON.parse(await Deno.readTextFile(configPath)) as {
  witnessPath: string;
  outputPath: string;
  profiles: { protocol: number; manifest: string; wasm: string }[];
};
type Witness = {
  ledger: number;
  kind: "OK" | "ERROR";
  scalar: string;
  header: string;
};
const witness = JSON.parse(await Deno.readTextFile(config.witnessPath)) as {
  scope: string;
  inputs: number[];
  rows: Witness[];
};
assert.equal(
  witness.scope,
  "actual pinned Core starting-sequence helper; not a ledger-application oracle",
);
assert(witness.rows.length > 100);
assert.deepEqual(witness.rows.map((row) => row.ledger), witness.inputs);
assert(witness.rows.every((row) => row.scalar === row.header));
assert.deepEqual(config.profiles.map((profile) => profile.protocol), [28, 29]);
const profiles = await Promise.all(config.profiles.map(async (selected) => {
  const profile = createEngineProfile(
    JSON.parse(await Deno.readTextFile(selected.manifest)),
    async () => b64(await Deno.readFile(selected.wasm)),
  );
  assert.equal(profile.protocol, selected.protocol);
  return profile;
}));
const successful = witness.rows.filter((row) => row.kind === "OK");
const rejected = witness.rows.filter((row) => row.kind === "ERROR");
assert(successful.length > 30 && rejected.length > 30);
const { describe, it, afterAll } = recordColibriTests(import.meta.url);
const results: Record<string, unknown>[] = [];
const address = (protocol: number, ledger: number) =>
  Keypair.fromRawEd25519Seed(
    hash(new TextEncoder().encode(`sequence/${protocol}/${ledger}`)),
  ).publicKey();

describe("Pinned Core sequence helper and portable fixture boundaries", () => {
  afterAll(async () => {
    await Deno.writeTextFile(
      config.outputPath,
      JSON.stringify(
        {
          status: results.length === 4 ? "PASS" : "INCOMPLETE",
          scope:
            "Generated fixture initializer/overflow evidence; high-ledger transaction application remains separate",
          nativeWitnesses: witness.rows.length,
          results,
          fullTaskAccepted: false,
        },
        null,
        2,
      ) + "\n",
    );
  });
  for (const profile of profiles) {
    it(`P${profile.protocol} matches both native helper overloads for generated and registered accounts`, async () => {
      await Env.use(
        { profile, seed: "native-sequence-properties" },
        async (env) => {
          for (const row of successful) {
            await env.testing.ledger.set({ sequence: row.ledger });
            const before = env.ledger.info();
            const fixtures = [
              await env.accounts.create({ balanceStroops: 17n }),
              await env.accounts.register({
                address: address(profile.protocol, row.ledger),
                balanceStroops: 19n,
              }),
            ];
            for (const fixture of fixtures) {
              const entry = await env.accounts.get(fixture.address);
              assert(entry?.data.type === "account");
              assert.equal(String(entry.data.value.seqNum), row.scalar);
              assert.equal(entry.lastModifiedLedgerSeq, row.ledger);
            }
            assert.deepEqual(
              env.ledger.info(),
              before,
              "direct fixtures never close the ledger",
            );
          }
        },
      );
      results.push({
        protocol: profile.protocol,
        kind: "valid",
        nativeWitnesses: successful.length,
        fixtureCreations: successful.length * 2,
      });
    });
    it(`P${profile.protocol} rejects native overflow without mutations even with explicit overrides`, async () => {
      await Env.use(
        { profile, seed: "native-sequence-properties" },
        async (env) => {
          for (const row of rejected) {
            await env.testing.ledger.set({ sequence: row.ledger });
            const before = await env.snapshots.capture();
            for (const sequence of [undefined, 0n, 7n]) {
              const options = {
                balanceStroops: 17n,
                ...(sequence === undefined ? {} : { sequence }),
              };
              await assert.rejects(
                () => env.accounts.create(options),
                (error: unknown) => {
                  assert(
                    error instanceof Error &&
                      error.message.includes(row.scalar),
                  );
                  return true;
                },
              );
              assert.deepEqual(
                await env.snapshots.capture(),
                before,
                "failed generation must preserve native state and identity counter",
              );
              await assert.rejects(() =>
                env.accounts.register({
                  ...options,
                  address: address(profile.protocol, row.ledger),
                }), (error: unknown) => {
                assert(
                  error instanceof Error && error.message.includes(row.scalar),
                );
                return true;
              });
              assert.deepEqual(
                await env.snapshots.capture(),
                before,
                "failed registration must preserve all snapshot state",
              );
            }
          }
        },
      );
      results.push({
        protocol: profile.protocol,
        kind: "overflow",
        nativeWitnesses: rejected.length,
        atomicRejections: rejected.length * 6,
      });
    });
  }
});
