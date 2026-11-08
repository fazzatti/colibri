import { assert, assertEquals, assertRejects, assertThrows } from "@std/assert";
import { Keypair, Operation, TransactionBuilder } from "stellar-sdk";
import type { EnvOptions } from "@colibri/test-tooling/env";
import { recordColibriTests } from "colibri-internal/tests/recorder/suite.ts";
import {
  createAccountEnv as createEnv,
  nativeAccount,
} from "colibri-internal/tests/env/account-world.ts";

const { describe, it } = recordColibriTests(import.meta.url);
const destination = Keypair.fromRawEd25519Seed(new Uint8Array(32).fill(229));

for (const contractPolicy of ["enforce", "bypass"] as const) {
  describe(`explicit account-creation envelope policy with ${contractPolicy} contract auth`, () => {
    it("bypasses alternate operation and V2 extra-signer proofs while preserving malformed V2 rejection", async () => {
      for (const duplicate of [false, true]) {
        const env = await createEnv("policy operation and extra signer", {
          auth: { envelope: "bypass", contract: contractPolicy },
        });
        try {
          const source = await env.accounts.create({
            balanceStroops: 100_000_000n,
          });
          const funding = await env.accounts.create({
            balanceStroops: 100_000_000n,
          });
          const extra = destination.publicKey();
          const transaction = new TransactionBuilder(
            await env.rpc.server.getAccount(source.address),
            {
              fee: "1000",
              networkPassphrase: env.networkPassphrase,
            },
          ).addOperation(
            Operation.createAccount({
              source: funding.address,
              destination: extra,
              startingBalance: "1",
            }),
          )
            .setExtraSigners(duplicate ? [extra, extra] : [extra]).setTimeout(0)
            .build();
          const before = await env.snapshots.capture();
          const sent = await env.rpc.server.sendTransaction(transaction);
          if (duplicate) {
            assertEquals(sent.status, "ERROR");
            assertEquals(sent.errorResult?.result.type, "txMalformed");
            assertEquals(await env.snapshots.capture(), before);
          } else {
            assertEquals(sent.status, "PENDING");
            assertEquals(
              (await env.rpc.server.getTransaction(sent.hash)).status,
              "SUCCESS",
            );
            assertEquals(
              (await nativeAccount(env, source.address)).balance,
              99_999_900n,
            );
            assertEquals(
              (await nativeAccount(env, funding.address)).balance,
              90_000_000n,
            );
          }
        } finally {
          await env.dispose();
        }
      }
    });
    for (const bypass of [false, true]) {
      for (const wrapped of [false, true]) {
        it(`${bypass ? "bypasses" : "enforces"} original ${wrapped ? "outer/inner" : "ordinary"} proofs without changing fee or persistence rules`, async () => {
          const env = await createEnv("creation policy", {
            auth: {
              envelope: bypass ? "bypass" : "enforce",
              contract: contractPolicy,
            },
            rpc: { autoClose: false },
          });
          try {
            const source = await env.accounts.create({
              balanceStroops: 100_000_000n,
            });
            const payer = await env.accounts.create({
              balanceStroops: 100_000_000n,
            });
            const inner = new TransactionBuilder(
              await env.rpc.server.getAccount(source.address),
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
              .setTimeout(0).build();
            const transaction = wrapped
              ? TransactionBuilder.buildFeeBumpTransaction(
                payer.keypair,
                "1000",
                inner,
                env.networkPassphrase,
              )
              : inner;
            assertEquals(inner.signatures.length, 0);
            assertEquals(transaction.signatures.length, 0);
            const before = await env.snapshots.capture();
            const sent = await env.rpc.server.sendTransaction(transaction);
            assertEquals(env.auth, {
              envelope: bypass ? "bypass" : "enforce",
              contract: contractPolicy,
            });
            assertThrows(() => Object.assign(env.auth, { envelope: "bypass" }));
            if (!bypass) {
              assertEquals(sent.status, "ERROR");
              assertEquals(await env.snapshots.capture(), before);
              return;
            }
            assertEquals(sent.status, "PENDING");
            assertEquals(
              (await nativeAccount(env, source.address)).balance,
              100_000_000n,
            );
            const pending = await env.snapshots.capture();
            const fork = await env.snapshots.fork(pending);
            try {
              assertEquals(fork.auth, env.auth);
              assertEquals(await fork.snapshots.capture(), pending);
              const closed = await fork.rpc.close();
              assertEquals(closed.included, [sent.hash]);
              const result = await fork.rpc.server.getTransaction(sent.hash);
              assert(result.status === "SUCCESS");
              assertEquals(
                result.envelopeXdr.toXDR("base64"),
                transaction.toXDR(),
              );
              assertEquals(result.resultXdr.feeCharged, wrapped ? 200n : 100n);
              assertEquals(
                (await nativeAccount(fork, source.address)).balance,
                wrapped ? 90_000_000n : 89_999_900n,
              );
              assertEquals(
                (await nativeAccount(fork, payer.address)).balance,
                wrapped ? 99_999_800n : 100_000_000n,
              );
              const evidence = await fork.rpc.snapshot();
              assertEquals(
                evidence.ledgers[0].transactions[0].envelopeAuth,
                "bypass",
              );
              const forged = structuredClone(evidence);
              forged.ledgers[0].transactions[0].envelopeAuth = "enforce";
              const committed = await fork.snapshots.capture();
              await assertRejects(() => fork.rpc.restore(forged));
              assertEquals(await fork.snapshots.capture(), committed);
              await fork.snapshots.restore(committed);
              assertEquals(await fork.snapshots.capture(), committed);
              await fork.reset();
              assertEquals(fork.auth.envelope, "bypass");
              assertEquals(
                await fork.accounts.get(destination.publicKey()),
                undefined,
              );
            } finally {
              await fork.dispose();
            }
            assertEquals(await env.snapshots.capture(), pending);
            const strict = await createEnv("creation policy", {
              rpc: { autoClose: false },
            });
            try {
              const strictBefore = await strict.snapshots.capture();
              await assertRejects(() => strict.snapshots.import(pending.bytes));
              await assertRejects(() => strict.snapshots.restore(pending));
              assertEquals(await strict.snapshots.capture(), strictBefore);
            } finally {
              await strict.dispose();
            }
          } finally {
            await env.dispose();
          }
        });
      }
    }

    for (
      const failure of [
        "low-fee",
        "unaffordable-bid",
        "bad-sequence",
        "self-destination",
        "low-starting-balance",
      ] as const
    ) {
      it(`retains ${failure} rules with envelope bypass`, async () => {
        const env = await createEnv("policy independent rules", {
          auth: { envelope: "bypass", contract: contractPolicy },
        });
        try {
          const source = await env.accounts.create({
            balanceStroops: 100_000_000n,
          });
          const account = await env.rpc.server.getAccount(source.address);
          if (failure === "bad-sequence") account.incrementSequenceNumber();
          const transaction = new TransactionBuilder(account, {
            fee: failure === "low-fee"
              ? "99"
              : failure === "unaffordable-bid"
              ? "100000000"
              : "1000",
            networkPassphrase: env.networkPassphrase,
          }).addOperation(Operation.createAccount({
            destination: failure === "self-destination"
              ? source.address
              : destination.publicKey(),
            startingBalance: failure === "low-starting-balance"
              ? "0.9999999"
              : "1",
          })).setTimeout(0).build();
          const before = await env.snapshots.capture();
          const sent = await env.rpc.server.sendTransaction(transaction);
          if (failure === "low-starting-balance") {
            assertEquals(sent.status, "PENDING");
            const result = await env.rpc.server.getTransaction(sent.hash);
            assert(result.status === "FAILED");
            assertEquals(result.resultXdr.feeCharged, 100n);
            assertEquals(
              (await nativeAccount(env, source.address)).balance,
              99_999_900n,
            );
            assertEquals(
              (await nativeAccount(env, source.address)).seqNum,
              (100n << 32n) + 1n,
            );
            assertEquals(
              await env.accounts.get(destination.publicKey()),
              undefined,
            );
          } else {
            assertEquals(sent.status, "ERROR");
            assertEquals(
              sent.errorResult?.result.type,
              {
                "low-fee": "txInsufficientFee",
                "unaffordable-bid": "txInsufficientBalance",
                "bad-sequence": "txBadSeq",
                "self-destination": "txFailed",
              }[failure],
            );
            assertEquals(await env.snapshots.capture(), before);
          }
        } finally {
          await env.dispose();
        }
      });
    }

    it("rejects unknown/malformed creation policies and cannot mutate policy through network controls", async () => {
      for (
        const auth of [
          null,
          [],
          "bypass",
          { envelope: true },
          { envelope: "skip" },
          { other: "bypass" },
          { contract: "skip" },
        ]
      ) {
        await assertRejects(() =>
          createEnv("invalid policy", { auth } as EnvOptions)
        );
      }
      const env = await createEnv("immutable policy", {
        auth: { contract: contractPolicy },
      });
      try {
        assertEquals(env.auth, {
          envelope: "enforce",
          contract: contractPolicy,
        });
        const before = await env.snapshots.capture();
        await assertRejects(() =>
          env.testing.network.configure({ envelope_auth: "bypass" } as never)
        );
        await assertRejects(() =>
          env.testing.network.configure({ contract_auth: "bypass" } as never)
        );
        assertEquals(await env.snapshots.capture(), before);
      } finally {
        await env.dispose();
      }
    });

    it("requires the distinct operation source and V2 extra proof even with contract bypass", async () => {
      const env = await createEnv("operation and extra policy isolation", {
        auth: { contract: contractPolicy },
        rpc: { autoClose: false },
      });
      try {
        const source = await env.accounts.create({
          balanceStroops: 100_000_000n,
        });
        const funding = await env.accounts.create({
          balanceStroops: 100_000_000n,
        });
        const transaction = new TransactionBuilder(
          await env.rpc.server.getAccount(source.address),
          { fee: "1000", networkPassphrase: env.networkPassphrase },
        ).addOperation(Operation.createAccount({
          source: funding.address,
          destination: destination.publicKey(),
          startingBalance: "1",
        })).setExtraSigners([destination.publicKey()]).setTimeout(0).build();
        const sourceBefore = await nativeAccount(env, source.address);
        const fundingBefore = await nativeAccount(env, funding.address);
        const before = await env.snapshots.capture();
        transaction.sign(source.keypair);
        const missingExtra = await env.rpc.server.sendTransaction(transaction);
        assertEquals(missingExtra.status, "ERROR");
        assertEquals(missingExtra.errorResult?.result.type, "txBadAuth");
        assertEquals(await env.snapshots.capture(), before);
        transaction.sign(destination);
        const missingOperation = await env.rpc.server.sendTransaction(
          transaction,
        );
        assertEquals(missingOperation.status, "ERROR");
        assert(missingOperation.errorResult?.result.type === "txFailed");
        assertEquals(
          missingOperation.errorResult.result.value[0].type,
          "opBadAuth",
        );
        assertEquals(await env.snapshots.capture(), before);
        transaction.sign(funding.keypair);
        const original = transaction.toXDR();
        const admitted = await env.rpc.server.sendTransaction(transaction);
        assertEquals(admitted.status, "PENDING");
        assertEquals(
          (await nativeAccount(env, source.address)).toXDR(),
          sourceBefore.toXDR(),
        );
        assertEquals(
          (await nativeAccount(env, funding.address)).toXDR(),
          fundingBefore.toXDR(),
        );
        assertEquals((await env.rpc.close()).included, [admitted.hash]);
        const result = await env.rpc.server.getTransaction(admitted.hash);
        assert(result.status === "SUCCESS");
        assertEquals(result.envelopeXdr.toXDR("base64"), original);
        assertEquals(result.resultXdr.feeCharged, 100n);
        assertEquals(
          (await nativeAccount(env, source.address)).seqNum,
          sourceBefore.seqNum + 1n,
        );
        assertEquals(
          (await nativeAccount(env, source.address)).balance,
          sourceBefore.balance - 100n,
        );
        assertEquals(
          (await nativeAccount(env, funding.address)).seqNum,
          fundingBefore.seqNum,
        );
        assertEquals(
          (await nativeAccount(env, funding.address)).balance,
          fundingBefore.balance - 10_000_000n,
        );
      } finally {
        await env.dispose();
      }
    });
  });
}
