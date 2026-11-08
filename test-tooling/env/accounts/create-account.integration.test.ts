import { assert, assertEquals, assertRejects, assertThrows } from "@std/assert";
import {
  Keypair,
  MuxedAccount,
  Operation,
  rpc,
  TransactionBuilder,
  xdr,
} from "stellar-sdk";
import { recordColibriTests } from "colibri-internal/tests/recorder/suite.ts";
import { currentEngine, type Env } from "@colibri/test-tooling/env";
import { host28Engine } from "@colibri/test-ledger-engines";
import { fileURLToPath } from "node:url";
import { createClassicTransactionPipeline } from "@colibri/core/classic-transaction";

import {
  createAccountEnv as createEnv,
  nativeAccount,
} from "colibri-internal/tests/env/account-world.ts";

const { describe, it } = recordColibriTests(import.meta.url);

describe("account fixture profile selection", () => {
  it("loads the actual default or explicit protocol and rejects unknown protocol flags in isolated processes", async () => {
    const config = fileURLToPath(
      new URL("../../../deno.json", import.meta.url),
    );
    const helper = import.meta.resolve(
      "colibri-internal/tests/env/account-world.ts",
    );
    const directories = [
      fileURLToPath(
        new URL(
          "./engines/",
          import.meta.resolve("@colibri/test-ledger-engines"),
        ),
      ),
      fileURLToPath(
        new URL(
          "./engine/artifacts/",
          import.meta.resolve("@colibri/test-tooling/env"),
        ),
      ),
    ];
    const preserved = Object.fromEntries(
      ["DENO_DIR", "HOME", "TMPDIR"].flatMap((key) => {
        const value = Deno.env.get(key);
        return value === undefined ? [] : [[key, value]];
      }),
    );
    const run = async (flags: Record<string, string>) => {
      const code = `
        const { createAccountEnv, nativeAccount } = await import(${
        JSON.stringify(helper)
      });
        const env = await createAccountEnv("profile-routing");
        try {
          const holder = await env.accounts.create({ balanceStroops: 100_000_000n });
          const account = await nativeAccount(env, holder.address);
          console.log(JSON.stringify({ protocol: env.ledger.info().protocol, sha256: env.profile.sha256, balance: String(account.balance) }));
        } finally { await env.dispose(); }
      `;
      // Explicit child environments keep these fixture flags out of parallel suites.
      const deadline = new AbortController();
      const timer = setTimeout(() => deadline.abort(), 30_000);
      try {
        return await new Deno.Command(Deno.execPath(), {
          args: [
            "eval",
            "--cached-only",
            "--frozen",
            "--config",
            config,
            "--v8-flags=--max-old-space-size=256",
            code,
          ],
          clearEnv: true,
          env: {
            ...preserved,
            DENO_NO_PROMPT: "1",
            DENO_NO_UPDATE_CHECK: "1",
            ...flags,
          },
          signal: deadline.signal,
        }).output();
      } finally {
        clearTimeout(timer);
      }
    };
    const selections: {
      flags: Record<string, string>;
      profile: typeof currentEngine;
    }[] = [
      { flags: {}, profile: currentEngine },
      {
        flags: {
          COLIBRI_ACCOUNT_CREATION_PROTOCOL: "28",
          COLIBRI_ACCOUNT_CREATION_ARTIFACT_DIR: directories[0],
        },
        profile: host28Engine,
      },
      {
        flags: {
          COLIBRI_ACCOUNT_CREATION_PROTOCOL: "29",
          COLIBRI_ACCOUNT_CREATION_ARTIFACT_DIR: directories[1],
        },
        profile: currentEngine,
      },
    ];
    const decoder = new TextDecoder();
    for (const { flags, profile } of selections) {
      const result = await run(flags);
      assert(result.success, decoder.decode(result.stderr));
      assertEquals(JSON.parse(decoder.decode(result.stdout)), {
        protocol: profile.protocol,
        sha256: profile.sha256,
        balance: "100000000",
      });
    }
    const invalid = await run({
      COLIBRI_ACCOUNT_CREATION_PROTOCOL: "27",
      COLIBRI_ACCOUNT_CREATION_ARTIFACT_DIR: directories[1],
    });
    assertEquals(invalid.success, false);
    assertEquals(decoder.decode(invalid.stdout), "");
    assert(decoder.decode(invalid.stderr).includes("AssertionError"));
    assert(decoder.decode(invalid.stderr).includes("account-world.ts"));
  });
});

