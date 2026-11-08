import { xdr } from "stellar-sdk";
import * as ERROR from "@/env/error.ts";
import * as response from "@/env/engine/response.ts";
import { hex, sha } from "@/env/engine/codec.ts";
import { unpack } from "@/env/engine/wire.ts";
import type { Packet } from "@/env/engine/packet.ts";
import type {
  LedgerBatchPlan,
  LedgerBatchReceipt,
  LedgerBatchRow,
  LedgerSelection,
} from "@/env/ledger/types.ts";

function clock(value: unknown): bigint {
  if (
    typeof value !== "string" || !/^(0|[1-9]\d{0,19})$/.test(value) ||
    BigInt(value) > 0xffffffffffffffffn
  ) throw new ERROR.BridgeFailure("Invalid native ledger timestamp");
  return BigInt(value);
}

function set(packet: Packet) {
  const bytes = response.blob(packet, packet.meta.transactionSet);
  const transactionSet = xdr.GeneralizedTransactionSet.fromXDR(bytes);
  const setHash = response.blob(packet, packet.meta.setHash);
  if (setHash.length !== 32 || hex(sha(bytes)) !== hex(setHash)) {
    throw new ERROR.BridgeFailure("Native ledger set hash mismatch");
  }
  return { transactionSet, setHash };
}

/** Decode the native partition without independently choosing any candidate. */
function selection(packet: Packet, length: number): LedgerSelection {
  const row = response.object(packet.meta.selection, "native selection");
  const index = (value: unknown) =>
    response.count(value, "native candidate index", length - 1);
  const indices = (value: unknown) =>
    response.array(value, "native candidate indices").map(index);
  const classic = indices(row.classic);
  const soroban = response.array(row.soroban, "native stages").map((stage) =>
    response.array(stage, "native clusters").map(indices)
  );
  if (soroban.some((stage) => !stage.length || stage.some((c) => !c.length))) {
    throw new ERROR.BridgeFailure("Empty native stage or cluster");
  }
  const deferred = indices(row.deferred);
  const rejected = response.array(row.rejected, "native rejected candidates")
    .map((value) => {
      const rejected = response.object(value, "native rejection");
      const reason = response.variant(
        rejected.reason,
        ["validation", "shared-payer-balance"],
        "native rejection reason",
      );
      return {
        inputIndex: index(rejected.inputIndex),
        reason,
        ...(reason === "validation"
          ? {
            transactionResult: xdr.TransactionResult.fromXDR(
              response.blob(packet, rejected.transactionResult),
            ),
          }
          : {}),
      };
    });
  const all = [
    ...classic,
    ...soroban.flat(2),
    ...deferred,
    ...rejected.map((r) => r.inputIndex),
  ];
  if (all.length !== length || new Set(all).size !== length) {
    throw new ERROR.BridgeFailure("Invalid native ledger candidate partition");
  }
  const resources = response.array(row.sorobanResources, "native resources")
    .map((v) => response.amount(v, "native resource"));
  if (resources.length !== 7) {
    throw new ERROR.BridgeFailure("Invalid native resource vector");
  }
  return {
    classic,
    soroban,
    deferred,
    rejected,
    classicBaseFee: response.amount(row.classicBaseFee, "Classic base fee"),
    sorobanBaseFee: response.amount(row.sorobanBaseFee, "Soroban base fee"),
    classicOperations: response.count(
      row.classicOperations,
      "Classic operations",
    ),
    classicBytes: response.count(row.classicBytes, "Classic bytes"),
    sorobanResources: resources,
  };
}

/** Validate the portable preview before any native commit is requested. @internal */
export function decodeLedgerPlan(
  packet: Packet,
  length: number,
): LedgerBatchPlan {
  return response.decodeResponse(() => {
    if (packet.meta.kind !== "native-ledger-plan") {
      throw new ERROR.BridgeFailure("Invalid native ledger preview kind");
    }
    const token = response.blob(packet, packet.meta.token);
    if (token.length !== 32) {
      throw new ERROR.BridgeFailure("Invalid native plan token");
    }
    return {
      token,
      sequence: response.count(packet.meta.sequence, "native ledger"),
      timestamp: clock(packet.meta.timestamp),
      selection: selection(packet, length),
      ...set(packet),
    };
  });
}

function changes(packet: Packet, value: unknown): xdr.LedgerEntryChange[] {
  return xdr.decodeArray(xdr.LedgerEntryChange, response.blob(packet, value));
}

