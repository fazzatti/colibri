import {
  assert,
  assertEquals,
  assertInstanceOf,
  assertRejects,
  assertThrows,
} from "@std/assert";
import {
  Account,
  Asset,
  FeeBumpTransaction,
  Keypair,
  Operation,
  Transaction,
  TransactionBuilder,
  xdr,
} from "stellar-sdk";
import { recordColibriTests } from "colibri-internal/tests/recorder/suite.ts";
import {
  createAccountTransactions,
  creationTransaction,
} from "@/env/accounts/transactions.ts";
import type { Packet } from "@/env/engine/packet.ts";
import * as ERROR from "@/env/error.ts";
import type { OperationWorld } from "@/env/world/request.ts";

const { describe, it } = recordColibriTests(import.meta.url);
const network = "Creation adapter wire validation only; no protocol oracle";
const source = Keypair.fromRawEd25519Seed(new Uint8Array(32).fill(71));
const destination = Keypair.fromRawEd25519Seed(new Uint8Array(32).fill(72));
const create = () =>
  Operation.createAccount({
    destination: destination.publicKey(),
    startingBalance: "1",
  });
const transaction = (operations = [create()]) => {
  const builder = new TransactionBuilder(new Account(source.publicKey(), "0"), {
    fee: "100",
    networkPassphrase: network,
  }).setTimeout(0);
  for (const operation of operations) builder.addOperation(operation);
  return builder.build();
};
const result = (accepted = true, charge = 0n) =>
  new xdr.TransactionResult({
    feeCharged: charge,
    result: accepted
      ? xdr.TransactionResultResult.txSuccess([])
      : xdr.TransactionResultResult.txBadAuth(),
    ext: xdr.TransactionResultExt.v0(),
  });
const metadata = () =>
  xdr.TransactionMeta.v4(
    new xdr.TransactionMetaV4({
      ext: xdr.ExtensionPoint.v0(),
      txChangesBefore: [],
      txChangesAfter: [],
      operations: [],
      sorobanMeta: null,
      events: [],
      diagnosticEvents: [],
    }),
  );
const emptyChanges = () => xdr.encodeArray(xdr.LedgerEntryChange, []);
const admission = (accepted = true, context = "admission"): Packet => ({
  meta: {
    kind: "classic-account-creation",
    context,
    accepted,
    collectable: accepted,
    charged: "0",
    envelopeAuth: "enforce",
    transactionResult: 0,
    admissionWitness: accepted && context === "admission" ? 1 : null,
    diagnostics: [],
  },
  blobs: [result(accepted).toXDR(), new Uint8Array([17])],
});
const application = (applied = true, success = applied): Packet => ({
  meta: {
    kind: "classic-account-creation",
    phase: applied ? "applied" : "rejected",
    success,
    envelopeAuth: "enforce",
    transactionResult: 0,
    transactionMeta: applied ? 1 : null,
    replayWitness: applied ? 3 : null,
    feeChanges: 2,
    charged: applied ? "100" : "0",
    diagnostics: [],
  },
  blobs: [
    result(success, applied ? 100n : 0n).toXDR(),
    metadata().toXDR(),
    emptyChanges(),
    new Uint8Array([19]),
  ],
});

/** Controlled native-frame double: tests decoding, never transaction/Core parity. */
function adapter(packet: Packet, capabilities: Record<string, unknown> = {
  classicTransactions: "account-creation-v1",
  classicPending: "native-admission-v1",
}) {
  const requests: {
    meta: Record<string, unknown>;
    blobs: readonly Uint8Array[];
  }[] = [];
  const guards = { atomic: 0, committed: 0 };
  const world: OperationWorld = {
    atomic(action) {
      guards.atomic++;
      return action();
    },
    committed(action) {
      guards.committed++;
      return action();
    },
    request(meta, blobs = []) {
      requests.push({ meta, blobs });
      return meta.op === "metadata"
        ? { meta: capabilities, blobs: [] }
        : packet;
    },
    context() {
      throw new Error("Unexpected response-context access");
    },
    keyBlobs() {
      throw new Error("Unexpected ledger-key access");
    },
    state() {
      throw new Error("Unexpected raw-state access");
    },
    networkPassphrase: () => network,
    recordTransaction() {
      throw new Error("Unexpected transaction recording");
    },
  };
  return { api: createAccountTransactions(world), requests, guards };
}