describe("canonical CreateAccount through the normal SDK and Env RPC", () => {
  for (const count of [1, 2, 100]) {
    it(`enforces zero/below/exact/higher bids and charges only configured inclusion for ${count} Classic operations`, async () => {
      for (const bid of [0, 136, 137, 500]) {
        const env = await createEnv("Classic operation count and fee");
        try {
          await env.testing.network.configure({ base_fee: 137n });
          const source = await env.accounts.create({
            balanceStroops: 10_000_000_000n,
          });
          const builder = new TransactionBuilder(
            await env.rpc.server.getAccount(source.address),
            { fee: String(bid), networkPassphrase: env.networkPassphrase },
          );
          const destinations = Array.from(
            { length: count },
            (_, index) =>
              Keypair.fromRawEd25519Seed(new Uint8Array(32).fill(index + 1)),
          );
          for (const destination of destinations) {
            builder.addOperation(
              Operation.createAccount({
                destination: destination.publicKey(),
                startingBalance: "1",
              }),
            );
          }
          const transaction = builder.setTimeout(0).build();
          assertEquals(transaction.fee, String(bid * count));
          transaction.sign(source.keypair);
          const before = await env.snapshots.capture();
          const sent = await env.rpc.server.sendTransaction(transaction);
          if (bid < 137) {
            assertEquals(sent.status, "ERROR");
            assertEquals(sent.errorResult?.result.type, "txInsufficientFee");
            assertEquals(await env.snapshots.capture(), before);
          } else {
            assertEquals(sent.status, "PENDING");
            const result = await env.rpc.server.getTransaction(sent.hash);
            assert(result.status === "SUCCESS");
            assertEquals(result.resultXdr.feeCharged, 137n * BigInt(count));
            assertEquals(
              (await nativeAccount(env, source.address)).balance,
              10_000_000_000n - BigInt(count) * (10_000_000n + 137n),
            );
            assert(result.resultMetaXdr.type === "v4");
            assertEquals(result.resultMetaXdr.value.sorobanMeta, null);
            assertEquals(result.resultMetaXdr.value.operations.length, count);
            for (const destination of destinations) {
              assertEquals(
                (await nativeAccount(env, destination.publicKey())).seqNum,
                101n << 32n,
              );
            }
          }
        } finally {
          await env.dispose();
        }
      }
    });
  }

  for (const wrapped of [false, true]) {
    it(`checks the full ${wrapped ? "outer" : "ordinary"} bid at below/exact/above payer availability instead of only the eventual charge`, async () => {
      for (const delta of [-1n, 0n, 1n]) {
        const env = await createEnv("full bid affordability");
        try {
          const bid = wrapped ? 2_000n : 1_000n;
          const source = await env.accounts.create({
            balanceStroops: wrapped
              ? 1_000_000_000n
              : 10_000_000n + bid + delta,
          });
          const payer = wrapped
            ? await env.accounts.create({
              balanceStroops: 10_000_000n + bid + delta,
            })
            : source;
          const destination = Keypair.fromRawEd25519Seed(
            new Uint8Array(32).fill(213),
          );
          const sourceBefore = await nativeAccount(env, source.address),
            payerBefore = await nativeAccount(env, payer.address);
          const inner = new TransactionBuilder(
            await env.rpc.server.getAccount(source.address),
            { fee: "1000", networkPassphrase: env.networkPassphrase },
          )
            .addOperation(
              Operation.createAccount({
                destination: destination.publicKey(),
                startingBalance: "1",
              }),
            ).setTimeout(0).build();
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
          const before = await env.snapshots.capture();
          const sent = await env.rpc.server.sendTransaction(transaction);
          if (delta < 0n) {
            assertEquals(sent.status, "ERROR");
            assertEquals(
              sent.errorResult?.result.type,
              "txInsufficientBalance",
            );
            assertEquals(await env.snapshots.capture(), before);
          } else {
            assertEquals(sent.status, "PENDING");
            const result = await env.rpc.server.getTransaction(sent.hash);
            assertEquals(result.status, wrapped ? "SUCCESS" : "FAILED");
            assert(result.status !== "NOT_FOUND");
            assertEquals(result.resultXdr.feeCharged, wrapped ? 200n : 100n);
            assertEquals(
              (await nativeAccount(env, source.address)).seqNum,
              sourceBefore.seqNum + 1n,
            );
            if (wrapped) {
              assertEquals(
                (await nativeAccount(env, source.address)).balance,
                sourceBefore.balance - 10_000_000n,
              );
              assertEquals(
                (await nativeAccount(env, payer.address)).balance,
                payerBefore.balance - 200n,
              );
              assertEquals(
                (await nativeAccount(env, payer.address)).seqNum,
                payerBefore.seqNum,
              );
            } else {
              assertEquals(
                (await nativeAccount(env, source.address)).balance,
                sourceBefore.balance - 100n,
              );
              assertEquals(
                await env.accounts.get(destination.publicKey()),
                undefined,
              );
            }
          }
        } finally {
          await env.dispose();
        }
      }
    });
  }
  it("accepts the original signed legacy v0 container and preserves its bytes through native execution and restore", async () => {
    const env = await createEnv("legacy account creation");
    try {
      const source = await env.accounts.create({
        balanceStroops: 1_000_000_000n,
      });
      const account = await env.rpc.server.getAccount(source.address);
      const envelope = xdr.TransactionEnvelope.envelopeTypeTxV0(
        new xdr.TransactionV0Envelope({
          tx: new xdr.TransactionV0({
            sourceAccountEd25519: source.keypair.rawPublicKey(),
            fee: 100,
            seqNum: BigInt(account.sequenceNumber()) + 1n,
            timeBounds: null,
            memo: xdr.Memo.memoNone(),
            operations: [
              Operation.createAccount({
                destination: Keypair.fromRawEd25519Seed(
                  new Uint8Array(32).fill(212),
                ).publicKey(),
                startingBalance: "1",
              }),
            ],
            ext: xdr.TransactionV0Ext.v0(),
          }),
          signatures: [],
        }),
      );
      const transaction = TransactionBuilder.fromXDR(
        envelope,
        env.networkPassphrase,
      );
      transaction.sign(source.keypair);
      const original = transaction.toXDR();
      const sent = await env.rpc.server.sendTransaction(transaction);
      assertEquals(sent.status, "PENDING");
      const result = await env.rpc.server.getTransaction(sent.hash);
      assert(result.status === "SUCCESS");
      assertEquals(result.envelopeXdr.type, "envelopeTypeTxV0");
      assertEquals(result.envelopeXdr.toXDR("base64"), original);
      assertEquals(result.resultXdr.feeCharged, 100n);
      const saved = await env.snapshots.capture();
      await env.snapshots.restore(saved);
      assertEquals(await env.snapshots.capture(), saved);
    } finally {
      await env.dispose();
    }
  });
  for (const wrapped of [false, true]) {
    for (const invalidation of ["fee", "balance"] as const) {
      it(`revalidates ${wrapped ? "wrapped" : "ordinary"} pending creation after a ${invalidation} change without a fee, sequence effect or fabricated inclusion`, async () => {
        const env = await createEnv("pending creation revalidation", {
          rpc: { autoClose: false },
        });
        try {
          const source = await env.accounts.create({
            balanceStroops: 1_000_000_000n,
          });
          const payer = await env.accounts.create({
            balanceStroops: 1_000_000_000n,
          });
          const destination = Keypair.fromRawEd25519Seed(
            new Uint8Array(32).fill(209),
          );
          const inner = new TransactionBuilder(
            await env.rpc.server.getAccount(source.address),
            {
              fee: "100",
              networkPassphrase: env.networkPassphrase,
            },
          ).addOperation(
            Operation.createAccount({
              destination: destination.publicKey(),
              startingBalance: "1",
            }),
          ).setTimeout(0).build();
          inner.sign(source.keypair);
          const transaction = wrapped
            ? TransactionBuilder.buildFeeBumpTransaction(
              payer.keypair,
              "100",
              inner,
              env.networkPassphrase,
            )
            : inner;
          if (wrapped) transaction.sign(payer.keypair);
          const original = transaction.toXDR();
          const sent = await env.rpc.server.sendTransaction(transaction);
          assertEquals(sent.status, "PENDING");
          if (invalidation === "fee") {
            await env.testing.network.configure({ base_fee: 200n });
          } else {await env.accounts.register({
              address: wrapped ? payer.address : source.address,
              balanceStroops: 0n,
              onExists: "replace",
            });}
          const sourceBefore = await env.accounts.get(source.address);
          const payerBefore = await env.accounts.get(payer.address);
          const pending = await env.snapshots.capture();
          assertEquals(
            (await env.rpc.snapshot()).pending[0].envelope,
            original,
          );
          const closed = await env.rpc.close();
          assertEquals(closed.included, []);
          assertEquals(closed.remaining, []);
          assertEquals(env.ledger.info().sequence, 101);
          assertEquals(
            (await env.accounts.get(source.address))?.toXDR(),
            sourceBefore?.toXDR(),
          );
          assertEquals(
            (await env.accounts.get(payer.address))?.toXDR(),
            payerBefore?.toXDR(),
          );
          assertEquals(
            await env.accounts.get(destination.publicKey()),
            undefined,
          );
          assertEquals(
            (await env.rpc.server.getTransaction(sent.hash)).status,
            "NOT_FOUND",
          );
          assertEquals((await env.rpc.snapshot()).ledgers[0].transactions, []);
          const after = await env.snapshots.capture();
          await env.snapshots.restore(pending);
          await env.rpc.close();
          assertEquals(await env.snapshots.capture(), after);
        } finally {
          await env.dispose();
        }
      });
    }
    it(`keeps admitted ${wrapped ? "wrapped" : "ordinary"} next-ledger-start sequence out of nomination without debit or consumption`, async () => {
      const env = await createEnv("native collection boundary", {
        rpc: { autoClose: false },
      });
      try {
        const source = await env.accounts.create({
          balanceStroops: 1_000_000_000n,
          sequence: (101n << 32n) - 1n,
        });
        const payer = await env.accounts.create({
          balanceStroops: 1_000_000_000n,
        });
        const destination = Keypair.fromRawEd25519Seed(
          new Uint8Array(32).fill(210),
        );
        const inner = new TransactionBuilder(
          await env.rpc.server.getAccount(source.address),
          { fee: "100", networkPassphrase: env.networkPassphrase },
        )
          .addOperation(
            Operation.createAccount({
              destination: destination.publicKey(),
              startingBalance: "1",
            }),
          ).setTimeout(0).build();
        inner.sign(source.keypair);
        const transaction = wrapped
          ? TransactionBuilder.buildFeeBumpTransaction(
            payer.keypair,
            "100",
            inner,
            env.networkPassphrase,
          )
          : inner;
        if (wrapped) transaction.sign(payer.keypair);
        const sourceBefore = await env.accounts.get(source.address),
          payerBefore = await env.accounts.get(payer.address);
        const sent = await env.rpc.server.sendTransaction(transaction);
        assertEquals(sent.status, "PENDING");
        const closed = await env.rpc.close();
        assertEquals(closed.included, []);
        assertEquals(closed.remaining, [sent.hash]);
        assertEquals(
          (await env.accounts.get(source.address))?.toXDR(),
          sourceBefore?.toXDR(),
        );
        assertEquals(
          (await env.accounts.get(payer.address))?.toXDR(),
          payerBefore?.toXDR(),
        );
        assertEquals(
          await env.accounts.get(destination.publicKey()),
          undefined,
        );
        const saved = await env.snapshots.capture();
        await env.snapshots.restore(saved);
        assertEquals(await env.snapshots.capture(), saved);
      } finally {
        await env.dispose();
      }
    });

    it(`preserves muxed ${wrapped ? "source and outer payer" : "source"} envelopes while using the underlying account for persistence`, async () => {
      const env = await createEnv("muxed creation identity", {
        rpc: { autoClose: false },
      });
      let child: Env | undefined;
      try {
        const source = await env.accounts.create({
          balanceStroops: 1_000_000_000n,
        });
        const payer = await env.accounts.create({
          balanceStroops: 1_000_000_000n,
        });
        const destination = Keypair.fromRawEd25519Seed(
          new Uint8Array(32).fill(211),
        );
        const inner = new TransactionBuilder(
          new MuxedAccount(
            await env.rpc.server.getAccount(source.address),
            "17",
          ),
          { fee: "100", networkPassphrase: env.networkPassphrase },
        )
          .addOperation(
            Operation.createAccount({
              destination: destination.publicKey(),
              startingBalance: "1",
            }),
          ).setTimeout(0).build();
        inner.sign(source.keypair);
        const transaction = wrapped
          ? TransactionBuilder.buildFeeBumpTransaction(
            new MuxedAccount(
              await env.rpc.server.getAccount(payer.address),
              "99",
            ).accountId(),
            "100",
            inner,
            env.networkPassphrase,
          )
          : inner;
        if (wrapped) transaction.sign(payer.keypair);
        const original = transaction.toXDR();
        const sent = await env.rpc.server.sendTransaction(transaction);
        assertEquals(sent.status, "PENDING");
        assertEquals(
          (await env.rpc.snapshot()).pending[0].source,
          source.address,
        );
        child = await env.snapshots.fork(await env.snapshots.capture());
        await env.rpc.close();
        await child.rpc.close();
        const result = await env.rpc.server.getTransaction(sent.hash);
        assert(result.status === "SUCCESS");
        assertEquals(result.envelopeXdr.toXDR("base64"), original);
        assertEquals(result.resultXdr.feeCharged, wrapped ? 200n : 100n);
        assertEquals(
          await env.snapshots.capture(),
          await child.snapshots.capture(),
        );
      } finally {
        await child?.dispose();
        await env.dispose();
      }
    });
  }
  it("imports captured account state exactly without a signer, implicit fee, close or sequence reset", async () => {
    const env = await createEnv("captured account import");
    try {
      const generated = await env.accounts.create({
        balanceStroops: 1_000_000_000n,
        sequence: 7n,
      });
      const native = await env.accounts.get(generated.address);
      assert(native?.data.type === "account");
      const before = await env.snapshots.capture();
      await assertRejects(() => env.accounts.import(native));
      assertEquals(await env.snapshots.capture(), before);
      const imported = await env.accounts.import(native, {
        onExists: "replace",
      });
      assertEquals(
        (await env.accounts.get(imported.address))?.toXDR(),
        native.toXDR(),
      );
      assertEquals(imported.address, generated.address);
      assertEquals("signer" in imported, false);
      assertThrows(() => imported.account.signer());
      assertEquals(await env.snapshots.capture(), before);
      void env.rpc;
      const bound = await env.snapshots.capture();
      const changed = native.toXdrObject();
      assert(changed.data.type === 0);
      changed.data.account.seqNum = 8n;
      await assertRejects(() =>
        env.accounts.import(xdr.LedgerEntry.fromXdrObject(changed), {
          onExists: "replace",
        })
      );
      assertEquals(await env.snapshots.capture(), bound);
      const future = native.toXdrObject();
      future.lastModifiedLedgerSeq = 101;
      await assertRejects(() =>
        env.accounts.import(xdr.LedgerEntry.fromXdrObject(future), {
          onExists: "replace",
        })
      );
      assertEquals(await env.snapshots.capture(), bound);
    } finally {
      await env.dispose();
    }
  });

  for (const reserve of [2_500_000n, 5_000_000n, 7_500_000n]) {
    it(`uses the configured Classic reserve ${reserve} at below/exact/above funding boundaries with a nondefault base fee`, async () => {
      for (const delta of [-1n, 0n, 1n]) {
        const env = await createEnv("configured Classic reserve");
        try {
          await env.testing.network.configure({
            base_reserve: reserve,
            base_fee: 137n,
          });
          const source = await env.accounts.create({
            balanceStroops: 1_000_000_000n,
          });
          const destination = Keypair.fromRawEd25519Seed(
            new Uint8Array(32).fill(208),
          );
          const funding = 2n * reserve + delta;
          const amount = String(funding / 10_000_000n) + "." +
            String(funding % 10_000_000n).padStart(7, "0");
          const transaction = new TransactionBuilder(
            await env.rpc.server.getAccount(source.address),
            {
              fee: "500",
              networkPassphrase: env.networkPassphrase,
            },
          ).addOperation(
            Operation.createAccount({
              destination: destination.publicKey(),
              startingBalance: amount,
            }),
          ).setTimeout(0).build();
          transaction.sign(source.keypair);
          const sent = await env.rpc.server.sendTransaction(transaction);
          assertEquals(sent.status, "PENDING");
          const result = await env.rpc.server.getTransaction(sent.hash);
          assertEquals(result.status, delta < 0n ? "FAILED" : "SUCCESS");
          assert(result.status !== "NOT_FOUND");
          assertEquals(result.resultXdr.feeCharged, 137n);
          assertEquals(
            (await nativeAccount(env, source.address)).balance,
            1_000_000_000n - 137n - (delta < 0n ? 0n : funding),
          );
          const created = await env.accounts.get(destination.publicKey());
          if (delta < 0n) assertEquals(created, undefined);
          else {
            assert(created?.data.type === "account");
            assertEquals(created.data.value.balance, funding);
          }
        } finally {
          await env.dispose();
        }
      }
    });
  }
  it("runs the normal callable Colibri Classic pipeline with the fixture signer", async () => {
    const env = await createEnv("Colibri account creation consumer");
    try {
      const funder = await env.accounts.create({
        balanceStroops: 1_000_000_000n,
      });
      const destination = Keypair.fromRawEd25519Seed(
        new Uint8Array(32).fill(204),
      );
      const send = createClassicTransactionPipeline({
        networkConfig: env.networkConfig,
      });
      const result = await send({
        operations: [
          Operation.createAccount({
            destination: destination.publicKey(),
            startingBalance: "1",
          }),
        ],
        config: {
          source: funder.address,
          fee: "100",
          timeout: 0,
          signers: [funder.signer],
        },
      });
      assertEquals(result.feeCharged, 100n);
      assertEquals(result.operations.length, 1);
      assertEquals(result.operations[0].type, "createAccount");
      assertEquals(result.operations[0].result.type, "createAccountSuccess");
      assertEquals(
        (await env.rpc.server.getAccount(destination.publicKey()))
          .sequenceNumber(),
        String(101n << 32n),
      );
    } finally {
      await env.dispose();
    }
  });
  it("transfers funds, charges only Classic inclusion and initializes the destination in its application ledger", async () => {
    const env = await createEnv("canonical account creation consumer");
    try {
      const funder = await env.accounts.create({
        balanceStroops: 1_000_000_000n,
      });
      const destination = Keypair.fromRawEd25519Seed(
        new Uint8Array(32).fill(203),
      );
      const account = await env.rpc.server.getAccount(funder.address);
      const startingSequence = BigInt(account.sequenceNumber());
      const transaction = new TransactionBuilder(account, {
        fee: "100",
        networkPassphrase: env.networkPassphrase,
      })
        .addOperation(
          Operation.createAccount({
            destination: destination.publicKey(),
            startingBalance: "1",
          }),
        )
        .setTimeout(0).build();
      assertEquals(transaction.toEnvelope().value.tx.ext.type, "v0");
      transaction.sign(funder.keypair);
      const sent = await env.rpc.server.sendTransaction(transaction);
      assertEquals(sent.status, "PENDING");
      const result = await env.rpc.server.getTransaction(sent.hash);
      assert(result.status === rpc.Api.GetTransactionStatus.SUCCESS);
      assertEquals(result.resultXdr.feeCharged, 100n);
      const ledger = env.ledger.info().sequence;
      assertEquals(ledger, 101);
      assertEquals(
        (await env.rpc.server.getAccount(destination.publicKey()))
          .sequenceNumber(),
        String(BigInt(ledger) << 32n),
      );
      assertEquals(
        (await env.rpc.server.getAccount(funder.address)).sequenceNumber(),
        String(startingSequence + 1n),
      );
      const created = await env.accounts.get(destination.publicKey());
      const source = await env.accounts.get(funder.address);
      assert(
        created?.data.type === "account" && source?.data.type === "account",
      );
      assertEquals(created.data.value.balance, 10_000_000n);
      assertEquals(source.data.value.balance, 989_999_900n);
      assertEquals(created.data.value.numSubEntries, 0);
      assertEquals(created.data.value.flags, 0);
      assertEquals(created.data.value.signers, []);
      assertEquals(
        created.data.value.thresholds.toXdrObject(),
        new Uint8Array([1, 0, 0, 0]),
      );
      const key = xdr.LedgerKey.account(
        new xdr.LedgerKeyAccount({
          accountId: xdr.PublicKey.publicKeyTypeEd25519(
            destination.rawPublicKey(),
          ),
        }),
      );
      assertEquals(
        (await env.rpc.server.getLedgerEntries(key)).entries.length,
        1,
      );
    } finally {
      await env.dispose();
    }
  });

  for (const valid of [true, false]) {
    it(`preserves original outer payer, inner source and Classic effects on fee-bump ${valid ? "success" : "included failure"}`, async () => {
      const env = await createEnv("fee-bump account creation");
      try {
        const funder = await env.accounts.create({
          balanceStroops: 1_000_000_000n,
        });
        const payer = await env.accounts.create({
          balanceStroops: 1_000_000_000n,
        });
        const destination = Keypair.fromRawEd25519Seed(
          new Uint8Array(32).fill(205),
        );
        const sourceBefore = await nativeAccount(env, funder.address);
        const payerBefore = await nativeAccount(env, payer.address);
        const inner = new TransactionBuilder(
          await env.rpc.server.getAccount(funder.address),
          {
            fee: "100",
            networkPassphrase: env.networkPassphrase,
          },
        ).addOperation(Operation.createAccount({
          destination: destination.publicKey(),
          startingBalance: valid ? "1" : "0.9999999",
        })).setTimeout(0).build();
        inner.sign(funder.keypair);
        const outer = TransactionBuilder.buildFeeBumpTransaction(
          payer.keypair,
          "100",
          inner,
          env.networkPassphrase,
        );
        outer.sign(payer.keypair);
        const envelopeBefore = outer.toXDR();
        const sent = await env.rpc.server.sendTransaction(outer);
        assertEquals(sent.status, "PENDING");
        const result = await env.rpc.server.getTransaction(sent.hash);
        assert(result.status === (valid ? "SUCCESS" : "FAILED"));
        assertEquals(result.feeBump, true);
        assertEquals(result.envelopeXdr.toXDR("base64"), envelopeBefore);
        assertEquals(result.resultXdr.feeCharged, 200n);
        assertEquals(
          result.resultXdr.result.type,
          valid ? "txFeeBumpInnerSuccess" : "txFeeBumpInnerFailed",
        );
        const meta = result.resultMetaXdr;
        assert(meta.type === "v4");
        assertEquals(meta.value.sorobanMeta, null);
        const sourceAfter = await nativeAccount(env, funder.address);
        const payerAfter = await nativeAccount(env, payer.address);
        assertEquals(sourceAfter.seqNum, sourceBefore.seqNum + 1n);
        assertEquals(
          sourceAfter.balance,
          sourceBefore.balance - (valid ? 10_000_000n : 0n),
        );
        assertEquals(payerAfter.seqNum, payerBefore.seqNum);
        assertEquals(payerAfter.balance, payerBefore.balance - 200n);
        const created = await env.accounts.get(destination.publicKey());
        if (valid) {
          assert(created?.data.type === "account");
          assertEquals(created.data.value.balance, 10_000_000n);
          assertEquals(created.data.value.seqNum, 101n << 32n);
        } else assertEquals(created, undefined);
      } finally {
        await env.dispose();
      }
    });
  }

  for (const missing of ["outer", "inner"] as const) {
    it(`rejects missing ${missing} fee-bump proof without charging either original actor`, async () => {
      const env = await createEnv("fee-bump creation proof");
      try {
        const source = await env.accounts.create({
          balanceStroops: 1_000_000_000n,
        });
        const payer = await env.accounts.create({
          balanceStroops: 1_000_000_000n,
        });
        const inner = new TransactionBuilder(
          await env.rpc.server.getAccount(source.address),
          {
            fee: "100",
            networkPassphrase: env.networkPassphrase,
          },
        ).addOperation(Operation.createAccount({
          destination: Keypair.fromRawEd25519Seed(new Uint8Array(32).fill(206))
            .publicKey(),
          startingBalance: "1",
        })).setTimeout(0).build();
        if (missing !== "inner") inner.sign(source.keypair);
        const outer = TransactionBuilder.buildFeeBumpTransaction(
          payer.keypair,
          "100",
          inner,
          env.networkPassphrase,
        );
        if (missing !== "outer") outer.sign(payer.keypair);
        // Capture after the lazy RPC owner attaches, so both snapshots use
        // the same complete Env/RPC persistence boundary.
        const before = await env.snapshots.capture();
        const sent = await env.rpc.server.sendTransaction(outer);
        assertEquals(sent.status, "ERROR");
        assertEquals(env.ledger.info().sequence, 100);
        assertEquals(await env.snapshots.capture(), before);
      } finally {
        await env.dispose();
      }
    });
  }

  for (const wrapped of [false, true]) {
    for (const valid of [true, false]) {
      it(`preserves pending, restored and forked ${wrapped ? "fee-bump" : "ordinary"} creation ${valid ? "success" : "failure"} with exact native receipts`, async () => {
        const env = await createEnv("creation persistence", {
          rpc: { autoClose: false },
        });
        let child: Env | undefined;
        try {
          const source = await env.accounts.create({
            balanceStroops: 1_000_000_000n,
          });
          const payer = await env.accounts.create({
            balanceStroops: 1_000_000_000n,
          });
          const destination = Keypair.fromRawEd25519Seed(
            new Uint8Array(32).fill(207),
          );
          const inner = new TransactionBuilder(
            await env.rpc.server.getAccount(source.address),
            {
              fee: "100",
              networkPassphrase: env.networkPassphrase,
            },
          ).addOperation(
            Operation.createAccount({
              destination: destination.publicKey(),
              startingBalance: valid ? "1" : "0.9999999",
            }),
          ).setTimeout(0).build();
          inner.sign(source.keypair);
          const transaction = wrapped
            ? TransactionBuilder.buildFeeBumpTransaction(
              payer.keypair,
              "100",
              inner,
              env.networkPassphrase,
            )
            : inner;
          if (wrapped) transaction.sign(payer.keypair);
          const before = await env.snapshots.capture();
          const sent = await env.rpc.server.sendTransaction(transaction);
          assertEquals(sent.status, "PENDING");
          assertEquals(env.ledger.info().sequence, 100);
          assertEquals(
            (await nativeAccount(env, source.address)).balance,
            1_000_000_000n,
          );
          assertEquals(
            (await nativeAccount(env, payer.address)).balance,
            1_000_000_000n,
          );
          assertEquals(
            await env.accounts.get(destination.publicKey()),
            undefined,
          );
          const pending = await env.snapshots.capture();
          child = await env.snapshots.fork(pending);
          const closed = await env.rpc.close();
          assertEquals(closed.included, [sent.hash]);
          await child.rpc.close();
          const committed = await env.snapshots.capture();
          assertEquals(await child.snapshots.capture(), committed);
          const result = await env.rpc.server.getTransaction(sent.hash);
          assertEquals(result.status, valid ? "SUCCESS" : "FAILED");
          assert(result.status !== "NOT_FOUND");
          assertEquals(result.resultXdr.feeCharged, wrapped ? 200n : 100n);
          const retained = await env.rpc.snapshot();
          const corrupted = structuredClone(retained);
          const row = corrupted.ledgers[0].transactions[0];
          const badResult = xdr.TransactionResult.fromXDR(
            row.resultXdr,
            "base64",
          ).toXdrObject();
          badResult.feeCharged += 1n;
          row.resultXdr = xdr.TransactionResult.fromXdrObject(badResult).toXDR(
            "base64",
          );
          await assertRejects(() => env.rpc.snapshots.restore(corrupted));
          assertEquals(await env.snapshots.capture(), committed);
          await env.snapshots.restore(pending);
          assertEquals(await env.snapshots.capture(), pending);
          await env.rpc.close();
          assertEquals(await env.snapshots.capture(), committed);
          await env.snapshots.restore(before);
          assertEquals(
            await env.accounts.get(destination.publicKey()),
            undefined,
          );
          assertEquals(
            (await env.rpc.server.getTransaction(sent.hash)).status,
            "NOT_FOUND",
          );
          assertEquals(await child.snapshots.capture(), committed);
          await env.reset();
          assertEquals(env.ledger.info().sequence, 100);
          assertEquals(await env.accounts.get(source.address), undefined);
        } finally {
          await child?.dispose();
          await env.dispose();
        }
      });
    }
  }
});
