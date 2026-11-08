import {
  assert,
  assertEquals,
  assertNotStrictEquals,
  assertThrows,
} from "@std/assert";
import { recordColibriTests } from "colibri-internal/tests/recorder/suite.ts";
import {
  Account,
  Address,
  Asset,
  Contract,
  Keypair,
  Memo,
  Operation,
  Transaction,
  TransactionBuilder,
  xdr,
} from "stellar-sdk";
import * as ERROR from "@/env/error.ts";
import {
  retainedSequenceMatches,
  validateEnvelopeShape,
  validateTransactionContainer,
} from "@/env/transactions/validation.ts";

const { describe, it } = recordColibriTests(import.meta.url);
const network = "isolated Env transaction validation";
const signer = Keypair.fromRawEd25519Seed(new Uint8Array(32).fill(51));
const otherSigner = Keypair.fromRawEd25519Seed(new Uint8Array(32).fill(52));
const contract = new Contract(
  Address.contract(new Uint8Array(32).fill(53)).toString(),
);
const withoutTimeBounds = (operation = contract.call("get")) =>
  new TransactionBuilder(new Account(signer.publicKey(), "0"), {
    networkPassphrase: network,
    fee: "100",
  }).addOperation(operation);
const builder = (operation = contract.call("get")) =>
  withoutTimeBounds(operation).setTimeout(0);