describe("Classic creation native response boundary (not a Core execution double)", () => {
  it("recognizes original SetOptions containers but requires their separate native capability", async () => {
    const options = transaction([Operation.setOptions({ highThreshold: 2 })]);
    const wrapped = TransactionBuilder.buildFeeBumpTransaction(
      source,
      "100",
      options,
      network,
    );
    for (const tx of [options, wrapped]) {
      assertEquals(
        creationTransaction(tx.toXDR(), network)?.toXDR(),
        tx.toXDR(),
      );
      for (const capability of [undefined, "unrecognized"]) {
        const boundary = adapter(admission(), {
          classicTransactions: "account-creation-v1",
          classicPending: "native-admission-v1",
          classicSetOptions: capability,
        });
        const error = await assertRejects(
          () => boundary.api.validate(tx.toEnvelope()),
          ERROR.BridgeFailure,
        );
        assertInstanceOf(error.cause, ERROR.Unsupported);
        assertEquals(boundary.requests.map((row) => row.meta.op), ["metadata"]);
      }
      const boundary = adapter(admission(), {
        classicTransactions: "account-creation-v1",
        classicPending: "native-admission-v1",
        classicSetOptions: "native-set-options-v1",
      });
      assertEquals(
        (await boundary.api.validate(tx.toEnvelope())).accepted,
        true,
      );
      assertEquals(boundary.requests[1].blobs, [tx.toEnvelope().toXDR()]);
    }
  });

  it("keeps SetOptions and creation composition separate from excluded operations", () => {
    const options = Operation.setOptions({ homeDomain: "fixture.example" });
    const mixed = transaction([create(), options]);
    assertEquals(
      creationTransaction(mixed.toXDR(), network)?.toXDR(),
      mixed.toXDR(),
    );
    assertThrows(
      () =>
        creationTransaction(
          transaction([
            options,
            Operation.payment({
              destination: destination.publicKey(),
              asset: Asset.native(),
              amount: "1",
            }),
          ]).toXDR(),
          network,
        ),
      ERROR.Unsupported,
    );
  });

  it("classifies original V1/V0/fee-bump bytes and rejects mixed or noncanonical creation", () => {
    const tx = transaction();
    assertInstanceOf(creationTransaction(tx.toXDR(), network), Transaction);
    assertEquals(creationTransaction(tx.toXDR(), network)?.toXDR(), tx.toXDR());
    const original = tx.toEnvelope();
    assert(original.type === "envelopeTypeTx");
    const v0 = original.value.tx;
    const legacy = xdr.TransactionEnvelope.envelopeTypeTxV0(
      new xdr.TransactionV0Envelope({
        tx: new xdr.TransactionV0({
          sourceAccountEd25519: source.rawPublicKey(),
          fee: v0.fee,
          seqNum: v0.seqNum,
          timeBounds: null,
          memo: v0.memo,
          operations: v0.operations,
          ext: xdr.TransactionV0Ext.v0(),
        }),
        signatures: [],
      }),
    ).toXDR("base64");
    assertEquals(creationTransaction(legacy, network)?.toXDR(), legacy);
    const wrapped = TransactionBuilder.buildFeeBumpTransaction(
      source,
      "100",
      tx,
      network,
    );
    assertInstanceOf(
      creationTransaction(wrapped.toXDR(), network),
      FeeBumpTransaction,
    );
    assertEquals(
      creationTransaction(wrapped.toXDR(), network)?.toXDR(),
      wrapped.toXDR(),
    );
    for (const input of [null, {}, 5, "broken XDR", "", "AAAAYw=="]) {
      assertEquals(creationTransaction(input, network), undefined);
    }
    const payment = Operation.payment({
      destination: destination.publicKey(),
      asset: Asset.native(),
      amount: "1",
    });
    assertEquals(
      creationTransaction(transaction([payment]).toXDR(), network),
      undefined,
    );
    assertThrows(
      () =>
        creationTransaction(transaction([create(), payment]).toXDR(), network),
      ERROR.Unsupported,
    );
    assertThrows(
      () => creationTransaction(tx.toXDR() + "\n", network),
      ERROR.InvalidArgument,
    );
    assertInstanceOf(
      creationTransaction(transaction([]).toXDR(), network),
      Transaction,
    );
  });

  it("keeps admission/collection pure, forwards original wire and requires exact context evidence", async () => {
    const envelope = transaction().toEnvelope();
    for (const context of ["admission", "collection"] as const) {
      const test = adapter(admission(true, context));
      const receipt = await test.api.validate(envelope, context);
      assertEquals(receipt.accepted, true);
      assertEquals(
        receipt.admissionWitness,
        context === "admission" ? new Uint8Array([17]) : undefined,
      );
      assertEquals(test.guards, { atomic: 1, committed: 0 });
      assertEquals(test.requests[1].blobs, [envelope.toXDR()]);
      assertEquals(test.requests[1].meta.op, "validate_creation_transaction");
      assertEquals(test.requests[1].meta.context, context);
      assert(/^\d+$/.test(String(test.requests[1].meta.localTime)));
    }
    const rejected = await adapter(admission(false)).api.validate(envelope);
    assertEquals(rejected.accepted, false);
    assertEquals(rejected.admissionWitness, undefined);
    for (const caps of [{}, { classicTransactions: "account-creation-v1" }]) {
      const test = adapter(admission(), caps);
      const error = await assertRejects(
        () => test.api.validate(envelope),
        ERROR.BridgeFailure,
      );
      assertInstanceOf(error.cause, ERROR.Unsupported);
      assertEquals(test.requests.length, 1);
    }
  });

  for (
    const [field, value] of [
      ["kind", "soroban"],
      ["accepted", "yes"],
      ["collectable", 1],
      ["context", "application"],
      ["charged", "1"],
      ["admissionWitness", null],
      ["transactionResult", 99],
      ["envelopeAuth", "implicit"],
      ["diagnostics", null],
    ] as const
  ) {
    it(`rejects malformed admission ${field} without accepting the packet`, async () => {
      const packet = admission();
      packet.meta[field] = value;
      await assertRejects(
        () => adapter(packet).api.validate(transaction().toEnvelope()),
        ERROR.BridgeFailure,
      );
    });
  }
  it("rejects contradictory rejection/result/witness and corrupt result XDR", async () => {
    const packets = [
      admission(false),
      admission(false),
      admission(),
      admission(),
    ];
    packets[0].meta.collectable = true;
    packets[1].meta.admissionWitness = 1;
    packets[2].blobs[0] = result(false).toXDR();
    packets[3].blobs[0] = new Uint8Array([1]);
    for (const packet of packets) {
      await assertRejects(
        () => adapter(packet).api.validate(transaction().toEnvelope()),
        ERROR.BridgeFailure,
      );
    }
  });

  it("distinguishes applied success/failure from a pure rejection without invented charge or metadata", async () => {
    for (
      const [applied, success] of [[true, true], [true, false], [false, false]]
    ) {
      const test = adapter(application(applied, success));
      const receipt = await test.api.apply(transaction().toEnvelope());
      assertEquals(receipt.phase, applied ? "applied" : "rejected");
      assertEquals(receipt.success, success);
      assertEquals(receipt.charged, applied ? 100n : 0n);
      assertEquals(receipt.transactionMeta !== undefined, applied);
      assertEquals(receipt.replayWitness !== undefined, applied);
      assertEquals(receipt.feeChanges, []);
      assertEquals(test.guards, { atomic: 0, committed: 1 });
      assertEquals(test.requests[1].meta.op, "apply_creation_transaction");
      assertEquals("context" in test.requests[1].meta, false);
    }
  });
  for (
    const [field, value] of [
      ["kind", "soroban"],
      ["success", 1],
      ["phase", "unknown"],
      ["success", false],
      ["charged", "99"],
      ["transactionMeta", null],
      ["replayWitness", null],
      ["feeChanges", 99],
      ["envelopeAuth", null],
    ] as const
  ) {
    it(`rejects malformed or inconsistent application ${field}=${value}`, async () => {
      const packet = application();
      packet.meta[field] = value;
      await assertRejects(
        () => adapter(packet).api.apply(transaction().toEnvelope()),
        ERROR.BridgeFailure,
      );
    });
  }
  it("rejects fee-change effects on a pre-inclusion rejection", async () => {
    const packet = application(false);
    packet.blobs[2] = xdr.encodeArray(xdr.LedgerEntryChange, [
      xdr.LedgerEntryChange.ledgerEntryRemoved(xdr.LedgerKey.account(
        new xdr.LedgerKeyAccount({ accountId: source.xdrAccountId() }),
      )),
    ]);
    await assertRejects(
      () => adapter(packet).api.apply(transaction().toEnvelope()),
      ERROR.BridgeFailure,
    );
  });

  it("requires explicit native pending/replay decisions and forwards every original proof blob", async () => {
    const envelope = transaction().toEnvelope(), witness = new Uint8Array([21]);
    for (const decision of [true, false]) {
      const test = adapter({
        meta: { consistent: decision, verified: decision },
        blobs: [],
      });
      assertEquals(await test.api.verifyAdmission(envelope, witness), decision);
      assertEquals(test.requests[0], {
        meta: { op: "verify_creation_admission" },
        blobs: [envelope.toXDR(), witness],
      });
      assertEquals(
        await test.api.verify(
          envelope,
          witness,
          result(),
          metadata(),
          emptyChanges(),
        ),
        decision,
      );
      assertEquals(test.requests[1].blobs, [
        envelope.toXDR(),
        witness,
        result().toXDR(),
        metadata().toXDR(),
        emptyChanges(),
      ]);
      assertEquals(test.guards, { atomic: 2, committed: 0 });
    }
    for (const value of [undefined, "true", 1, null]) {
      const test = adapter({
        meta: { consistent: value, verified: value },
        blobs: [],
      });
      await assertRejects(
        () => test.api.verifyAdmission(envelope, witness),
        ERROR.BridgeFailure,
      );
      await assertRejects(
        () =>
          test.api.verify(
            envelope,
            witness,
            result(),
            metadata(),
            emptyChanges(),
          ),
        ERROR.BridgeFailure,
      );
    }
  });
  it("keeps verified, bypassed and rejected envelope proof labels distinct", async () => {
    for (
      const [policy, proof, accepted] of [
        ["enforce", "verified", true],
        ["bypass", "bypassed", true],
        ["enforce", "rejected", false],
        ["bypass", "rejected", false],
      ] as const
    ) {
      const test = adapter({
        meta: { envelopeAuth: policy, proof },
        blobs: [],
      });
      assertEquals(
        await test.api.verifyProof(transaction().toEnvelope()),
        accepted,
      );
      assertEquals(test.guards, { atomic: 1, committed: 0 });
      assertEquals(test.requests[0].meta.op, "verify_creation_proof");
    }
    for (
      const [policy, proof] of [
        ["bypass", "verified"],
        ["enforce", "bypassed"],
        ["unknown", "verified"],
        ["enforce", "unknown"],
      ]
    ) {
      const test = adapter({
        meta: { envelopeAuth: policy, proof },
        blobs: [],
      });
      await assertRejects(
        () => test.api.verifyProof(transaction().toEnvelope()),
        ERROR.BridgeFailure,
      );
    }
  });
});
