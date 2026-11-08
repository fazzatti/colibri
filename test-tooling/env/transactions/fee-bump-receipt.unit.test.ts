import { assertEquals, assertThrows } from "@std/assert";
import { recordColibriTests } from "colibri-internal/tests/recorder/suite.ts";
import {
  Account,
  Keypair,
  Operation,
  TransactionBuilder,
  xdr,
} from "stellar-sdk";
import { decodeTransactionApply } from "@/env/transactions/receipt.ts";
import type { Packet } from "@/env/engine/packet.ts";
import * as ERROR from "@/env/error.ts";

const { describe, it } = recordColibriTests(import.meta.url);
const network = "isolated fee-bump result codec";
const source = Keypair.fromRawEd25519Seed(new Uint8Array(32).fill(94));
const inner = new TransactionBuilder(new Account(source.publicKey(), "0"), {
  networkPassphrase: network,
  fee: "100",
}).addOperation(Operation.restoreFootprint({})).setTimeout(0).build();
const wrapper = TransactionBuilder.buildFeeBumpTransaction(
  source,
  "100",
  inner,
  network,
).toEnvelope();
const identity = { envelope: wrapper, network };
const context = { engineId: "codec-fixture", protocol: 29, sequence: 100 };

function packet(
  options: {
    success?: boolean;
    outerSuccess?: boolean;
    hash?: Uint8Array;
    innerFee?: bigint;
    empty?: boolean;
  } = {},
): Packet {
  const success = options.success ?? true;
  const operation = xdr.OperationResult.opInner(
    xdr.OperationResultTr.restoreFootprint(
      success
        ? xdr.RestoreFootprintResult.restoreFootprintSuccess()
        : xdr.RestoreFootprintResult.restoreFootprintResourceLimitExceeded(),
    ),
  );
  const pair = new xdr.InnerTransactionResultPair({
    transactionHash: options.hash ?? inner.hash(),
    result: new xdr.InnerTransactionResult({
      feeCharged: options.innerFee ?? 0n,
      result: success
        ? xdr.InnerTransactionResultResult.txSuccess(
          options.empty ? [] : [operation],
        )
        : xdr.InnerTransactionResultResult.txFailed([operation]),
      ext: xdr.InnerTransactionResultExt.v0(),
    }),
  });
  return {
    meta: {
      phase: "applied",
      success,
      operation: "restoreFootprint",
      transactionResult: 0,
      sequence: 100,
      configurationFingerprint: "ab".repeat(32),
      auth: [],
      events: [],
      diagnostics: [],
      effects: [],
      changes: [],
      txChangesBefore: [],
      txChangesAfter: [],
      fees: {
        basis: "declared-resources-actual-envelope",
        inclusionBid: "200",
        inclusionCharged: "200",
        resourceAllowance: "50",
        nonRefundable: "20",
        refundableConsumed: "0",
        rent: "0",
        refunded: "30",
        charged: "220",
      },
    },
    blobs: [new xdr.TransactionResult({
      feeCharged: 220n,
      result: (options.outerSuccess ?? success)
        ? xdr.TransactionResultResult.txFeeBumpInnerSuccess(pair)
        : xdr.TransactionResultResult.txFeeBumpInnerFailed(pair),
      ext: xdr.TransactionResultExt.v0(),
    }).toXDR()],
  };
}

describe("Original fee-bump application receipt identity", () => {
  for (const success of [true, false]) {
    it(`retains the complete nested ${success ? "success" : "failure"} result and outer charge`, () => {
      const original = packet({ success });
      const result = decodeTransactionApply(original, context, identity);
      assertEquals(result.phase, "applied");
      assertEquals(result.success, success);
      assertEquals(result.transactionResult.toXDR(), original.blobs[0]);
    });
  }
  it("rejects unbound, wrong-network and wrong-container application responses", () => {
    for (
      const input of [undefined, { envelope: inner.toEnvelope(), network }, {
        envelope: wrapper,
        network: network + "wrong",
      }]
    ) {
      assertThrows(
        () => decodeTransactionApply(packet(), context, input),
        ERROR.BridgeFailure,
      );
    }
  });
  it("rejects a substituted inner transaction hash and a double-charged inner result", () => {
    for (const input of [{ hash: new Uint8Array(32) }, { innerFee: 1n }]) {
      assertThrows(
        () => decodeTransactionApply(packet(input), context, identity),
        ERROR.BridgeFailure,
      );
    }
  });
  it("rejects inconsistent outer/inner success and missing operation results", () => {
    for (
      const input of [{ success: false, outerSuccess: true }, {
        success: true,
        outerSuccess: false,
      }, { empty: true }]
    ) {
      assertThrows(
        () => decodeTransactionApply(packet(input), context, identity),
        ERROR.BridgeFailure,
      );
    }
  });
  it("rejects an ordinary result substituted for the complete wrapper result", () => {
    const input = packet();
    input.blobs[0] = new xdr.TransactionResult({
      feeCharged: 220n,
      result: xdr.TransactionResultResult.txSuccess([]),
      ext: xdr.TransactionResultExt.v0(),
    }).toXDR();
    assertThrows(
      () => decodeTransactionApply(input, context, identity),
      ERROR.BridgeFailure,
    );
  });
});
