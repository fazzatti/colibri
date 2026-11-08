import {
  assert,
  assertEquals,
  assertNotEquals,
  assertRejects,
} from "@std/assert";
import { stub } from "@std/testing/mock";
import { StellarAssetContract } from "@colibri/core";
import { host28Engine } from "@colibri/test-ledger-engines";
import { recordColibriTests } from "colibri-internal/tests/recorder/suite.ts";
import {
  Account,
  Address,
  Asset,
  Contract,
  nativeToScVal,
  Operation,
  SorobanDataBuilder,
  TransactionBuilder,
} from "stellar-sdk";
import { Env } from "@/env/env.ts";
import {
  createEngineProfile,
  currentEngine,
  type EngineManifest,
} from "@/env/engine/profiles.ts";
import { b64 } from "@/env/engine/codec.ts";
import { WasmHost } from "@/env/engine/wire.ts";
import * as ERROR from "@/env/error.ts";
import type { AccountFixture } from "@/env/accounts/types.ts";

const { describe, it } = recordColibriTests(import.meta.url);
const funding = 1000_0000000n;
const artifactRoot = Deno.env.get("COLIBRI_CONTRACT_AUTH_ARTIFACT_ROOT");
const profiles = artifactRoot
  ? await Promise.all(
    ([[28, "28.0.2"], [29, "29.0.1"]] as const).map(
      async ([protocol, version]) => {
        const stem = `${artifactRoot}/artifacts-p${protocol}/host-${
          version.replaceAll(".", "-")
        }`;
        const manifest = JSON.parse(
          await Deno.readTextFile(`${stem}.json`),
        ) as EngineManifest;
        assertEquals(manifest.protocol, protocol);
        const compressed = await Deno.readFile(`${stem}.wasm.gz`);
        return createEngineProfile(manifest, () =>
          Promise.resolve(b64(compressed)));
      },
    ),
  )
  : [currentEngine, host28Engine];
async function entry(env: Env, owner: AccountFixture) {
  const value = await env.accounts.get(owner.address);
  assert(value?.data.type === "account");
  return value.data.value;
}
async function nativeTransfer(
  env: Env,
  from: AccountFixture,
  to: AccountFixture,
  amount: bigint,
  refundableAllowance = 1000n,
) {
  const sac = await env.assets.deploySAC(Asset.native());
  const op = new Contract(sac.address).call(
    "transfer",
    Address.fromString(from.address).toScVal(),
    Address.fromString(to.address).toScVal(),
    nativeToScVal(amount, { type: "i128" }),
  );
  const before = await entry(env, from);
  const build = (fee: string, operation = op) =>
    new TransactionBuilder(
      new Account(from.address, before.seqNum.toString()),
      {
        networkPassphrase: env.networkPassphrase,
        fee,
      },
    ).addOperation(operation).setTimeout(30);
  const simulated = await env.transactions.simulate(
    build("100").build().toEnvelope(),
  );
  assert(op.body.type === "invokeHostFunction");
  const authorized = Operation.invokeHostFunction({
    func: op.body.value.hostFunction,
    auth: [...simulated.auth],
  });
  const tx = build("100", authorized)
    .setSorobanData(
      new SorobanDataBuilder(simulated.transactionData)
        .setResourceFee(
          (simulated.resourceFee + refundableAllowance).toString(),
        )
        .build(),
    ).build();
  tx.sign(from.keypair);
  return tx;
}

