/** Public native-state branches. Actual-Core cross-products remain a separate gate. */
import { assert, assertEquals } from "@std/assert";
import { Keypair, Operation, TransactionBuilder, xdr } from "stellar-sdk";
import type { Env } from "@colibri/test-tooling/env";
import { recordColibriTests } from "colibri-internal/tests/recorder/suite.ts";
import {
  createAccountEnv,
  nativeAccount,
} from "colibri-internal/tests/env/account-world.ts";

const { describe, it } = recordColibriTests(import.meta.url);
const identity = (byte: number) =>
  Keypair.fromRawEd25519Seed(new Uint8Array(32).fill(byte));
type NativeFields = ReturnType<xdr.AccountEntry["toXdrObject"]>;

async function replace(
  env: Env,
  address: string,
  change: (value: NativeFields) => void,
) {
  const entry = await env.accounts.get(address);
  assert(entry?.data.type === "account");
  const object = entry.toXdrObject();
  assert(object.data.type === 0);
  change(object.data.account);
  await env.accounts.import(xdr.LedgerEntry.fromXdrObject(object), {
    onExists: "replace",
  });
}

function extension(buying: bigint, selling: bigint, sponsoring = 0) {
  return xdr.AccountEntryExt.fromXdrObject({
    v: 1,
    v1: {
      liabilities: { buying, selling },
      ext: {
        v: 2,
        v2: {
          numSponsored: 0,
          numSponsoring: sponsoring,
          signerSponsoringIDs: [],
          ext: { v: 0 },
        },
      },
    },
  }).toXdrObject();
}

