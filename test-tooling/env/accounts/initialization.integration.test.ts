import {
  assert,
  assertEquals,
  assertNotEquals,
  assertRejects,
} from "@std/assert";
import { recordColibriTests } from "colibri-internal/tests/recorder/suite.ts";
import { host28Engine } from "@colibri/test-ledger-engines";
import { currentEngine, Env } from "@/env/index.ts";
import { RpcModel } from "@/env/rpc/index.ts";
import * as ERROR from "@/env/error.ts";

const { describe, it } = recordColibriTests(import.meta.url);

describe("Canonical native account fixture initialization", () => {
  for (const profile of [host28Engine, currentEngine]) {
    it(`P${profile.protocol} derives creation sequence and exact Core account defaults without closing a ledger`, async () => {
      for (
        const [ledger, sequence] of [[0, 0n], [1, 4_294_967_296n], [
          100,
          429_496_729_600n,
        ], [2_147_483_647, 9_223_372_032_559_808_512n]] as const
      ) {
        await Env.use({ profile }, async (env) => {
          await env.testing.ledger.set({ sequence: ledger });
          const before = env.ledger.info();
          const generated = await env.accounts.create({ balanceStroops: 17n });
          const entry = await env.accounts.get(generated.address);
          assert(entry?.data.type === "account");
          const account = entry.data.value;
          assertEquals(account.seqNum, sequence);
          if (ledger !== 0) assertNotEquals(account.seqNum, 0n);
          assertEquals(entry.lastModifiedLedgerSeq, ledger);
          assertEquals(entry.ext.type, "v0");
          assertEquals(account.balance, 17n);
          assertEquals(
            account.thresholds.toBytes(),
            new Uint8Array([1, 0, 0, 0]),
          );
          assertEquals(account.flags, 0);
          assertEquals(account.numSubEntries, 0);
          assertEquals(account.signers, []);
          assertEquals(account.homeDomain.toStringStrict(), "");
          assertEquals(account.inflationDest, null);
          assertEquals(account.ext.type, "v0");
          assertEquals(env.ledger.info(), before);
        });
      }
    });

    it(`P${profile.protocol} preserves explicit sequence controls and performs no funding-source debit or fee`, async () => {
      await Env.use({ profile }, async (env) => {
        const owner = await env.accounts.create({
          name: "owner",
          balanceStroops: 999n,
          sequence: 7n,
        });
        const untouched = await env.accounts.get(owner.address);
        assert(untouched);
        const ledger = env.ledger.info();
        const account = await env.accounts.create({
          balanceStroops: 21n,
          sequence: 0n,
        });
        const entry = await env.accounts.get(account.address);
        assert(entry?.data.type === "account");
        assertEquals(entry.data.value.seqNum, 0n);
        assertEquals(entry.data.value.balance, 21n);
        assertEquals(
          (await env.accounts.get(owner.address))?.toXDR(),
          untouched.toXDR(),
        );
        assertEquals(env.ledger.info(), ledger);
      });
    });

    it(`P${profile.protocol} rejects duplicate identities and preserves omitted replacement sequence after binding`, async () => {
      await Env.use({ profile, seed: "canonical-replacement" }, async (env) => {
        const original = await env.accounts.create({
          name: "owner",
          balanceStroops: 99n,
        });
        const entry = await env.accounts.get(original.address);
        assert(entry?.data.type === "account");
        const sequence = entry.data.value.seqNum;
        const snapshot = await env.snapshots.capture();
        await assertRejects(
          () => env.accounts.create({ name: "owner", balanceStroops: 101n }),
          ERROR.InvalidArgument,
        );
        assertEquals((await env.snapshots.capture()).bytes, snapshot.bytes);
        await env.testing.ledger.set({
          sequence: env.ledger.info().sequence + 1,
        });
        const replacement = await env.accounts.create({
          name: "owner",
          balanceStroops: 101n,
          onExists: "replace",
        });
        assertEquals(replacement.address, original.address);
        const replaced = await env.accounts.get(original.address);
        assert(replaced?.data.type === "account");
        assertEquals(replaced.data.value.seqNum, sequence);
        assertEquals(replaced.data.value.balance, 101n);
        assertEquals(
          replaced.data.value.thresholds.toXDR(),
          entry.data.value.thresholds.toXDR(),
        );
        const model = new RpcModel(env);
        await env.accounts.register({
          address: original.address,
          balanceStroops: 103n,
          onExists: "replace",
        });
        assertEquals(
          (await model.server.getAccount(original.address)).sequenceNumber(),
          String(sequence),
        );
        const before = await model.snapshots.capture();
        await assertRejects(
          () =>
            env.accounts.create({
              name: "owner",
              balanceStroops: 104n,
              sequence: 0n,
              onExists: "replace",
            }),
          ERROR.Unsupported,
        );
        assertEquals(await model.snapshots.capture(), before);
      });
    });
  }
});