for (const profile of profiles) {
  describe(`Operation changes to its payer on protocol ${profile.protocol}`, () => {
    it("rolls back a real native fee/body/refund commit when its response is malformed or transport fails, then retries once", async () => {
      const env = await Env.create({
        profile,
        seed: "payer-response-rollback",
      });
      try {
        const payer = await env.accounts.create({ balanceStroops: funding });
        const recipient = await env.accounts.create({
          balanceStroops: funding,
        });
        const tx = await nativeTransfer(env, payer, recipient, 123n);
        const before = await env.snapshots.capture();
        const payerBefore = await entry(env, payer);
        const recipientBefore = await entry(env, recipient);
        for (const fault of ["malformed", "transport"] as const) {
          let applied = 0;
          const original = WasmHost.prototype.request;
          {
            using _fault = stub(
              WasmHost.prototype,
              "request",
              function (this: WasmHost, meta, blobs) {
                if (meta.op !== "apply_transaction") {
                  return original.call(this, meta, blobs);
                }
                const rawBefore = original.call(this, { op: "export" });
                const response = original.call(this, meta, blobs);
                assertEquals(response.meta.phase, "applied");
                assertEquals(response.meta.success, true);
                // The fault occurs after actual Rust execution and settlement,
                // so the assertion exercises the adapter's rollback boundary.
                const rawAfter = original.call(this, { op: "export" });
                assertNotEquals(rawAfter, rawBefore);
                applied += 1;
                if (fault === "transport") {
                  throw new TypeError(
                    "controlled post-commit transport failure",
                  );
                }
                return {
                  ...response,
                  meta: { ...response.meta, fees: null },
                };
              },
            );
            await assertRejects(
              () => env.transactions.apply(tx.toEnvelope()),
              fault === "malformed"
                ? ERROR.BridgeFailure
                : ERROR.InvalidArgument,
            );
          }
          assertEquals(applied, 1);
          assertEquals(await env.snapshots.capture(), before);
          assertEquals((await entry(env, payer)).toXDR(), payerBefore.toXDR());
          assertEquals(
            (await entry(env, recipient)).toXDR(),
            recipientBefore.toXDR(),
          );
        }
        const recovered = await env.transactions.apply(tx.toEnvelope());
        assert(recovered.phase === "applied" && recovered.success);
        assertEquals((await entry(env, payer)).seqNum, payerBefore.seqNum + 1n);
        assertEquals(
          (await entry(env, payer)).balance,
          payerBefore.balance - 123n - recovered.fees.charged,
        );
        assertEquals(
          (await entry(env, recipient)).balance,
          recipientBefore.balance + 123n,
        );
        const committed = await env.snapshots.capture();
        const repeated = await env.transactions.apply(tx.toEnvelope());
        assertEquals(repeated.phase, "rejected");
        assertEquals(await env.snapshots.capture(), committed);
      } finally {
        await env.dispose();
      }
    });
    it("retains a self-paid trustline and permits subsequent signed transactions and RPC snapshot replay", async () => {
      // Hold only the SDK timeout input stable while replaying the same call.
      const wallTime = Date.now();
      using _clock = stub(Date, "now", () => wallTime);
      const env = await Env.create({ profile, seed: "payer-regression" });
      try {
        const issuer = await env.accounts.create({ balanceStroops: funding });
        const john = await env.accounts.create({ balanceStroops: funding });
        const initialJohnSequence = (await entry(env, john)).seqNum;
        const config = (owner: AccountFixture) => ({
          source: owner.address,
          fee: "1000" as const,
          signers: [owner.signer],
          timeout: 30,
        });
        const token = await StellarAssetContract.deploy({
          code: "FIFO",
          issuer: issuer.address,
          networkConfig: env.networkConfig,
          config: config(issuer),
        });
        await token.trust({ address: john.address, config: config(john) });
        const trusted = await entry(env, john);
        assertEquals(trusted.numSubEntries, 1);
        assertEquals(trusted.seqNum, initialJohnSequence + 1n);
        assert(trusted.balance < funding);
        await token.mint({
          to: john.address,
          amount: 100n,
          config: config(issuer),
        });
        assertEquals(await token.balance({ id: john.address }), 100n);
        const saved = await env.snapshots.capture();
        // John has a subentry and remains the source, payer and sole signer.
        await token.transfer({
          from: john.address,
          to: issuer.address,
          amount: 25n,
          config: config(john),
        });
        assertEquals(await token.balance({ id: john.address }), 75n);
        assertEquals((await entry(env, john)).seqNum, initialJohnSequence + 2n);
        const replay = await env.snapshots.capture();
        await env.snapshots.restore(replay);
        assertEquals((await env.snapshots.capture()).bytes, replay.bytes);
        await env.snapshots.restore(saved);
        assertEquals(await token.balance({ id: john.address }), 100n);
        assertEquals((await entry(env, john)).toXDR(), trusted.toXDR());
        await token.transfer({
          from: john.address,
          to: issuer.address,
          amount: 25n,
          config: config(john),
        });
        assertEquals((await env.snapshots.capture()).bytes, replay.bytes);
      } finally {
        await env.dispose();
      }
    });

    for (const allowance of [0n, 1000n]) {
      it(`preserves the native payer's balance changes with ${allowance} extra refundable stroops`, async () => {
        const env = await Env.create({ profile });
        try {
          const alice = await env.accounts.create({ balanceStroops: funding });
          const bob = await env.accounts.create({ balanceStroops: funding });
          const initialSequence = (await entry(env, alice)).seqNum;
          const tx = await nativeTransfer(env, alice, bob, 123n, allowance);
          const receipt = await env.transactions.apply(tx.toEnvelope());
          assert(
            receipt.phase === "applied" && receipt.success,
            JSON.stringify(receipt.packet.meta),
          );
          assertEquals(
            (await entry(env, alice)).balance,
            funding - 123n - receipt.fees.charged,
          );
          assertEquals((await entry(env, bob)).balance, funding + 123n);
          assertEquals((await entry(env, alice)).seqNum, initialSequence + 1n);
          const writes = receipt.changes.filter((c) =>
            c.type === "ledgerEntryUpdated" &&
            c.value.data.type === "account" &&
            c.value.data.value.accountId.toXDR().every((b, n) =>
              b === alice.keypair.xdrAccountId().toXDR()[n]
            )
          );
          assertEquals(writes.length, 1);
          assert(writes[0].type === "ledgerEntryUpdated");
          assertEquals(receipt.fees.refunded, allowance);
          if (allowance === 0n) {
            assertEquals(receipt.txChangesAfter, []);
          } else {
            assert(receipt.txChangesAfter[0].type === "ledgerEntryState");
            assertEquals(
              receipt.txChangesAfter[0].value.toXDR(),
              writes[0].value.toXDR(),
            );
          }
          const snapshot = await env.snapshots.capture();
          await env.snapshots.restore(snapshot);
          assertEquals((await env.snapshots.capture()).bytes, snapshot.bytes);
        } finally {
          await env.dispose();
        }
      });
    }

    it("rolls back an included native transfer failure while retaining its fee and sequence", async () => {
      const env = await Env.create({ profile });
      try {
        const alice = await env.accounts.create({ balanceStroops: funding });
        const bob = await env.accounts.create({ balanceStroops: funding });
        const initialSequence = (await entry(env, alice)).seqNum;
        // Simulation sees exactly the host minimum reserve left. The actual
        // pre-operation fee debit makes the same transfer fail in the host.
        const tx = await nativeTransfer(env, alice, bob, funding - 10_000_000n);
        const receipt = await env.transactions.apply(tx.toEnvelope());
        assert(receipt.phase === "applied" && !receipt.success);
        assertEquals(receipt.transactionResult.result.type, "txFailed");
        assertEquals(receipt.changes, []);
        assertEquals(receipt.events, []);
        assertEquals(
          (await entry(env, alice)).balance,
          funding - receipt.fees.charged,
        );
        assertEquals((await entry(env, alice)).seqNum, initialSequence + 1n);
        assertEquals((await entry(env, bob)).balance, funding);
        assertEquals(receipt.fees.refundableConsumed, 0n);
        const saved = await env.snapshots.capture();
        await env.snapshots.restore(saved);
        assertEquals((await env.snapshots.capture()).bytes, saved.bytes);
      } finally {
        await env.dispose();
      }
    });
  });
}
