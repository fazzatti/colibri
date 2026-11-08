import { assert, assertEquals } from "@std/assert";
import {
  Account,
  Keypair,
  Operation,
  SorobanDataBuilder,
  TransactionBuilder,
  xdr,
} from "stellar-sdk";
import { recordColibriTests } from "colibri-internal/tests/recorder/suite.ts";
import {
  createAccountEnv,
  nativeAccount,
} from "colibri-internal/tests/env/account-world.ts";
import { b64 } from "@/env/engine/codec.ts";
import settingsEvidence from "colibri-internal/env-engine/fixtures/complete-local-settings.json" with {
  type: "json",
};
import { NetworkSettings } from "@/env/network/settings/index.ts";
import { decodeConfiguration } from "@/env/network/settings/configuration.ts";

const { describe, it } = recordColibriTests(import.meta.url);
const identity = (value: number) =>
  Keypair.fromRawEd25519Seed(new Uint8Array(32).fill(value));

describe("canonical account creation operation and envelope variants", () => {
  it("C20 charges no Soroban resources after valid CPU/memory table, instruction limit and instruction-price changes", async () => {
    // Reuse the qualified settings preparation dependency solely to validate
    // this account-test input. This does not implement or select a preset.
    const anchor = await createAccountEnv("Classic cost-input profile");
    const settings = await (async () => {
      try {
        const row = settingsEvidence.profiles.find((p) =>
          p.protocol === anchor.profile.protocol
        );
        assert(row);
        const original = decodeConfiguration(
          row.records.map((r) =>
            xdr.ConfigSettingEntry.fromXDR(r.settingHex, "hex")
          ),
        );
        const compute = original.contractCompute.toXdrObject();
        return await NetworkSettings.fromValues({
          protocol: anchor.profile.protocol,
          networkPassphrase: anchor.networkPassphrase,
          baseFee: 100n,
          baseReserve: 5_000_000n,
          configuration: {
            ...original,
            contractCompute: xdr.ConfigSettingContractComputeV0.fromXdrObject({
              ...compute,
              ledgerMaxInstructions: compute.ledgerMaxInstructions + 1n,
              txMaxInstructions: compute.txMaxInstructions + 1n,
              txMemoryLimit: compute.txMemoryLimit + 1,
              feeRatePerInstructionsIncrement:
                compute.feeRatePerInstructionsIncrement + 9n,
            }),
            cpuCostParams: original.cpuCostParams.map((entry, index) =>
              xdr.ContractCostParamEntry.fromXdrObject({
                ...entry.toXdrObject(),
                constTerm: entry.constTerm + (index === 0 ? 1n : 0n),
              })
            ),
            memoryCostParams: original.memoryCostParams.map((entry, index) =>
              xdr.ContractCostParamEntry.fromXdrObject({
                ...entry.toXdrObject(),
                constTerm: entry.constTerm + (index === 0 ? 2n : 0n),
              })
            ),
          },
          provenance: {
            label:
              "manually changed Core-derived account cost-invariance fixture",
          },
        }, { profile: anchor.profile });
      } finally {
        await anchor.dispose();
      }
    })();
    const env = await createAccountEnv("Classic cost independence", {
      settings,
    });
    try {
      const configured = await env.testing.network.getConfiguration();
      assertEquals(
        configured.parameters.cpuCostParams[0].toXDR(),
        settings.configuration.cpuCostParams[0].toXDR(),
      );
      assertEquals(
        configured.parameters.memoryCostParams[0].toXDR(),
        settings.configuration.memoryCostParams[0].toXDR(),
      );
      assertEquals(
        configured.parameters.txMaxInstructions,
        settings.configuration.contractCompute.txMaxInstructions,
      );
      assertEquals(
        configured.parameters.txMemoryLimit,
        settings.configuration.contractCompute.txMemoryLimit,
      );
      const source = await env.accounts.create({
        balanceStroops: 1_000_000_000n,
      });
      const transaction = new TransactionBuilder(
        await env.rpc.server.getAccount(source.address),
        { fee: "100", networkPassphrase: env.networkPassphrase },
      )
        .addOperation(
          Operation.createAccount({
            destination: identity(230).publicKey(),
            startingBalance: "1",
          }),
        ).setTimeout(0).build();
      transaction.sign(source.keypair);
      const sent = await env.rpc.server.sendTransaction(transaction);
      assertEquals(sent.status, "PENDING");
      const result = await env.rpc.server.getTransaction(sent.hash);
      assert(result.status === "SUCCESS");
      assertEquals(result.resultXdr.feeCharged, 100n);
      assert(result.resultMetaXdr.type === "v4");
      assertEquals(result.resultMetaXdr.value.sorobanMeta, null);
      assertEquals(
        (await nativeAccount(env, source.address)).balance,
        989_999_900n,
      );
    } finally {
      await env.dispose();
    }
  });

  it("C03 preserves native V2 minimum-sequence jumps through receipts and snapshots", async () => {
    const env = await createAccountEnv("V2 sequence jump");
    try {
      const source = await env.accounts.create({
        balanceStroops: 1_000_000_000n,
      });
      const before = await nativeAccount(env, source.address);
      const transaction = new TransactionBuilder(
        new Account(source.address, String(before.seqNum + 5n)),
        { fee: "100", networkPassphrase: env.networkPassphrase },
      )
        .addOperation(
          Operation.createAccount({
            destination: identity(231).publicKey(),
            startingBalance: "1",
          }),
        )
        .setMinAccountSequence(String(before.seqNum)).setLedgerbounds(101, 102)
        .setTimeout(0).build();
      transaction.sign(source.keypair);
      const sent = await env.rpc.server.sendTransaction(transaction);
      assertEquals(sent.status, "PENDING");
      assertEquals(
        (await env.rpc.server.getTransaction(sent.hash)).status,
        "SUCCESS",
      );
      assertEquals(
        (await nativeAccount(env, source.address)).seqNum,
        before.seqNum + 6n,
      );
      const saved = await env.snapshots.capture();
      await env.snapshots.restore(saved);
      assertEquals(await env.snapshots.capture(), saved);
    } finally {
      await env.dispose();
    }
  });

  it("C03 enforces V2 sequence age/gap on the logical ledger clock independently of bypassed envelope timeouts", async () => {
    const env = await createAccountEnv("V2 logical sequence age");
    try {
      const source = await env.accounts.create({
        balanceStroops: 1_000_000_000n,
      });
      const first = new TransactionBuilder(
        await env.rpc.server.getAccount(source.address),
        { fee: "100", networkPassphrase: env.networkPassphrase },
      )
        .addOperation(
          Operation.createAccount({
            destination: identity(232).publicKey(),
            startingBalance: "1",
          }),
        ).setTimeout(0).build();
      first.sign(source.keypair);
      assertEquals(
        (await env.rpc.server.sendTransaction(first)).status,
        "PENDING",
      );
      const next = new TransactionBuilder(
        await env.rpc.server.getAccount(source.address),
        { fee: "100", networkPassphrase: env.networkPassphrase },
      )
        .addOperation(
          Operation.createAccount({
            destination: identity(233).publicKey(),
            startingBalance: "1",
          }),
        )
        .setMinAccountSequenceAge(5n).setMinAccountSequenceLedgerGap(2)
        .setTimeout(0).build();
      next.sign(source.keypair);
      const saved = await env.snapshots.capture();
      const early = await env.rpc.server.sendTransaction(next);
      assertEquals(early.status, "ERROR");
      assertEquals(early.errorResult?.result.type, "txBadMinSeqAgeOrGap");
      assertEquals(await env.snapshots.capture(), saved);
      await env.rpc.close();
      assertEquals(env.ledger.info().sequence, 102);
      const mature = await env.rpc.server.sendTransaction(next);
      assertEquals(mature.status, "PENDING");
      assertEquals(
        (await env.rpc.server.getTransaction(mature.hash)).status,
        "SUCCESS",
      );
      assertEquals(env.ledger.info().sequence, 103);
    } finally {
      await env.dispose();
    }
  });
  for (const mode of ["success", "early", "later", "duplicate"] as const) {
    it(`C17/C18 F04 commits or rolls back both creation operations on ${mode}`, async () => {
      const env = await createAccountEnv("multi-creation atomicity");
      try {
        const source = await env.accounts.create({
          balanceStroops: 1_000_000_000n,
        });
        const first = identity(214),
          second = mode === "duplicate" ? first : identity(215);
        const before = await nativeAccount(env, source.address);
        const transaction = new TransactionBuilder(
          await env.rpc.server.getAccount(source.address),
          { fee: "100", networkPassphrase: env.networkPassphrase },
        )
          .addOperation(
            Operation.createAccount({
              destination: first.publicKey(),
              startingBalance: mode === "early" ? "10000" : "1",
            }),
          )
          .addOperation(
            Operation.createAccount({
              destination: second.publicKey(),
              startingBalance: mode === "later" ? "0.9999999" : "1",
            }),
          )
          .setTimeout(0).build();
        transaction.sign(source.keypair);
        const sent = await env.rpc.server.sendTransaction(transaction);
        assertEquals(sent.status, "PENDING");
        const receipt = await env.rpc.server.getTransaction(sent.hash);
        assertEquals(receipt.status, mode === "success" ? "SUCCESS" : "FAILED");
        assert(receipt.status !== "NOT_FOUND");
        assertEquals(receipt.resultXdr.feeCharged, 200n);
        const after = await nativeAccount(env, source.address);
        assertEquals(after.seqNum, before.seqNum + 1n);
        assertEquals(
          after.balance,
          before.balance - 200n - (mode === "success" ? 20_000_000n : 0n),
        );
        const result = receipt.resultXdr.result;
        assert(result.type === "txSuccess" || result.type === "txFailed");
        assertEquals(result.value.length, 2);
        const failed = result.value[mode === "early" ? 0 : 1];
        assert(
          failed.type === "opInner" && failed.value.type === "createAccount",
        );
        assertEquals(
          failed.value.value.type,
          mode === "success"
            ? "createAccountSuccess"
            : mode === "early"
            ? "createAccountUnderfunded"
            : mode === "later"
            ? "createAccountLowReserve"
            : "createAccountAlreadyExist",
        );
        for (const destination of [first, second]) {
          if (mode === "success") {
            const account = await nativeAccount(env, destination.publicKey());
            assertEquals(account.balance, 10_000_000n);
            assertEquals(account.seqNum, 101n << 32n);
          } else {assertEquals(
              await env.accounts.get(destination.publicKey()),
              undefined,
            );}
        }
        assert(receipt.resultMetaXdr.type === "v4");
        assertEquals(receipt.resultMetaXdr.value.sorobanMeta, null);
        const saved = await env.snapshots.capture();
        await env.snapshots.restore(saved);
        assertEquals(await env.snapshots.capture(), saved);
      } finally {
        await env.dispose();
      }
    });
  }

  it("C03 uses the newly created account's ledger-derived sequence for a subsequent signed transaction and rejects a distinct stale envelope", async () => {
    const env = await createAccountEnv("created account subsequent use");
    try {
      const funder = await env.accounts.create({
        balanceStroops: 1_000_000_000n,
      });
      const child = identity(216), grandchild = identity(217);
      const first = new TransactionBuilder(
        await env.rpc.server.getAccount(funder.address),
        { fee: "100", networkPassphrase: env.networkPassphrase },
      )
        .addOperation(
          Operation.createAccount({
            destination: child.publicKey(),
            startingBalance: "3",
          }),
        ).setTimeout(0).build();
      first.sign(funder.keypair);
      assertEquals(
        (await env.rpc.server.sendTransaction(first)).status,
        "PENDING",
      );
      const originalSequence = 101n << 32n;
      assertEquals(
        (await env.rpc.server.getAccount(child.publicKey())).sequenceNumber(),
        String(originalSequence),
      );
      const second = new TransactionBuilder(
        await env.rpc.server.getAccount(child.publicKey()),
        { fee: "100", networkPassphrase: env.networkPassphrase },
      )
        .addOperation(
          Operation.createAccount({
            destination: grandchild.publicKey(),
            startingBalance: "1",
          }),
        ).setTimeout(0).build();
      second.sign(child);
      assertEquals(
        (await env.rpc.server.sendTransaction(second)).status,
        "PENDING",
      );
      assertEquals(
        (await nativeAccount(env, child.publicKey())).seqNum,
        originalSequence + 1n,
      );
      assertEquals(
        (await nativeAccount(env, child.publicKey())).balance,
        19_999_900n,
      );
      assertEquals(
        (await nativeAccount(env, grandchild.publicKey())).seqNum,
        102n << 32n,
      );
      const saved = await env.snapshots.capture();
      const stale = new TransactionBuilder(
        new Account(child.publicKey(), String(originalSequence)),
        { fee: "100", networkPassphrase: env.networkPassphrase },
      )
        .addOperation(
          Operation.createAccount({
            destination: identity(218).publicKey(),
            startingBalance: "1",
          }),
        ).setTimeout(0).build();
      stale.sign(child);
      const rejected = await env.rpc.server.sendTransaction(stale);
      assertEquals(rejected.status, "ERROR");
      assertEquals(rejected.errorResult?.result.type, "txBadSeq");
      assertEquals(await env.snapshots.capture(), saved);
      await env.snapshots.restore(saved);
      assertEquals(await env.snapshots.capture(), saved);
    } finally {
      await env.dispose();
    }
  });

  for (const ledger of [1, 101, 2_147_483_647]) {
    it(`C02/C13 preserves exact creation and next-source sequences at application ledger ${ledger}`, async () => {
      const env = await createAccountEnv("creation ledger boundary");
      try {
        await env.testing.ledger.set({ sequence: ledger - 1 });
        const source = await env.accounts.create({
          balanceStroops: 1_000_000_000n,
        });
        const destination = identity(219);
        const before = await nativeAccount(env, source.address);
        const transaction = new TransactionBuilder(
          await env.rpc.server.getAccount(source.address),
          { fee: "100", networkPassphrase: env.networkPassphrase },
        )
          .addOperation(
            Operation.createAccount({
              destination: destination.publicKey(),
              startingBalance: "1",
            }),
          ).setTimeout(0).build();
        transaction.sign(source.keypair);
        const sent = await env.rpc.server.sendTransaction(transaction);
        assertEquals(sent.status, "PENDING");
        assertEquals(
          (await env.rpc.server.getTransaction(sent.hash)).status,
          "SUCCESS",
        );
        assertEquals(env.ledger.info().sequence, ledger);
        assertEquals(
          (await nativeAccount(env, destination.publicKey())).seqNum,
          BigInt(ledger) << 32n,
        );
        assertEquals(
          (await nativeAccount(env, source.address)).seqNum,
          before.seqNum + 1n,
        );
        const saved = await env.snapshots.capture();
        await env.snapshots.restore(saved);
        assertEquals(await env.snapshots.capture(), saved);
      } finally {
        await env.dispose();
      }
    });
  }

  for (const proof of ["both", "missing-operation", "unused-extra"] as const) {
    it(`C19 keeps distinct transaction and operation funding/signing roles with ${proof} proofs`, async () => {
      const env = await createAccountEnv("operation source roles");
      try {
        const source = await env.accounts.create({
          balanceStroops: 1_000_000_000n,
        });
        const funding = await env.accounts.create({
          balanceStroops: 1_000_000_000n,
        });
        const destination = identity(220);
        const beforeSource = await nativeAccount(env, source.address),
          beforeFunding = await nativeAccount(env, funding.address);
        const transaction = new TransactionBuilder(
          await env.rpc.server.getAccount(source.address),
          { fee: "100", networkPassphrase: env.networkPassphrase },
        )
          .addOperation(
            Operation.createAccount({
              destination: destination.publicKey(),
              startingBalance: "1",
              ...proof === "unused-extra" ? {} : { source: funding.address },
            }),
          )
          .setTimeout(0).build();
        transaction.sign(source.keypair);
        if (proof !== "missing-operation") transaction.sign(funding.keypair);
        const saved = await env.snapshots.capture();
        const sent = await env.rpc.server.sendTransaction(transaction);
        if (proof === "both") {
          assertEquals(sent.status, "PENDING");
          assertEquals(
            (await env.rpc.server.getTransaction(sent.hash)).status,
            "SUCCESS",
          );
          assertEquals(
            (await nativeAccount(env, source.address)).balance,
            beforeSource.balance - 100n,
          );
          assertEquals(
            (await nativeAccount(env, source.address)).seqNum,
            beforeSource.seqNum + 1n,
          );
          assertEquals(
            (await nativeAccount(env, funding.address)).balance,
            beforeFunding.balance - 10_000_000n,
          );
          assertEquals(
            (await nativeAccount(env, funding.address)).seqNum,
            beforeFunding.seqNum,
          );
        } else {
          assertEquals(sent.status, "ERROR");
          assertEquals(
            sent.errorResult?.result.type,
            proof === "unused-extra" ? "txBadAuthExtra" : "txFailed",
          );
          assertEquals(await env.snapshots.capture(), saved);
        }
      } finally {
        await env.dispose();
      }
    });
  }

  for (
    const malformed of [
      "self",
      "negative",
      "empty",
      "soroban-extension",
    ] as const
  ) {
    it(`C07/C08/C21 F01 rejects ${malformed} at native admission without fee or source mutation`, async () => {
      const env = await createAccountEnv("invalid Classic creation");
      try {
        const source = await env.accounts.create({
          balanceStroops: 1_000_000_000n,
        });
        const builder = new TransactionBuilder(
          await env.rpc.server.getAccount(source.address),
          { fee: "100", networkPassphrase: env.networkPassphrase },
        )
          .addOperation(
            Operation.createAccount({
              destination: malformed === "self"
                ? source.address
                : identity(221).publicKey(),
              startingBalance: "1",
            }),
          ).setTimeout(0);
        if (malformed === "soroban-extension") {
          builder.setSorobanData(new SorobanDataBuilder().build());
        }
        const wire = builder.build().toEnvelope().toXdrObject();
        assert(wire.type === 2);
        if (malformed === "empty") wire.v1.tx.operations = [];
        if (malformed === "negative") {
          const operation = wire.v1.tx.operations[0].body;
          assert(operation.type === 0);
          operation.createAccountOp.startingBalance = -1n;
        }
        const transaction = TransactionBuilder.fromXDR(
          xdr.TransactionEnvelope.fromXdrObject(wire),
          env.networkPassphrase,
        );
        transaction.sign(source.keypair);
        const before = await env.snapshots.capture();
        const sent = await env.rpc.server.sendTransaction(transaction);
        assertEquals(sent.status, "ERROR");
        assertEquals(
          sent.errorResult?.result.type,
          malformed === "empty"
            ? "txMissingOperation"
            : malformed === "soroban-extension"
            ? "txMalformed"
            : "txFailed",
        );
        assertEquals(await env.snapshots.capture(), before);
      } finally {
        await env.dispose();
      }
    });
  }

  it("rejects malformed, oversized-operation and noncanonical Classic wire encodings as RPC parameter failures with no effects", async () => {
    const env = await createAccountEnv("Classic framing failures");
    try {
      const source = await env.accounts.create({
        balanceStroops: 1_000_000_000n,
      });
      const good = new TransactionBuilder(
        await env.rpc.server.getAccount(source.address),
        { fee: "100", networkPassphrase: env.networkPassphrase },
      )
        .addOperation(
          Operation.createAccount({
            destination: identity(222).publicKey(),
            startingBalance: "1",
          }),
        ).setTimeout(0).build();
      good.sign(source.keypair);
      const envelope = good.toEnvelope();
      assert(envelope.type === "envelopeTypeTx");
      const operation = envelope.value.tx.operations[0].toXDR();
      const body = envelope.value.tx.toXDR();
      const prefix = body.slice(0, body.length - operation.length - 8);
      const count = new Uint8Array(4);
      new DataView(count.buffer).setUint32(0, 101);
      const oversized = new Uint8Array(
        4 + prefix.length + 4 + operation.length * 101 + 8,
      );
      new DataView(oversized.buffer).setUint32(0, 2);
      oversized.set(prefix, 4);
      oversized.set(count, 4 + prefix.length);
      for (let i = 0; i < 101; i++) {
        oversized.set(operation, 8 + prefix.length + operation.length * i);
      }
      const before = await env.snapshots.capture();
      for (
        const encoded of [
          b64(new Uint8Array([255, 255, 255, 255])),
          b64(oversized),
          good.toXDR() + "=",
        ]
      ) {
        const response = await env.rpc.dispatch({
          jsonrpc: "2.0",
          id: 1,
          method: "sendTransaction",
          params: { transaction: encoded },
        });
        assert(response?.error);
        assertEquals(response.error.code, -32602);
        assertEquals(await env.snapshots.capture(), before);
      }
    } finally {
      await env.dispose();
    }
  });
});