describe("Env supported native transaction envelope boundary", () => {
  it("requires the next sequence for time-only retained history without treating the projection as admission", () => {
    const tx = builder().build();
    tx.sign(signer);
    assert(tx.toEnvelope().type === "envelopeTypeTx");
    const original = tx.toEnvelope().toXDR();
    assertEquals(retainedSequenceMatches(0n, tx), true);
    assertEquals(retainedSequenceMatches(1n, tx), false);
    assertEquals(retainedSequenceMatches(2n, tx), false);
    assertEquals(tx.toEnvelope().toXDR(), original);
  });
  it("detaches the complete signed fee-bump container for validation without enabling inner-only application", () => {
    for (
      const operation of [
        contract.call("get"),
        Operation.restoreFootprint({}),
        Operation.extendFootprintTtl({ extendTo: 100 }),
      ]
    ) {
      const inner = builder(operation).build();
      inner.sign(signer);
      const wrapper = TransactionBuilder.buildFeeBumpTransaction(
        otherSigner,
        "100",
        inner,
        network,
      );
      wrapper.sign(otherSigner);
      const envelope = wrapper.toEnvelope();
      const original = envelope.toXDR();
      const material = validateTransactionContainer(envelope, network);
      assertEquals(material.bytes, original);
      assertEquals(material.operation, inner.operations[0].type);
      assert(material.envelope.type === "envelopeTypeTxFeeBump");
      assertEquals(material.envelope.value.signatures.length, 1);
      assertEquals(
        material.envelope.value.tx.innerTx.value.signatures.length,
        1,
      );
      material.bytes.fill(0);
      assertEquals(material.envelope.toXDR(), original);
      assertEquals(envelope.toXDR(), original);
      assertThrows(
        () => validateEnvelopeShape(envelope, network),
        ERROR.Unsupported,
      );
    }
    const ordinary = builder().build().toEnvelope();
    assertEquals(
      validateTransactionContainer(ordinary, network).bytes,
      ordinary.toXDR(),
    );
    const classic = TransactionBuilder.buildFeeBumpTransaction(
      otherSigner,
      "100",
      builder(Operation.payment({
        destination: otherSigner.publicKey(),
        asset: Asset.native(),
        amount: "1",
      })).build(),
      network,
    ).toEnvelope();
    assertThrows(
      () => validateTransactionContainer(classic, network),
      ERROR.Unsupported,
    );
    assertThrows(
      () =>
        validateTransactionContainer({
          toXDR: () => new Uint8Array(),
        } as xdr.TransactionEnvelope, network),
      ERROR.InvalidArgument,
    );
  });
  it("accepts all three operation kinds without requiring a simulation signature", () => {
    for (
      const operation of [
        contract.call("get"),
        Operation.restoreFootprint({}),
        Operation.extendFootprintTtl({ extendTo: 100 }),
      ]
    ) {
      const input = builder(operation).build().toEnvelope();
      const validated = validateEnvelopeShape(input, network);
      assertEquals(
        validated.operation,
        validated.transaction.operations[0].type,
      );
      assertEquals(validated.bytes, input.toXDR());
      assertEquals(validated.envelope.toXDR(), input.toXDR());
      assertEquals(validated.transaction.signatures, []);
      assertNotStrictEquals(validated.envelope, input);
    }
  });

  it("preserves ordinary and wrapped malformed multiple/mixed Soroban containers for native rejection", () => {
    for (const second of [contract.call("get"), Operation.setOptions({})]) {
      const tx = builder().addOperation(second).build();
      tx.sign(signer);
      const wrapper = TransactionBuilder.buildFeeBumpTransaction(
        otherSigner,
        "100",
        tx,
        network,
      );
      wrapper.sign(otherSigner);
      for (const envelope of [tx.toEnvelope(), wrapper.toEnvelope()]) {
        const material = validateTransactionContainer(envelope, network);
        assertEquals(material.operation, "invokeHostFunction");
        assertEquals(material.bytes, envelope.toXDR());
        assertEquals(material.envelope.toXDR(), envelope.toXDR());
        assertThrows(
          () => validateEnvelopeShape(envelope, network),
          ERROR.Unsupported,
        );
      }
    }
  });

  it("forwards original wrapped invocation protocol violations to native validation while simulation stays restricted", () => {
    const memo = builder().addMemo(Memo.text("native rejection")).build()
      .toEnvelope();
    const source = builder().build().toEnvelope().toXdrObject();
    const actor = builder().build().toEnvelope().toXdrObject();
    assert(source.type === 2 && actor.type === 2);
    source.v1.tx.sourceAccount = {
      type: 256,
      med25519: { id: 11n, ed25519: signer.rawPublicKey() },
    };
    actor.v1.tx.operations[0].sourceAccount = {
      type: 256,
      med25519: { id: 12n, ed25519: otherSigner.rawPublicKey() },
    };
    for (
      const input of [
        memo,
        xdr.TransactionEnvelope.fromXdrObject(source),
        xdr.TransactionEnvelope.fromXdrObject(actor),
      ]
    ) {
      assertThrows(
        () => validateEnvelopeShape(input, network),
        ERROR.Unsupported,
      );
      const ordinary = validateTransactionContainer(input, network);
      assertEquals(ordinary.bytes, input.toXDR());
      assertEquals(ordinary.envelope.toXDR(), input.toXDR());
      const inner = new Transaction(input, network);
      inner.sign(signer);
      const wrapper = TransactionBuilder.buildFeeBumpTransaction(
        otherSigner,
        "100",
        inner,
        network,
      );
      wrapper.sign(otherSigner);
      const original = wrapper.toEnvelope();
      const material = validateTransactionContainer(original, network);
      assertEquals(material.operation, "invokeHostFunction");
      assertEquals(material.bytes, original.toXDR());
      assertEquals(material.envelope.toXDR(), original.toXDR());
      assert(material.envelope.type === "envelopeTypeTxFeeBump");
      assertEquals(
        material.envelope.value.tx.innerTx.value.toXDR(),
        inner.toEnvelope().value.toXDR(),
      );
    }
  });

  it("preserves no-time-bound and zero-unbounded forms and detaches returned envelope bytes", () => {
    const input = builder().build().toEnvelope();
    const original = input.toXDR();
    const validated = validateEnvelopeShape(input, network);
    validated.bytes.fill(0);
    assertEquals(input.toXDR(), original);
    assertEquals(validated.envelope.toXDR(), original);
    assertEquals(validated.transaction.toEnvelope().toXDR(), original);

    const wire = input.toXdrObject();
    assertEquals(wire.type, 2);
    if (wire.type !== 2) throw new Error("Expected test v1 envelope");
    wire.v1.tx.cond = { type: 0 };
    const noTimeBounds = xdr.TransactionEnvelope.fromXdrObject(wire);
    const result = validateEnvelopeShape(noTimeBounds, network);
    assertEquals(result.transaction.timeBounds, undefined);
    assertEquals(result.bytes, noTimeBounds.toXDR());
  });

  it("rejects v0 and fee-bump envelopes instead of interpreting their inner operation", () => {
    const transaction = builder().build();
    const envelope = transaction.toEnvelope();
    assert(envelope.type === "envelopeTypeTx");
    const tx = envelope.value.tx;
    const v0 = xdr.TransactionEnvelope.envelopeTypeTxV0(
      new xdr.TransactionV0Envelope({
        tx: new xdr.TransactionV0({
          sourceAccountEd25519: signer.rawPublicKey(),
          fee: tx.fee,
          seqNum: tx.seqNum,
          timeBounds: null,
          memo: tx.memo,
          operations: tx.operations,
          ext: xdr.TransactionV0Ext.v0(),
        }),
        signatures: [],
      }),
    );
    const bump = TransactionBuilder.buildFeeBumpTransaction(
      signer,
      "100",
      transaction,
      network,
    ).toEnvelope();
    assertEquals(
      retainedSequenceMatches(0n, new Transaction(v0, network)),
      false,
    );
    for (const input of [v0, bump]) {
      assertThrows(
        () => validateEnvelopeShape(input, network),
        ERROR.Unsupported,
      );
    }
  });

  it("rejects zero/multiple operations, Classic payment, memo and muxed transaction/operation sources", () => {
    const empty = builder().build().toEnvelope().toXdrObject();
    assert(empty.type === 2);
    empty.v1.tx.operations = [];
    const muxed = builder().build().toEnvelope().toXdrObject();
    assert(muxed.type === 2);
    muxed.v1.tx.sourceAccount = {
      type: 256,
      med25519: { id: 1n, ed25519: signer.rawPublicKey() },
    };
    const muxedOperation = builder().build().toEnvelope().toXdrObject();
    assert(muxedOperation.type === 2);
    muxedOperation.v1.tx.operations[0].sourceAccount = {
      type: 256,
      med25519: { id: 1n, ed25519: otherSigner.rawPublicKey() },
    };
    const inputs = [
      xdr.TransactionEnvelope.fromXdrObject(empty),
      builder().addOperation(contract.call("get")).build().toEnvelope(),
      builder(Operation.payment({
        destination: otherSigner.publicKey(),
        asset: Asset.native(),
        amount: "1",
      })).build().toEnvelope(),
      builder().addMemo(Memo.text("not modeled")).build().toEnvelope(),
      xdr.TransactionEnvelope.fromXdrObject(muxed),
      xdr.TransactionEnvelope.fromXdrObject(muxedOperation),
    ];
    for (const input of inputs) {
      assertThrows(
        () => validateEnvelopeShape(input, network),
        ERROR.Unsupported,
      );
    }
  });

  it("preserves explicit same and distinct unmuxed operation sources without substituting the envelope source", () => {
    for (const source of [signer.publicKey(), otherSigner.publicKey()]) {
      for (
        const operation of [
          Operation.invokeContractFunction({
            contract: contract.contractId(),
            function: "get",
            args: [],
            source,
          }),
          Operation.restoreFootprint({ source }),
          Operation.extendFootprintTtl({
            extendTo: 100,
            source,
          }),
        ]
      ) {
        const input = builder(operation).build().toEnvelope();
        const validated = validateEnvelopeShape(input, network);
        assertEquals(validated.envelope.toXDR(), input.toXDR());
        assertEquals(validated.bytes, input.toXDR());
      }
    }
  });

  it("preserves signed muxed restore/extension envelopes and distinct IDs without normalizing their XDR", () => {
    for (
      const operation of [
        Operation.restoreFootprint({}),
        Operation.extendFootprintTtl({ extendTo: 100 }),
      ]
    ) {
      for (const operationKey of [signer, otherSigner]) {
        const wire = builder(operation).build().toEnvelope().toXdrObject();
        assert(wire.type === 2);
        wire.v1.tx.sourceAccount = {
          type: 256,
          med25519: { id: 101n, ed25519: signer.rawPublicKey() },
        };
        wire.v1.tx.operations[0].sourceAccount = {
          type: 256,
          med25519: { id: 102n, ed25519: operationKey.rawPublicKey() },
        };
        const unsigned = xdr.TransactionEnvelope.fromXdrObject(wire);
        const tx = validateEnvelopeShape(unsigned, network).transaction;
        tx.sign(signer);
        if (operationKey !== signer) tx.sign(operationKey);
        const signed = tx.toEnvelope();
        const original = signed.toXDR();
        const validated = validateEnvelopeShape(signed, network);
        assertEquals(validated.bytes, original);
        assertEquals(validated.transaction.toEnvelope().toXDR(), original);
        assertEquals(validated.transaction.source, tx.source);
        assertEquals(
          validated.transaction.operations[0].source,
          tx.operations[0].source,
        );
        assertEquals(
          validated.transaction.signatures.length,
          operationKey === signer ? 1 : 2,
        );
        assert(
          signer.verify(
            validated.transaction.hash(),
            validated.transaction.signatures[0].signature,
          ),
        );
        validated.bytes.fill(0);
        assertEquals(signed.toXDR(), original);
        assertEquals(validated.envelope.toXDR(), original);
      }
    }
  });

  it("preserves every advanced condition and proof for native admission", () => {
    for (
      const input of [
        builder().setLedgerbounds(1, 10),
        builder().setMinAccountSequence("1"),
        builder().setMinAccountSequenceAge(1n),
        builder().setMinAccountSequenceLedgerGap(1),
        builder().setExtraSigners([signer.publicKey()]),
      ]
    ) {
      const transaction = input.build();
      transaction.sign(signer);
      const original = transaction.toEnvelope().toXDR();
      const validated = validateEnvelopeShape(
        transaction.toEnvelope(),
        network,
      );
      assertEquals(validated.envelope.toXDR(), original);
      assertEquals(validated.transaction.hash(), transaction.hash());
      assert(
        signer.verify(
          validated.transaction.hash(),
          validated.transaction.signatures[0].signature,
        ),
      );
    }
  });

  it("allows storage memos and preserves complete V2 conditions for native decisions", () => {
    for (
      const operation of [
        Operation.restoreFootprint({}),
        Operation.extendFootprintTtl({ extendTo: 10 }),
      ]
    ) {
      for (const memo of [Memo.text("fixture memo"), Memo.id("1")]) {
        const envelope = builder(operation).addMemo(memo).build().toEnvelope();
        const validated = validateEnvelopeShape(envelope, network);
        assertEquals(validated.envelope.toXDR(), envelope.toXDR());
        assertEquals(validated.transaction.memo.type, memo.type);
      }
    }
    for (
      const operation of [
        contract.call("get"),
        Operation.restoreFootprint({}),
        Operation.extendFootprintTtl({ extendTo: 10 }),
      ]
    ) {
      const wire = builder(operation).build().toEnvelope().toXdrObject();
      assert(wire.type === 2);
      wire.v1.tx.cond = {
        type: 2,
        v2: {
          timeBounds: null,
          ledgerBounds: null,
          minSeqNum: null,
          minSeqAge: 0n,
          minSeqLedgerGap: 0,
          extraSigners: [],
        },
      };
      const input = xdr.TransactionEnvelope.fromXdrObject(wire);
      assertEquals(
        validateEnvelopeShape(input, network).envelope.toXDR(),
        input.toXDR(),
      );
      for (
        const [minimum, current, proposed, expected] of [
          [null, 0n, 1n, true],
          [null, 0n, 2n, false],
          [0n, 5n, 10n, true],
          [5n, 5n, 10n, true],
          [6n, 5n, 10n, false],
          [0n, 5n, 5n, false],
          [0n, 5n, 4n, false],
          [0n, 5n, 0x7fffffffffffffffn, true],
        ] as const
      ) {
        wire.v1.tx.cond.v2!.minSeqNum = minimum;
        wire.v1.tx.seqNum = proposed;
        const validated = validateEnvelopeShape(
          xdr.TransactionEnvelope.fromXdrObject(wire),
          network,
        );
        assertEquals(
          retainedSequenceMatches(current, validated.transaction),
          expected,
        );
      }
    }
  });

  it("wraps malformed JavaScript inputs and invalid XDR in the stable argument error", () => {
    for (
      const input of [null, undefined, {}, { toXDR: () => new Uint8Array([0]) }]
    ) {
      assertThrows(
        () => validateEnvelopeShape(input as xdr.TransactionEnvelope, network),
        ERROR.InvalidArgument,
      );
    }
  });

  it("rejects a real envelope with nonzero function-symbol XDR padding", () => {
    const bytes = builder().build().toEnvelope().toXDR();
    const encodedName = [0, 0, 0, 3, 103, 101, 116, 0];
    const offsets = Array.from(bytes.keys()).filter((offset) =>
      encodedName.every((value, index) => bytes[offset + index] === value)
    );
    assertEquals(offsets.length, 1);
    bytes[offsets[0] + 7] = 255;
    assertThrows(() => xdr.TransactionEnvelope.fromXDR(bytes));
    assertThrows(
      () =>
        validateEnvelopeShape(
          { toXDR: () => bytes } as xdr.TransactionEnvelope,
          network,
        ),
      ERROR.InvalidArgument,
    );
  });
});
