import { stub } from "@std/testing/mock";
import { rpcOwnerAccess } from "@/env/world/port.ts";
import type { PendingDecision } from "@/env/accounts/pending.ts";
/** Exact original Core queue identity/replacement plus client acknowledgement loss, without policy workarounds. */
import { assert, assertEquals, assertRejects } from "@std/assert";
import {
  Account,
  Keypair,
  Operation,
  TransactionBuilder,
  xdr,
} from "stellar-sdk";
import { recordColibriTests } from "colibri-internal/tests/recorder/suite.ts";
import { coreBytes } from "colibri-internal/tests/env/core-comparison.ts";
import { Env } from "@/env/env.ts";
import { RpcModel } from "@/env/rpc/index.ts";
import * as RPC_ERROR from "@/env/rpc/error.ts";
import { b64, hex, sha } from "@/env/engine/codec.ts";
import {
  createEngineProfile,
  type EngineManifest,
} from "@/env/engine/profiles.ts";
interface Step {
  kind: string;
  label: string;
  envelopeXdr?: string;
  submitted?: { hash: string; status: string; error?: string };
}
interface Witness {
  name: string;
  protocol: number;
  initialHeaderXdr: string;
  accountsBefore: (string | null)[];
  steps: Step[];
}
const bytes = await Deno.readFile(
  new URL(
    import.meta.resolve(
      "colibri-internal/env-engine/fixtures/classic-pending-queue-core-native.json",
    ),
  ),
);
assertEquals(
  hex(sha(bytes)),
  "a531fa06d93b1d7d5376f8c0fe8dcbf74f416ab5cada18b5f4f5e5f2c5b73602",
);
const corpus = JSON.parse(new TextDecoder().decode(bytes)) as {
  network: string;
  coreRevision: string;
  coreBinarySha256: string;
  cases: Witness[];
};
assertEquals(corpus.coreRevision, "a9d72b0cac3a89ebbcf926af449ac73089e0f8f7");
assertEquals(
  corpus.coreBinarySha256,
  "1555378719cc9688a781fd40a749b027a6d3a0316a7bbd2cbe9aa74a80c91ab0",
);
const root = Deno.env.get("COLIBRI_CONTRACT_AUTH_ARTIFACT_ROOT");
assert(root, "Qualified private engines required");
const selection = Deno.env.get("COLIBRI_QUEUE_BOUNDARY_GROUP");
assert(
  selection === undefined || selection === "retry" || selection === "canonical",
);
const { describe, it } = recordColibriTests(import.meta.url);
function step(row: Witness, label: string) {
  const s = row.steps.find((s) => s.label === label);
  assert(s?.kind === "submit" && s.envelopeXdr && s.submitted);
  return s;
}
async function prepare(env: Env, row: Witness) {
  const header = xdr.LedgerHeader.fromXDR(coreBytes(row.initialHeaderXdr));
  await env.testing.ledger.set({
    sequence: header.ledgerSeq,
    timestamp: header.scpValue.closeTime,
  });
  await env.testing.network.configure({
    base_fee: BigInt(header.baseFee),
    base_reserve: BigInt(header.baseReserve),
  });
  for (const wire of row.accountsBefore) {
    if (wire !== null) {
      await env.accounts.import(xdr.LedgerEntry.fromXDR(coreBytes(wire)));
    }
  }
  assertEquals(env.auth, { envelope: "enforce", contract: "enforce" });
}
function assertOnlyPendingChanged(
  before: { bytes: Uint8Array },
  after: { bytes: Uint8Array },
  expectedBefore: number,
  expectedAfter: number,
) {
  const a = JSON.parse(new TextDecoder().decode(before.bytes)) as {
    payload: Record<string, unknown>;
  };
  const b = JSON.parse(new TextDecoder().decode(after.bytes)) as {
    payload: Record<string, unknown>;
  };
  const { pending: pendingBefore, ...ledgerAndContextBefore } = a.payload;
  const { pending: pendingAfter, ...ledgerAndContextAfter } = b.payload;
  assert(Array.isArray(pendingBefore) && Array.isArray(pendingAfter));
  assertEquals(pendingBefore.length, expectedBefore);
  assertEquals(pendingAfter.length, expectedAfter);
  assertEquals(ledgerAndContextAfter, ledgerAndContextBefore);
}
function transaction(s: Step) {
  assert(s.envelopeXdr);
  return TransactionBuilder.fromXDR(
    b64(coreBytes(s.envelopeXdr)),
    corpus.network,
  );
}
for (const [protocol, version] of [[28, "28-0-2"], [29, "29-0-1"]] as const) {
  const stem = `${root}/artifacts-p${protocol}/host-${version}`;
  const manifest = JSON.parse(
    await Deno.readTextFile(stem + ".json"),
  ) as EngineManifest;
  const compressed = await Deno.readFile(stem + ".wasm.gz");
  const profile = createEngineProfile(
    manifest,
    () => Promise.resolve(b64(compressed)),
  );
  const replacement = corpus.cases.find((row) =>
    row.protocol === protocol && row.name === "same-payer-replacement"
  );
  assert(replacement);
  const identity = corpus.cases.find((row) =>
    row.protocol === protocol &&
    row.name === "ordinary-occupancy-and-signed-identity"
  );
  assert(identity);
  describe(`Core queue boundary and lost acknowledgement P${protocol}`, () => {
    if (selection !== "retry") {
      it("a replaced wrapper applies once after close and remains idempotent through restore", async () => {
        await Env.use({
          profile,
          networkPassphrase: corpus.network,
          enforceTimeout: false,
        }, async (env) => {
          await prepare(env, replacement);
          const model = new RpcModel(env, { autoClose: false });
          const original = transaction(step(replacement, "original"));
          const replaced = transaction(step(replacement, "same-payer-wrapper"));
          const last = transaction(
            step(replacement, "same-payer-next-wrapper"),
          );
          assert("innerTransaction" in last);
          for (const candidate of [original, replaced, last]) {
            assertEquals(
              (await model.server.sendTransaction(candidate)).status,
              "PENDING",
            );
          }
          const pending = await model.snapshots.capture();
          assertEquals(pending.pending.length, 1);
          const source = await env.accounts.get(last.innerTransaction.source);
          assert(source?.data.type === "account");
          const closed = await model.close();
          assertEquals(closed.included, [hex(last.hash())]);
          assertEquals(closed.remaining, []);
          const current = await env.accounts.get(last.innerTransaction.source);
          assert(current?.data.type === "account");
          assertEquals(
            current.data.value.seqNum,
            source.data.value.seqNum + 1n,
          );
          for (const candidate of [original, replaced]) {
            assertEquals(
              (await model.server.getTransaction(hex(candidate.hash()))).status,
              "NOT_FOUND",
            );
          }
          const receipt = await model.server.getTransaction(hex(last.hash()));
          assert(receipt.status === "SUCCESS");
          assertEquals(receipt.resultXdr.feeCharged, 200n);
          const saved = await model.snapshots.capture();
          assertEquals(saved.ledgers[0].transactions.length, 1);
          await model.snapshots.restore(
            await model.snapshots.import(await model.snapshots.export(saved)),
          );
          assertEquals(
            (await model.server.sendTransaction(last)).status,
            "DUPLICATE",
          );
          assertEquals(await model.snapshots.capture(), saved);
        });
      });
      it("capability loss or inconsistent native commitment frames cannot replace or debit an accepted slot", async () => {
        await Env.use({
          profile,
          networkPassphrase: corpus.network,
          enforceTimeout: false,
        }, async (env) => {
          await prepare(env, replacement);
          const model = new RpcModel(env, { autoClose: false });
          const original = transaction(step(replacement, "original"));
          const wrapper = transaction(step(replacement, "same-payer-wrapper"));
          assertEquals(
            (await model.server.sendTransaction(original)).status,
            "PENDING",
          );
          const before = await model.snapshots.capture();
          const port = env[rpcOwnerAccess]().world.pendingTransactions;
          assert(port);
          const native = port.check.bind(port);
          for (
            const fault of [undefined, { status: "CONTINUE", replacement: 1 }, {
              status: "TRY_AGAIN_LATER",
              replacement: 0,
            }, {
              status: "ERROR",
              replacement: 0,
            }] satisfies (PendingDecision | undefined)[]
          ) {
            const intercept = stub(
              port,
              "check",
              (envelope, pending, context) =>
                context === "fees"
                  ? Promise.resolve(fault)
                  : native(envelope, pending, context),
            );
            try {
              await assertRejects(
                () =>
                  model.call("sendTransaction", {
                    transaction: wrapper.toXDR(),
                  }),
                RPC_ERROR.INTERNAL_FAILURE,
              );
            } finally {
              intercept.restore();
            }
            assertEquals(await model.snapshots.capture(), before);
          }
        });
      });
      it("failed automatic close restores the original pending slot without charge or witness loss", async () => {
        await Env.use({
          profile,
          networkPassphrase: corpus.network,
          enforceTimeout: false,
        }, async (env) => {
          const owner = await env.accounts.create({
            balanceStroops: 1_000_000_000n,
          });
          const planning = (operations: number) => ({
            ledger_sequence: env.ledger.info().sequence,
            maximum_operations: operations,
            maximum_bytes: 2 * 1024 * 1024,
            previous_hash: Array(32).fill(0),
            comparison_seed: Array(8).fill(7),
          });
          // Explicit small-ledger fixture, not modified original Core wires: the
          // two-op transaction remains admissible while nomination cannot fit it.
          await env.testing.network.configure({
            classic_planning_context: planning(1),
          });
          const entry = await env.accounts.get(owner.address);
          assert(entry?.data.type === "account");
          const destination = Keypair.fromRawEd25519Seed(
            new Uint8Array(32).fill(171),
          );
          const original = new TransactionBuilder(
            new Account(owner.address, entry.data.value.seqNum.toString()),
            { fee: "200", networkPassphrase: corpus.network },
          )
            .addOperation(
              Operation.createAccount({
                destination: destination.publicKey(),
                startingBalance: "1",
              }),
            )
            .addOperation(
              Operation.setOptions({ homeDomain: "original.pending" }),
            ).setTimeout(0).build();
          original.sign(owner.keypair);
          const wrapper = TransactionBuilder.buildFeeBumpTransaction(
            owner.keypair,
            "2000",
            original,
            corpus.network,
          );
          wrapper.sign(owner.keypair);
          const model = new RpcModel(env, {
            autoClose: true,
            maxBacklogLedgers: 1,
          });
          model.testing.ingestion.pause();
          assertEquals(
            (await model.server.sendTransaction(original)).status,
            "PENDING",
          );
          const retained = await model.snapshots.capture();
          assertEquals(retained.pending.length, 1);
          assertEquals(retained.ledgers[0].transactions.length, 0);
          const before = await env.accounts.get(owner.address);
          assert(before?.data.type === "account");
          await assertRejects(
            () =>
              model.call("sendTransaction", { transaction: wrapper.toXDR() }),
            RPC_ERROR.INGESTION_BACKLOG_LIMIT,
          );
          assertEquals(await model.snapshots.capture(), retained);
          assertEquals(
            (await env.accounts.get(owner.address))?.toXDR(),
            before.toXDR(),
          );
          assertEquals(
            await env.accounts.get(destination.publicKey()),
            undefined,
          );
          model.testing.ingestion.resume();
          await env.testing.network.configure({
            classic_planning_context: planning(2),
          });
          const closed = await model.close();
          assertEquals(closed.included, [hex(original.hash())]);
          assertEquals(
            (await model.server.getTransaction(hex(wrapper.hash()))).status,
            "NOT_FOUND",
          );
          const receipt = await model.server.getTransaction(
            hex(original.hash()),
          );
          assert(receipt.status === "SUCCESS");
          assertEquals(receipt.resultXdr.feeCharged, 200n);
        });
      });

      for (
        const name of [
          "ordinary-occupancy-and-signed-identity",
          "ordinary-to-feebump-and-payer-replacement",
          "same-payer-replacement",
          "shared-payer-fullbid-budget",
        ]
      ) {
        it(`original Core pending sequence: ${name}`, async () => {
          const row = corpus.cases.find((value) =>
            value.protocol === protocol && value.name === name
          );
          assert(row);
          await Env.use({
            profile,
            networkPassphrase: corpus.network,
            enforceTimeout: false,
          }, async (env) => {
            await prepare(env, row);
            const model = new RpcModel(env, { autoClose: false });
            const before = await env.snapshots.capture();
            for (const original of row.steps) {
              assert(original.kind === "submit" && original.submitted);
              const retained = await model.snapshots.capture();
              const actual = await model.server.sendTransaction(
                transaction(original),
              );
              assertEquals(
                actual.status,
                original.submitted.status,
                `${name}/${original.label}`,
              );
              if (original.submitted.error) {
                assert(actual.status === "ERROR" && actual.errorResult);
                assertEquals(
                  actual.errorResult.toXDR(),
                  coreBytes(original.submitted.error),
                );
              }
              if (actual.status !== "PENDING") {
                assertEquals(await model.snapshots.capture(), retained);
              }
            }
            const pending = await model.snapshots.capture();
            assertOnlyPendingChanged(
              before,
              await env.snapshots.capture(),
              0,
              pending.pending.length,
            );
            await model.snapshots.restore(
              await model.snapshots.import(
                await model.snapshots.export(pending),
              ),
            );
            assertEquals(await model.snapshots.capture(), pending);
            const fork = await model.snapshots.fork();
            try {
              assertEquals(await fork.snapshots.capture(), pending);
            } finally {
              await fork.dispose();
            }
          });
        });
      }

      it("original ordinary-to-fee-bump replacement must match Core PENDING without a second debit", async () => {
        await Env.use({
          profile,
          networkPassphrase: corpus.network,
          enforceTimeout: false,
        }, async (env) => {
          await prepare(env, replacement);
          const model = new RpcModel(env, { autoClose: false });
          const original = step(replacement, "original"),
            next = step(replacement, "same-payer-wrapper");
          assertEquals(original.submitted!.status, "PENDING");
          assertEquals(next.submitted!.status, "PENDING");
          const worldBefore = await env.snapshots.capture();
          assertEquals(
            (await model.server.sendTransaction(transaction(original))).status,
            "PENDING",
          );
          assertOnlyPendingChanged(
            worldBefore,
            await env.snapshots.capture(),
            0,
            1,
          );
          const retained = await model.snapshots.capture();
          let actual;
          try {
            actual = await model.server.sendTransaction(transaction(next));
          } catch (cause) {
            assertEquals(await model.snapshots.capture(), retained);
            throw cause;
          }
          assertEquals(actual.status, next.submitted!.status);
          assertOnlyPendingChanged(
            worldBefore,
            await env.snapshots.capture(),
            0,
            1,
          );
          const queued = await model.snapshots.capture();
          assertEquals(queued.pending.length, 1);
          assertEquals(
            queued.pending[0].envelope,
            b64(coreBytes(next.envelopeXdr!)),
          );
          await model.snapshots.restore(queued);
        });
      });
      it("same transaction hash with missing original proof retains Core signed-identity distinction", async () => {
        await Env.use({
          profile,
          networkPassphrase: corpus.network,
          enforceTimeout: false,
        }, async (env) => {
          await prepare(env, identity);
          const model = new RpcModel(env, { autoClose: false });
          const original = step(identity, "original"),
            changed = step(identity, "same-body-without-signature");
          assertEquals(
            (await model.server.sendTransaction(transaction(original))).status,
            "PENDING",
          );
          assertEquals(changed.submitted!.status, "TRY_AGAIN_LATER");
          const saved = await model.snapshots.capture();
          const actual = await model.server.sendTransaction(
            transaction(changed),
          );
          assertEquals(actual.status, changed.submitted!.status);
          assertEquals(await model.snapshots.capture(), saved);
        });
      });
    }
    if (selection !== "canonical") {
      for (const autoClose of [false, true]) {
        it(`client drops generated acknowledgement; exact wrapper retry is idempotent (autoClose=${autoClose})`, async () => {
          await Env.use({
            profile,
            networkPassphrase: corpus.network,
            enforceTimeout: false,
          }, async (env) => {
            await prepare(env, replacement);
            const model = new RpcModel(env, { autoClose });
            const original = step(replacement, "same-payer-wrapper");
            const tx = transaction(original),
              wire = tx.toEnvelope().toXDR("base64");
            await assertRejects(
              async () => {
                const accepted = await model.server.sendTransaction(tx);
                assertEquals(accepted.status, "PENDING");
                throw new Error(
                  "Client deliberately drops an already-generated acknowledgement",
                );
              },
              Error,
              "Client deliberately drops",
            );
            const pendingOrApplied = await model.snapshots.capture();
            assertEquals(pendingOrApplied.pending.length, autoClose ? 0 : 1);
            assertEquals(pendingOrApplied.ledgers.length, autoClose ? 1 : 0);
            assertEquals(
              (await model.server.sendTransaction(tx)).status,
              "DUPLICATE",
            );
            assertEquals(await model.snapshots.capture(), pendingOrApplied);
            if (!autoClose) {
              const closed = await model.close();
              assertEquals(closed.included, [hex(tx.hash())]);
              assertEquals(closed.remaining, []);
            }
            const receipt = await model.server.getTransaction(hex(tx.hash()));
            assert(receipt.status === "SUCCESS");
            assertEquals(receipt.resultXdr.feeCharged, 200n);
            const applied = await model.snapshots.capture();
            assertEquals(applied.ledgers.length, 1);
            assertEquals(applied.ledgers[0].transactions.length, 1);
            assertEquals(applied.ledgers[0].transactions[0].envelopeXdr, wire);
            await model.snapshots.restore(
              await model.snapshots.import(
                await model.snapshots.export(applied),
              ),
            );
            assertEquals(
              (await model.server.sendTransaction(tx)).status,
              "DUPLICATE",
            );
            assertEquals(await model.snapshots.capture(), applied);
            assertEquals(tx.toEnvelope().toXDR("base64"), wire);
          });
        });
      }
    }
  });
}
