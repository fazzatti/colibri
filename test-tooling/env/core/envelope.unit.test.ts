import { assertEquals, assertNotEquals, assertThrows } from "@std/assert";
import {
  Account,
  Asset,
  hash,
  Keypair,
  Operation,
  TransactionBuilder,
  xdr,
} from "stellar-sdk";
import { recordColibriTests } from "colibri-internal/tests/recorder/suite.ts";
import { coreEnvelopeHash } from "@/env/core/envelope.ts";
const { describe, it } = recordColibriTests(import.meta.url);
const key = Keypair.fromRawEd25519Seed(new Uint8Array(32).fill(82));
const network = "Core wire identity; synthetic test only";
const payment = Operation.payment({
  destination: key.publicKey(),
  asset: Asset.native(),
  amount: "1",
});
describe("Native Core wire envelope identity", () => {
  it("matches SDK identity for ordinary, fee-bump and both V0 time forms", () => {
    const tx = new TransactionBuilder(new Account(key.publicKey(), "0"), {
      fee: "100",
      networkPassphrase: network,
    }).addOperation(payment).setTimeout(0).build();
    tx.sign(key);
    const bump = TransactionBuilder.buildFeeBumpTransaction(
      key,
      "100",
      tx,
      network,
    );
    bump.sign(key);
    for (const envelope of [tx, bump]) {
      assertEquals(
        coreEnvelopeHash(envelope.toXDR(), network),
        Array.from(envelope.hash(), (b) => b.toString(16).padStart(2, "0"))
          .join(""),
      );
    }
    for (
      const timeBounds of [
        null,
        new xdr.TimeBounds({ minTime: 1n, maxTime: 100n }),
      ]
    ) {
      const v0 = xdr.TransactionEnvelope.envelopeTypeTxV0(
        new xdr.TransactionV0Envelope({
          tx: new xdr.TransactionV0({
            sourceAccountEd25519: key.rawPublicKey(),
            fee: 100,
            seqNum: 1n,
            timeBounds,
            memo: xdr.Memo.memoNone(),
            operations: [payment],
            ext: xdr.TransactionV0Ext.v0(),
          }),
          signatures: [],
        }),
      );
      const sdk = TransactionBuilder.fromXDR(v0.toXDR("base64"), network);
      assertEquals(
        coreEnvelopeHash(v0.toXDR("base64"), network),
        Array.from(sdk.hash(), (b) => b.toString(16).padStart(2, "0")).join(""),
      );
    }
    assertNotEquals(
      coreEnvelopeHash(tx.toXDR(), network),
      coreEnvelopeHash(tx.toXDR(), network + " changed"),
    );
  });
  it("preserves raw malformed pool parameters for native validation", () => {
    const params = xdr.LiquidityPoolParameters.liquidityPoolConstantProduct(
      new xdr.LiquidityPoolConstantProductParameters({
        assetA: Asset.native().toXdrObject(),
        assetB: new Asset("FIFO", key.publicKey()).toXdrObject(),
        fee: 31,
      }),
    );
    const tx = new xdr.Transaction({
      sourceAccount: xdr.MuxedAccount.keyTypeEd25519(key.rawPublicKey()),
      fee: 100,
      seqNum: 1n,
      cond: xdr.Preconditions.precondNone(),
      memo: xdr.Memo.memoNone(),
      operations: [
        new xdr.Operation({
          sourceAccount: null,
          body: xdr.OperationBody.changeTrust(
            new xdr.ChangeTrustOp({
              line: xdr.ChangeTrustAsset.assetTypePoolShare(params),
              limit: 1n,
            }),
          ),
        }),
      ],
      ext: xdr.TransactionExt.v0(),
    });
    const envelope = xdr.TransactionEnvelope.envelopeTypeTx(
      new xdr.TransactionV1Envelope({ tx, signatures: [] }),
    );
    const original = envelope.toXDR("base64");
    assertThrows(() => TransactionBuilder.fromXDR(original, network));
    const payload = new xdr.TransactionSignaturePayload({
      networkId: xdr.Hash.fromXdrObject(hash(network)),
      taggedTransaction: xdr.TransactionSignaturePayloadTaggedTransaction
        .envelopeTypeTx(tx),
    });
    assertEquals(
      coreEnvelopeHash(original, network),
      Array.from(hash(payload.toXDR()), (b) => b.toString(16).padStart(2, "0"))
        .join(""),
    );
    assertEquals(envelope.toXDR("base64"), original);
  });
  it("rejects undecodable input without inventing a transaction identity", () => {
    for (const value of ["not-base64", "", "AAAACQ=="]) {
      assertThrows(() => coreEnvelopeHash(value, network));
    }
  });
});