function row(
  packet: Packet,
  value: unknown,
  inputIndex: number,
  transactionIndex: number,
  position?: { stage: number; cluster: number },
): LedgerBatchRow {
  const raw = response.object(value, "native ledger row");
  const market = position === undefined ? "classic" : "soroban";
  const transactionResult = xdr.TransactionResult.fromXDR(
    response.blob(packet, raw.transactionResult),
  );
  const transactionMeta = xdr.TransactionMeta.fromXDR(
    response.blob(packet, raw.transactionMeta),
  );
  const charged = response.amount(raw.charged, "native charge");
  const refunded = response.amount(raw.refunded, "native refund");
  const success = ["txSuccess", "txFeeBumpInnerSuccess"].includes(
    transactionResult.result.type,
  );
  if (
    raw.phase !== "applied" || raw.inputIndex !== inputIndex ||
    raw.transactionIndex !== transactionIndex || raw.market !== market ||
    raw.success !== success || transactionResult.feeCharged !== charged ||
    transactionMeta.type !== "v4"
  ) throw new ERROR.BridgeFailure("Inconsistent native ledger outcome");
  const common: Omit<LedgerBatchRow, "reservedFee" | "postFeeChanges"> = {
    inputIndex,
    transactionIndex,
    market,
    success,
    charged,
    refunded,
    bid: response.amount(raw.bid, "native inclusion bid"),
    resourceAllowance: response.amount(
      raw.resourceAllowance,
      "resource allowance",
    ),
    transactionResult,
    transactionMeta,
    feeChanges: changes(packet, raw.feeChanges),
  };
  return settlement(packet, raw, common, transactionMeta.value, position);
}

/** Validate market-specific settlement after shared result identity is established. */
function settlement(
  packet: Packet,
  raw: Record<string, unknown>,
  common: Omit<LedgerBatchRow, "reservedFee" | "postFeeChanges">,
  transactionMeta: xdr.TransactionMetaV4,
  position?: { stage: number; cluster: number },
): LedgerBatchRow {
  const { charged, refunded } = common;
  if (position === undefined) {
    if (refunded !== 0n || transactionMeta.sorobanMeta !== null) {
      throw new ERROR.BridgeFailure("Inconsistent Classic batch metadata");
    }
    return { ...common, reservedFee: charged, postFeeChanges: [] };
  }
  const reservedFee = response.amount(
    raw.reservedFee,
    "native fee reservation",
  );
  if (
    raw.stage !== position.stage || raw.cluster !== position.cluster ||
    reservedFee !== charged + refunded ||
    refunded > common.resourceAllowance ||
    transactionMeta.txChangesAfter.length !== 0
  ) throw new ERROR.BridgeFailure("Inconsistent native post-set settlement");
  return {
    ...common,
    ...position,
    reservedFee,
    postFeeChanges: changes(packet, raw.postFeeChanges),
    application: unpack(response.blob(packet, raw.application)),
  };
}

/** Preserve original inputs and full native metadata; replay remains Rust's authority. @internal */
export function decodeLedgerBatch(bytes: Uint8Array): LedgerBatchReceipt {
  return response.decodeResponse(() => {
    const packet = unpack(bytes);
    if (packet.meta.kind !== "native-ledger-batch") {
      throw new ERROR.BridgeFailure("Invalid native ledger batch kind");
    }
    const witness = unpack(response.blob(packet, packet.meta.witness));
    const context = response.object(
      witness.meta.ledgerBatch,
      "native ledger witness",
    );
    if (context.kind !== "native-ledger-batch-v1") {
      throw new ERROR.BridgeFailure("Invalid native ledger witness kind");
    }
    const envelopes = response.array(
      context.envelopes,
      "native original inputs",
    )
      .map((i) => xdr.TransactionEnvelope.fromXDR(response.blob(witness, i)));
    const selected = selection(packet, envelopes.length);
    const rawRows = response.array(packet.meta.rows, "native ledger rows");
    const positions = selected.soroban.flatMap((stage, s) =>
      stage.flatMap((cluster, c) =>
        cluster.map((inputIndex) => ({ inputIndex, stage: s, cluster: c }))
      )
    );
    if (rawRows.length !== selected.classic.length + positions.length) {
      throw new ERROR.BridgeFailure(
        "Native ledger row count differs from selection",
      );
    }
    const rows = selected.classic.map((input, i) =>
      row(packet, rawRows[i], input, i)
    );
    for (const position of positions) {
      rows.push(
        row(
          packet,
          rawRows[rows.length],
          position.inputIndex,
          rows.length,
          position,
        ),
      );
    }
    const feePoolDelta = response.amount(
      packet.meta.feePoolDelta,
      "native fee pool delta",
    );
    if (rows.reduce((sum, r) => sum + r.charged, 0n) !== feePoolDelta) {
      throw new ERROR.BridgeFailure(
        "Native fee pool differs from final charges",
      );
    }
    return {
      sequence: response.count(packet.meta.sequence, "native ledger"),
      timestamp: clock(packet.meta.timestamp),
      selection: selected,
      rows,
      envelopes,
      feePoolDelta,
      envelopeAuth: response.variant(packet.meta.envelopeAuth, [
        "enforce",
        "bypass",
      ], "envelope policy"),
      contractAuth: response.variant(packet.meta.contractAuth, [
        "enforce",
        "bypass",
      ], "contract policy"),
      packetBytes: new Uint8Array(bytes),
      ...set(packet),
    };
  });
}