describe("public CreateAccount preserves native state at reserve boundaries", () => {
  for (const liability of ["buying", "selling"] as const) {
    for (const delta of [-1n, 0n, 1n]) {
      it(`C10/C11 separates ${liability} liabilities at funding delta ${delta}`, async () => {
        const env = await createAccountEnv(`native ${liability} ${delta}`);
        try {
          const selling = liability === "selling" ? 500n : 0n;
          const buying = liability === "buying" ? 500n : 0n;
          const source = await env.accounts.create({
            balanceStroops: 20_000_100n + selling + delta,
          });
          await replace(env, source.address, (account) => {
            account.ext = extension(buying, selling);
            account.flags = 3;
            account.homeDomain = new xdr.XdrString("funding.example");
          });
          const before = await nativeAccount(env, source.address);
          const destination = identity(220);
          const tx = new TransactionBuilder(
            await env.rpc.server.getAccount(source.address),
            { fee: "100", networkPassphrase: env.networkPassphrase },
          ).addOperation(Operation.createAccount({
            destination: destination.publicKey(),
            startingBalance: "1",
          })).setTimeout(0).build();
          tx.sign(source.keypair);
          const sent = await env.rpc.server.sendTransaction(tx);
          assertEquals(sent.status, "PENDING");
          const receipt = await env.rpc.server.getTransaction(sent.hash);
          assert(receipt.status !== "NOT_FOUND");
          assertEquals(receipt.status, delta < 0n ? "FAILED" : "SUCCESS");
          assertEquals(receipt.resultXdr.feeCharged, 100n);
          const after = await nativeAccount(env, source.address);
          assertEquals(
            after.balance,
            before.balance - 100n - (delta < 0n ? 0n : 10_000_000n),
          );
          assertEquals(after.seqNum, before.seqNum + 1n);
          assertEquals(after.flags, before.flags);
          assertEquals(after.homeDomain, before.homeDomain);
          assert(after.ext.type === "v1");
          assertEquals(after.ext.value.liabilities.buying, buying);
          assertEquals(after.ext.value.liabilities.selling, selling);
          assertEquals(
            await env.accounts.get(destination.publicKey()) === undefined,
            delta < 0n,
          );
          const result = receipt.resultXdr.result;
          assert(result.type === "txSuccess" || result.type === "txFailed");
          const op = result.value[0];
          assert(op.type === "opInner" && op.value.type === "createAccount");
          assertEquals(
            op.value.value.type,
            delta < 0n ? "createAccountUnderfunded" : "createAccountSuccess",
          );
          const saved = await env.snapshots.capture();
          await env.snapshots.restore(saved);
          assertEquals(await env.snapshots.capture(), saved);
        } finally {
          await env.dispose();
        }
      });
    }
  }

  it("C06 duplicate rejection preserves every byte of a rich existing destination", async () => {
    const env = await createAccountEnv("rich destination refusal");
    try {
      const evidence = JSON.parse(
        await Deno.readTextFile(
          new URL(
            "../../../_internal/env-engine/fixtures/create-account-core.json",
            import.meta.url,
          ),
        ),
      ) as {
        cases: {
          protocol: number;
          name: string;
          ledger: number;
          timestamp: string;
          beforeTransaction: { entryHex: string }[];
        }[];
      };
      const row = evidence.cases.find((row) =>
        row.protocol === env.profile.protocol &&
        row.name === "rich-native-funding"
      );
      assert(row);
      await env.testing.ledger.set({
        sequence: row.ledger,
        timestamp: BigInt(row.timestamp),
      });
      const rich = row.beforeTransaction.map((entry) =>
        xdr.LedgerEntry.fromXDR(entry.entryHex, "hex")
      ).find((entry) =>
        entry.data.type === "account" && entry.data.value.signers.length > 0
      );
      assert(rich?.data.type === "account");
      const object = rich.toXdrObject();
      assert(object.data.type === 0);
      object.data.account.flags = 3;
      object.data.account.homeDomain = new xdr.XdrString("destination.example");
      object.data.account.thresholds = new Uint8Array([1, 2, 3, 4]);
      const imported = await env.accounts.import(
        xdr.LedgerEntry.fromXdrObject(object),
      );
      const before = (await env.accounts.get(imported.address))!.toXDR();
      const source = await env.accounts.create({
        balanceStroops: 1_000_000_000n,
      });
      const initial = await nativeAccount(env, source.address);
      const tx = new TransactionBuilder(
        await env.rpc.server.getAccount(source.address),
        {
          fee: "100",
          networkPassphrase: env.networkPassphrase,
        },
      ).addOperation(
        Operation.createAccount({
          destination: imported.address,
          startingBalance: "0",
        }),
      )
        .setTimeout(0).build();
      tx.sign(source.keypair);
      const sent = await env.rpc.server.sendTransaction(tx);
      assertEquals(sent.status, "PENDING");
      const receipt = await env.rpc.server.getTransaction(sent.hash);
      assert(receipt.status === "FAILED");
      assertEquals(receipt.resultXdr.feeCharged, 100n);
      assert(receipt.resultXdr.result.type === "txFailed");
      const op = receipt.resultXdr.result.value[0];
      assert(op.type === "opInner" && op.value.type === "createAccount");
      assertEquals(op.value.value.type, "createAccountAlreadyExist");
      assertEquals((await env.accounts.get(imported.address))!.toXDR(), before);
      const after = await nativeAccount(env, source.address);
      assertEquals(after.balance, initial.balance - 100n);
      assertEquals(after.seqNum, initial.seqNum + 1n);
    } finally {
      await env.dispose();
    }
  });

  for (
    const test of [
      {
        name: "raw counter overflow",
        count: 0xffffffff,
        subentries: 0,
        balance: 0x7fffffffffffffffn,
        error: "opTooManySponsoring",
      },
      {
        name: "combined counter overflow",
        count: 0xfffffffd,
        subentries: 1,
        balance: 0x7fffffffffffffffn,
        error: "opTooManySponsoring",
      },
      {
        name: "reserve error before counter overflow",
        count: 0xffffffff,
        subentries: 0,
        balance: 0n,
        error: "createAccountLowReserve",
      },
      {
        name: "exact sponsoring capacity",
        count: 0xfffffffd,
        subentries: 0,
        balance: 0x7fffffffffffffffn,
        error: undefined,
      },
    ]
  ) {
    it(`C12 enforces ${test.name} through signed begin/create/end operations`, async () => {
      const env = await createAccountEnv(`sponsor ${test.name}`);
      try {
        const source = await env.accounts.create({
          balanceStroops: 1_000_000_000n,
        });
        const sponsor = await env.accounts.create({
          balanceStroops: test.balance,
        });
        await replace(env, sponsor.address, (account) => {
          account.numSubEntries = test.subentries;
          account.ext = extension(0n, 0n, test.count);
        });
        const before = (await env.accounts.get(sponsor.address))!.toXDR();
        const initial = await nativeAccount(env, source.address);
        const destination = identity(221);
        const tx = new TransactionBuilder(
          await env.rpc.server.getAccount(source.address),
          {
            fee: "100",
            networkPassphrase: env.networkPassphrase,
          },
        ).addOperation(Operation.beginSponsoringFutureReserves({
          sponsoredId: destination.publicKey(),
          source: sponsor.address,
        })).addOperation(
          Operation.createAccount({
            destination: destination.publicKey(),
            startingBalance: "0",
          }),
        )
          .addOperation(
            Operation.endSponsoringFutureReserves({
              source: destination.publicKey(),
            }),
          )
          .setTimeout(0).build();
        tx.sign(source.keypair, sponsor.keypair, destination);
        const sent = await env.rpc.server.sendTransaction(tx);
        assertEquals(sent.status, "PENDING");
        const receipt = await env.rpc.server.getTransaction(sent.hash);
        assert(receipt.status !== "NOT_FOUND");
        assertEquals(receipt.status, test.error ? "FAILED" : "SUCCESS");
        assertEquals(receipt.resultXdr.feeCharged, 300n);
        const afterSource = await nativeAccount(env, source.address);
        assertEquals(afterSource.balance, initial.balance - 300n);
        assertEquals(afterSource.seqNum, initial.seqNum + 1n);
        if (test.error) {
          assertEquals(
            (await env.accounts.get(sponsor.address))!.toXDR(),
            before,
          );
          assertEquals(
            await env.accounts.get(destination.publicKey()),
            undefined,
          );
          assert(receipt.resultXdr.result.type === "txFailed");
          const op = receipt.resultXdr.result.value[1];
          if (test.error === "opTooManySponsoring") {
            assertEquals(op.type, test.error);
          } else {
            assert(op.type === "opInner" && op.value.type === "createAccount");
            assertEquals(op.value.value.type, test.error);
          }
        } else {
          const after = await nativeAccount(env, sponsor.address);
          assertEquals(after.balance, test.balance);
          assert(after.ext.type === "v1" && after.ext.value.ext.type === "v2");
          assertEquals(after.ext.value.ext.value.numSponsoring, 0xffffffff);
          const created = await nativeAccount(env, destination.publicKey());
          assertEquals(created.balance, 0n);
          assert(
            created.ext.type === "v1" && created.ext.value.ext.type === "v2",
          );
          assertEquals(created.ext.value.ext.value.numSponsored, 2);
        }
        const saved = await env.snapshots.capture();
        await env.snapshots.restore(saved);
        assertEquals(await env.snapshots.capture(), saved);
      } finally {
        await env.dispose();
      }
    });
  }
});
