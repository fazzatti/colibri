import { assert, assertEquals, assertRejects } from "@std/assert";
import {
  Account,
  Keypair,
  Operation,
  TransactionBuilder,
  xdr,
} from "stellar-sdk";
import { recordColibriTests } from "colibri-internal/tests/recorder/suite.ts";
import {
  createAccountEnv,
  nativeAccount,
} from "colibri-internal/tests/env/account-world.ts";
import { b64, hex, unb64 } from "@/env/engine/codec.ts";
import { pack, unpack } from "@/env/engine/wire.ts";

const { describe, it } = recordColibriTests(import.meta.url);

describe("canonical pending account-creation snapshot preservation", () => {
  for (const role of ["source", "operation", "outer-payer"] as const) {
    it(`preserves queued state after ${role} authorization revocation and rejects it at live collection without a fee`, async () => {
      const env = await createAccountEnv("pending authorization changes", {
        rpc: { autoClose: false },
      });
      try {
        const source = await env.accounts.create({
          balanceStroops: 100_000_000n,
        });
        const other = await env.accounts.create({
          balanceStroops: 100_000_000n,
        });
        const destination = Keypair.fromRawEd25519Seed(
          new Uint8Array(32).fill(242),
        );
        const inner = new TransactionBuilder(
          await env.rpc.server.getAccount(source.address),
          {
            fee: "1000",
            networkPassphrase: env.networkPassphrase,
          },
        ).addOperation(Operation.createAccount({
          destination: destination.publicKey(),
          startingBalance: "1",
          ...(role === "operation" ? { source: other.address } : {}),
        })).setTimeout(0).build();
        inner.sign(source.keypair);
        if (role === "operation") inner.sign(other.keypair);
        const transaction = role === "outer-payer"
          ? TransactionBuilder.buildFeeBumpTransaction(
            other.keypair,
            "1000",
            inner,
            env.networkPassphrase,
          )
          : inner;
        if (role === "outer-payer") transaction.sign(other.keypair);
        const sent = await env.rpc.server.sendTransaction(transaction);
        assertEquals(sent.status, "PENDING");
        const revoked = role === "source" ? source : other;
        const previous = await env.accounts.get(revoked.address);
        assert(previous?.data.type === "account");
        const locked = new xdr.LedgerEntry({
          lastModifiedLedgerSeq: previous.lastModifiedLedgerSeq,
          data: xdr.LedgerEntryData.account(xdr.AccountEntry.fromXdrObject({
            ...previous.data.value.toXdrObject(),
            thresholds: new Uint8Array([0, 1, 1, 1]),
          })),
          ext: previous.ext,
        });
        await env.accounts.import(locked, { onExists: "replace" });
        const beforeSource = await env.accounts.get(source.address),
          beforeOther = await env.accounts.get(other.address);
        const pending = await env.snapshots.capture();
        assertEquals(await env.snapshots.export(pending), pending.bytes);
        await env.snapshots.restore(pending);
        assertEquals(await env.snapshots.capture(), pending);
        const fork = await env.snapshots.fork(pending);
        try {
          assertEquals(await fork.snapshots.capture(), pending);
          const closed = await fork.rpc.close();
          assertEquals(closed.included, []);
          assertEquals(closed.remaining, []);
          assertEquals(
            (await fork.rpc.server.getTransaction(sent.hash)).status,
            "NOT_FOUND",
          );
          assertEquals(
            (await fork.accounts.get(source.address))?.toXDR(),
            beforeSource?.toXDR(),
          );
          assertEquals(
            (await fork.accounts.get(other.address))?.toXDR(),
            beforeOther?.toXDR(),
          );
          assertEquals(
            await fork.accounts.get(destination.publicKey()),
            undefined,
          );
          assertEquals(await env.snapshots.capture(), pending);
        } finally {
          await fork.dispose();
        }
      } finally {
        await env.dispose();
      }
    });
  }

  it("rejects missing, malformed, fee-inconsistent, mismatched-source and different-envelope admission contexts atomically", async () => {
    const env = await createAccountEnv("pending context negatives", {
      rpc: { autoClose: false },
    });
    try {
      const source = await env.accounts.create({
        balanceStroops: 100_000_000n,
      });
      const sequence = (await nativeAccount(env, source.address)).seqNum;
      const destination = Keypair.fromRawEd25519Seed(
        new Uint8Array(32).fill(243),
      );
      const build = (fee: string) => {
        const tx = new TransactionBuilder(
          new Account(source.address, String(sequence + 9n)),
          {
            fee,
            networkPassphrase: env.networkPassphrase,
          },
        ).addOperation(
          Operation.createAccount({
            destination: destination.publicKey(),
            startingBalance: "1",
          }),
        )
          .setMinAccountSequence(String(sequence)).setTimeout(0).build();
        tx.sign(source.keypair);
        return tx;
      };
      assertEquals(
        (await env.rpc.server.sendTransaction(build("1000"))).status,
        "PENDING",
      );
      const original = await env.rpc.snapshot();
      const before = await env.snapshots.capture();
      assert(original.pending[0].classicAdmission);
      for (
        const kind of [
          "missing",
          "malformed",
          "fee",
          "sequence",
          "envelope",
        ] as const
      ) {
        const invalid = structuredClone(original);
        if (kind === "missing") delete invalid.pending[0].classicAdmission;
        else if (kind === "malformed") {
          invalid.pending[0].classicAdmission = "not-base64";
        } else if (kind === "envelope") {
          const other = build("1001");
          Object.assign(invalid.pending[0], {
            hash: hex(other.hash()),
            envelope: other.toXDR(),
            bid: other.fee,
            sequence: other.sequence,
          });
        } else {
          const frame = unpack(unb64(original.pending[0].classicAdmission));
          if (kind === "fee") {
            (frame.meta.config as Record<string, unknown>).base_fee = "1001";
          } else {
            let changed = false;
            for (const row of frame.meta.entries as { value: number }[]) {
              const entry = xdr.LedgerEntry.fromXDR(frame.blobs[row.value]);
              if (
                entry.data.type === "account" &&
                entry.data.value.accountId.toXDR("base64") ===
                  source.keypair.xdrAccountId().toXDR("base64")
              ) {
                frame.blobs[row.value] = new Uint8Array(new xdr.LedgerEntry({
                  lastModifiedLedgerSeq: entry.lastModifiedLedgerSeq,
                  data: xdr.LedgerEntryData.account(
                    xdr.AccountEntry.fromXdrObject({
                      ...entry.data.value.toXdrObject(),
                      seqNum: sequence + 1n,
                    }),
                  ),
                  ext: entry.ext,
                }).toXDR());
                changed = true;
              }
            }
            assert(changed);
          }
          invalid.pending[0].classicAdmission = b64(
            pack(frame.meta, frame.blobs),
          );
        }
        await assertRejects(
          () => env.rpc.restore(invalid),
          Error,
          undefined,
          kind,
        );
        assertEquals(await env.snapshots.capture(), before, kind);
      }
    } finally {
      await env.dispose();
    }
  });
  for (const wrapped of [false, true]) {
    it(`preserves a valid ${wrapped ? "fee-bump" : "ordinary"} V2 sequence jump before application`, async () => {
      const env = await createAccountEnv("pending V2 sequence jump", {
        rpc: { autoClose: false },
      });
      try {
        const source = await env.accounts.create({
          balanceStroops: 100_000_000n,
        });
        const payer = await env.accounts.create({
          balanceStroops: 100_000_000n,
        });
        const initial = await nativeAccount(env, source.address);
        const destination = Keypair.fromRawEd25519Seed(
          new Uint8Array(32).fill(241),
        );
        const inner = new TransactionBuilder(
          new Account(source.address, String(initial.seqNum + 9n)),
          {
            fee: "1000",
            networkPassphrase: env.networkPassphrase,
          },
        ).addOperation(
          Operation.createAccount({
            destination: destination.publicKey(),
            startingBalance: "1",
          }),
        )
          .setMinAccountSequence(String(initial.seqNum)).setTimeout(0).build();
        inner.sign(source.keypair);
        const transaction = wrapped
          ? TransactionBuilder.buildFeeBumpTransaction(
            payer.keypair,
            "1000",
            inner,
            env.networkPassphrase,
          )
          : inner;
        if (wrapped) transaction.sign(payer.keypair);
        const sent = await env.rpc.server.sendTransaction(transaction);
        assertEquals(sent.status, "PENDING");
        const pending = await env.snapshots.capture();
        assertEquals(await env.snapshots.export(pending), pending.bytes);
        await env.snapshots.restore(pending);
        assertEquals(await env.snapshots.capture(), pending);
        const fork = await env.snapshots.fork(pending);
        try {
          assertEquals(await fork.snapshots.capture(), pending);
          assertEquals((await fork.rpc.close()).included, [sent.hash]);
          const result = await fork.rpc.server.getTransaction(sent.hash);
          assert(result.status === "SUCCESS");
          assertEquals(result.envelopeXdr.toXDR("base64"), transaction.toXDR());
          assertEquals(result.resultXdr.feeCharged, wrapped ? 200n : 100n);
          assertEquals(
            (await nativeAccount(fork, source.address)).seqNum,
            initial.seqNum + 10n,
          );
          assertEquals(await env.snapshots.capture(), pending);
        } finally {
          await fork.dispose();
        }
      } finally {
        await env.dispose();
      }
    });
  }
});
