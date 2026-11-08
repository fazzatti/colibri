import { assert, assertEquals, assertThrows } from "@std/assert";
import { recordColibriTests } from "colibri-internal/tests/recorder/suite.ts";
import {
  Account,
  Address,
  Contract,
  FeeBumpTransaction,
  Keypair,
  Operation,
  SorobanDataBuilder,
  TransactionBuilder,
  xdr,
} from "stellar-sdk";
import * as ERROR from "@/env/rpc/error.ts";
import * as ENV_ERROR from "@/env/error.ts";
import {
  parseCreationTransaction,
  parseSorobanContainer,
  parseSubmittedTransaction,
  parseTransaction,
  pendingTransaction,
} from "@/env/rpc/transaction.ts";
import { stub } from "@std/testing/mock";

const { describe, it } = recordColibriTests(import.meta.url);
const signer = Keypair.fromRawEd25519Seed(new Uint8Array(32).fill(21));
const contract = new Contract(
  Address.contract(new Uint8Array(32).fill(3)).toString(),
);
const network = "bounded transaction tests";
const builder = () =>
  new TransactionBuilder(new Account(signer.publicKey(), "0"), {
    networkPassphrase: network,
    fee: "100",
  }).addOperation(contract.call("get")).setTimeout(0);

describe("RPC transaction subset validation", () => {
  it("preserves both original signed fee-bump domains and the inner queue identity without granting admission", () => {
    const payer = Keypair.fromRawEd25519Seed(new Uint8Array(32).fill(23));
    const inner = builder().build();
    inner.sign(signer);
    const wrapper = TransactionBuilder.buildFeeBumpTransaction(
      payer,
      "100",
      inner,
      network,
    );
    wrapper.sign(payer);
    const original = wrapper.toXDR();
    const parsed = parseSorobanContainer(original, network);
    assert(parsed instanceof FeeBumpTransaction);
    assertEquals(parsed.toXDR(), original);
    assertEquals(parsed.innerTransaction.toXDR(), inner.toXDR());
    assertEquals(parsed.hash(), wrapper.hash());
    assert(payer.verify(parsed.hash(), parsed.signatures[0].signature));
    assert(
      signer.verify(
        parsed.innerTransaction.hash(),
        parsed.innerTransaction.signatures[0].signature,
      ),
    );
    assertEquals(pendingTransaction(parsed).source, signer.publicKey());
    assertEquals(pendingTransaction(parsed).sequence, inner.sequence);
    assertEquals(pendingTransaction(parsed).envelope, original);
    assertEquals(
      parseSubmittedTransaction(original, network).toXDR(),
      original,
    );
  });
  it("routes original malformed Soroban mixtures to native validation instead of Classic execution or simulation", () => {
    for (const second of [contract.call("get"), Operation.setOptions({})]) {
      const tx = builder().addOperation(second).build();
      tx.sign(signer);
      const original = tx.toXDR();
      assertEquals(
        parseSubmittedTransaction(original, network).toXDR(),
        original,
      );
      assertEquals(parseSorobanContainer(original, network).toXDR(), original);
      assertEquals(parseCreationTransaction(original, network), undefined);
      assertThrows(
        () => parseTransaction(original, network),
        ERROR.UNSUPPORTED_CAPABILITY,
      );
    }
  });
  it("rejects noncanonical padding and malformed or unsupported Soroban containers", () => {
    const tx = builder().build();
    let canonical = tx.toXDR();
    if (!canonical.endsWith("=")) {
      tx.sign(signer);
      canonical = tx.toXDR();
    }
    assert(canonical.endsWith("="));
    const alphabet =
      "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    const index = canonical.indexOf("=") - 1;
    const noncanonical = canonical.slice(0, index) +
      alphabet[alphabet.indexOf(canonical[index]) ^ 1] +
      canonical.slice(index + 1);
    assertEquals(
      xdr.TransactionEnvelope.fromXDR(noncanonical, "base64").toXDR("base64"),
      canonical,
    );
    const error = assertThrows(
      () => parseSorobanContainer(noncanonical, network),
      ERROR.INVALID_PARAMS,
    );
    assert(error.cause instanceof ERROR.INVALID_PARAMS);
    assertEquals(error.cause.message, "Noncanonical transaction XDR");
    assertThrows(
      () => parseSorobanContainer({}, network),
      ERROR.INVALID_PARAMS,
    );
    const classic = new TransactionBuilder(
      new Account(signer.publicKey(), "0"),
      {
        networkPassphrase: network,
        fee: "100",
      },
    ).addOperation(Operation.createAccount({
      destination: Keypair.fromRawEd25519Seed(new Uint8Array(32).fill(22))
        .publicKey(),
      startingBalance: "1",
    })).setTimeout(0).build();
    assertThrows(
      () => parseSorobanContainer(classic.toXDR(), network),
      ERROR.UNSUPPORTED_CAPABILITY,
      "only Soroban operations",
    );
  });

  it("derives detached G-account queue identities for decoded legacy and muxed inputs without granting admission", () => {
    const created = Operation.createAccount({
      destination: Keypair.fromRawEd25519Seed(new Uint8Array(32).fill(22))
        .publicKey(),
      startingBalance: "1",
    });
    const legacyEnvelope = xdr.TransactionEnvelope.envelopeTypeTxV0(
      new xdr.TransactionV0Envelope({
        tx: new xdr.TransactionV0({
          sourceAccountEd25519: signer.rawPublicKey(),
          fee: 100,
          seqNum: 1n,
          timeBounds: null,
          memo: xdr.Memo.memoNone(),
          operations: [created],
          ext: xdr.TransactionV0Ext.v0(),
        }),
        signatures: [],
      }),
    );
    const legacy = TransactionBuilder.fromXDR(
      legacyEnvelope.toXDR("base64"),
      network,
    );
    assertEquals(pendingTransaction(legacy).source, signer.publicKey());
    assertEquals(
      pendingTransaction(legacy).envelope,
      legacyEnvelope.toXDR("base64"),
    );
    const ordinary = new TransactionBuilder(
      new Account(signer.publicKey(), "0"),
      {
        networkPassphrase: network,
        fee: "100",
      },
    ).addOperation(Operation.restoreFootprint({})).setSorobanData(
      new SorobanDataBuilder().setResourceFee(1000n).build(),
    ).setTimeout(0).build().toEnvelope().toXdrObject();
    assert(ordinary.type === 2);
    ordinary.v1.tx.sourceAccount = {
      type: 256,
      med25519: { id: 19n, ed25519: signer.rawPublicKey() },
    };
    const encoded = xdr.TransactionEnvelope.fromXdrObject(ordinary).toXDR(
      "base64",
    );
    const parsed = parseSorobanContainer(encoded, network);
    assertEquals(pendingTransaction(parsed).source, signer.publicKey());
    assertEquals(pendingTransaction(parsed).envelope, encoded);
  });
  it("translates noncanonical Classic envelopes and preserves capability failures", () => {
    const classic = new TransactionBuilder(
      new Account(signer.publicKey(), "0"),
      {
        networkPassphrase: network,
        fee: "100",
      },
    ).addOperation(Operation.createAccount({
      destination: Keypair.fromRawEd25519Seed(new Uint8Array(32).fill(22))
        .publicKey(),
      startingBalance: "1",
    })).setTimeout(0);
    const tx = classic.build();
    assertEquals(
      parseSubmittedTransaction(tx.toXDR(), network).toXDR(),
      tx.toXDR(),
    );
    const error = assertThrows(
      () => parseCreationTransaction(tx.toXDR() + "\n", network),
      ERROR.INVALID_PARAMS,
      "Invalid transaction envelope",
    );
    assertEquals(error.cause instanceof ENV_ERROR.InvalidArgument, true);
    assertEquals(
      (error.cause as Error).message,
      "Noncanonical transaction XDR",
    );
    assertThrows(
      () =>
        parseCreationTransaction(
          classic.addOperation(contract.call("get")).build().toXDR(),
          network,
        ),
      ENV_ERROR.Unsupported,
      "Public Classic ingress currently supports",
    );
  });

  it("rejects an inconsistent SDK inner-envelope adapter before queuing it", () => {
    const tx = builder().build();
    const wrapped = TransactionBuilder.buildFeeBumpTransaction(
      signer,
      "100",
      tx,
      network,
    );
    // A foreign/mutated SDK object must not smuggle an outer envelope into
    // the inner source/sequence parser. This is a boundary test, not a ledger case.
    using _envelope = stub(tx, "toEnvelope", () => wrapped.toEnvelope());
    assertThrows(
      () => pendingTransaction(tx),
      ERROR.INVALID_PARAMS,
      "Expected an ordinary inner transaction",
    );
  });

  it("preserves complete advanced preconditions and explicit sources for native decisions", () => {
    for (
      const transaction of [
        builder().setLedgerbounds(1, 10),
        builder().setMinAccountSequence("1"),
        builder().setMinAccountSequenceAge(1n),
        builder().setMinAccountSequenceLedgerGap(1),
        builder().setExtraSigners([signer.publicKey()]),
      ]
    ) {
      const original = transaction.build().toXDR();
      assertEquals(parseTransaction(original, network).toXDR(), original);
    }
    const source = new TransactionBuilder(
      new Account(signer.publicKey(), "0"),
      { networkPassphrase: network, fee: "100" },
    ).addOperation(
      Operation.invokeContractFunction({
        contract: contract.contractId(),
        function: "get",
        args: [],
        source: signer.publicKey(),
      }),
    ).setTimeout(0).build();
    assertEquals(
      parseTransaction(source.toXDR(), network).toXDR(),
      source.toXDR(),
    );
    const bounded = new TransactionBuilder(
      new Account(signer.publicKey(), "0"),
      { networkPassphrase: network, fee: "100" },
    ).addOperation(contract.call("get")).setTimebounds(0, 1).build();
    assertEquals(
      parseTransaction(bounded.toXDR(), network).toXDR(),
      bounded.toXDR(),
    );
    const multi = builder().addOperation(contract.call("get")).build();
    assertThrows(
      () => parseTransaction(multi.toXDR(), network),
      ERROR.UNSUPPORTED_CAPABILITY,
    );
  });

  it("accepts no-time-bound envelopes and rejects noncanonical base64 padding bits", () => {
    const wire = builder().build().toEnvelope().toXdrObject();
    if (wire.type === 2) wire.v1.tx.cond = { type: 0 };
    const encoded = xdr.TransactionEnvelope.fromXdrObject(wire).toXDR("base64");
    assertEquals(parseTransaction(encoded, network).timeBounds, undefined);
    // XDR's base64 decoder accepts nonzero discarded pad bits; the model rejects them.
    const padded = builder().build().toXDR();
    const alphabet =
      "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    const index = padded.length - (padded.endsWith("==") ? 3 : 2);
    const changed = padded.slice(0, index) +
      alphabet[alphabet.indexOf(padded[index]) | 1] + padded.slice(index + 1);
    assertThrows(
      () => parseTransaction(changed, network),
      ERROR.INVALID_PARAMS,
    );
  });
});
