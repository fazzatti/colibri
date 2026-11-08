import { xdr } from "stellar-sdk";
import * as ERROR from "@/env/error.ts";
import * as response from "@/env/engine/response.ts";
import { hex, sha, unsigned } from "@/env/engine/codec.ts";
import { pack, unpack } from "@/env/engine/wire.ts";
import type { Packet } from "@/env/engine/packet.ts";
import type { OperationWorld } from "@/env/world/request.ts";
import type { CreationReceipt } from "@/env/accounts/transactions.ts";

/** Native-derived read-only preview; indices address the original stable input. @internal */
export interface CreationBatchPlan {
  token: Uint8Array;
  selected: number[];
  deferred: number[];
  rejected: number[];
  sequence: number;
  timestamp: bigint;
  componentBaseFee: bigint;
  usedOperations: number;
  usedBytes: number;
  transactionSet: xdr.GeneralizedTransactionSet;
  setHash: Uint8Array;
}

/** One complete native close and its shared replay proof. @internal */
export interface CreationBatchReceipt {
  sequence: number;
  timestamp: bigint;
  rows: { inputIndex: number; receipt: CreationReceipt }[];
  transactionSet: xdr.GeneralizedTransactionSet;
  setHash: Uint8Array;
  packetBytes: Uint8Array;
  /** Original candidate containers retained by Rust, including deferred/rejected inputs. */
  envelopes: xdr.TransactionEnvelope[];
}

function timestamp(value: unknown): bigint {
  if (typeof value !== "string" || !/^(0|[1-9]\d{0,19})$/.test(value)) {
    throw new ERROR.BridgeFailure("Invalid native batch timestamp");
  }
  const parsed = BigInt(value);
  if (parsed > 0xffffffffffffffffn) {
    throw new ERROR.BridgeFailure("Native batch timestamp exceeds uint64");
  }
  return parsed;
}

function nativeSet(packet: Packet) {
  const bytes = response.blob(packet, packet.meta.transactionSet);
  const transactionSet = xdr.GeneralizedTransactionSet.fromXDR(bytes);
  const setHash = response.blob(packet, packet.meta.setHash);
  if (setHash.length !== 32 || hex(setHash) !== hex(sha(bytes))) {
    throw new ERROR.BridgeFailure("Native batch set hash mismatch");
  }
  return { transactionSet, setHash };
}

/** Decode control shapes and exact XDR; Rust still decides validity, prices and effects. @internal */
export function decodeCreationBatch(bytes: Uint8Array): CreationBatchReceipt {
  return response.decodeResponse(() => {
    const packet = unpack(bytes);
    if (packet.meta.kind !== "classic-account-creation-batch") {
      throw new ERROR.BridgeFailure("Invalid native creation batch kind");
    }
    const witness = unpack(response.blob(packet, packet.meta.witness));
    const context = response.object(
      witness.meta.creationBatch,
      "native batch witness",
    );
    if (context.kind !== "native-creation-batch-v1") {
      throw new ERROR.BridgeFailure("Invalid native batch witness kind");
    }
    const envelopes = response.array(
      context.envelopes,
      "native batch input references",
    )
      .map((index) =>
        xdr.TransactionEnvelope.fromXDR(response.blob(witness, index))
      );
    const envelopeAuth = response.variant(packet.meta.envelopeAuth, [
      "enforce",
      "bypass",
    ], "envelope auth policy");
    const rows = response.array(packet.meta.rows, "native batch rows").map(
      (value) => {
        const row = response.object(value, "native batch row");
        const phase = response.variant(
          row.phase,
          ["applied", "rejected"],
          "Classic phase",
        );
        const transactionResult = xdr.TransactionResult.fromXDR(
          response.blob(packet, row.transactionResult),
        );
        const transactionMeta = row.transactionMeta === null
          ? undefined
          : xdr.TransactionMeta.fromXDR(
            response.blob(packet, row.transactionMeta),
          );
        const feeChanges = xdr.decodeArray(
          xdr.LedgerEntryChange,
          response.blob(packet, row.feeChanges),
        );
        const charged = response.amount(row.charged, "Classic batch charge");
        const success = ["txSuccess", "txFeeBumpInnerSuccess"].includes(
          transactionResult.result.type,
        );
        if (
          (phase === "applied") !== (transactionMeta !== undefined) ||
          row.success !== (phase === "applied" && success) ||
          charged !==
            (phase === "applied" ? transactionResult.feeCharged : 0n) ||
          (phase === "rejected" && feeChanges.length !== 0)
        ) {
          throw new ERROR.BridgeFailure("Inconsistent native batch outcome");
        }
        return {
          inputIndex: response.count(
            row.inputIndex,
            "native batch input index",
            envelopes.length - 1,
          ),
          receipt: {
            envelopeAuth,
            phase,
            success: row.success as boolean,
            transactionResult,
            transactionMeta,
            feeChanges,
            charged,
            diagnostics: response.list(
              { meta: row, blobs: packet.blobs },
              "diagnostics",
              (b) => xdr.DiagnosticEvent.fromXDR(b),
            ),
            packet,
          } satisfies CreationReceipt,
        };
      },
    );
    if (new Set(rows.map((row) => row.inputIndex)).size !== rows.length) {
      throw new ERROR.BridgeFailure("Duplicate native batch input index");
    }
    return {
      sequence: response.count(packet.meta.sequence, "batch ledger"),
      timestamp: timestamp(packet.meta.timestamp),
      rows,
      ...nativeSet(packet),
      packetBytes: new Uint8Array(bytes),
      envelopes,
    };
  });
}

/** Guarded native batch operations for a world with explicit planning context. @internal */
export function createAccountBatches(world: OperationWorld): AccountBatches {
  const requireCapability = () => {
    if (
      world.request({ op: "metadata" }).meta.classicPlanning !==
        "native-creation-batch-v1"
    ) {
      throw new ERROR.Unsupported(
        "Selected engine lacks native creation batch planning",
      );
    }
  };
  return {
    preview: async (
      envelopes: readonly xdr.TransactionEnvelope[],
      closingTime: bigint,
    ): Promise<CreationBatchPlan> =>
      await world.atomic(() =>
        response.decodeResponse(() => {
          requireCapability();
          const time = unsigned(
            closingTime,
            "batch closing time",
            0xffffffffffffffffn,
          );
          const packet = world.request({
            op: "plan_creation_batch",
            closingTime: time.toString(),
            localTime: Math.floor(Date.now() / 1000).toString(),
          }, envelopes.map((envelope) => new Uint8Array(envelope.toXDR())));
          if (packet.meta.kind !== "classic-account-creation-plan") {
            throw new ERROR.BridgeFailure("Invalid native batch preview kind");
          }
          const readIndices = (field: string) =>
            response.array(packet.meta[field], field)
              .map((value) =>
                response.count(value, field, envelopes.length - 1)
              );
          const selected = readIndices("selected"),
            deferred = readIndices("deferred"),
            rejected = readIndices("rejected");
          const all = [...selected, ...deferred, ...rejected];
          const token = response.blob(packet, packet.meta.token);
          if (
            all.length !== envelopes.length ||
            new Set(all).size !== envelopes.length || token.length !== 32
          ) {
            throw new ERROR.BridgeFailure(
              "Invalid native batch candidate partition or capability",
            );
          }
          return {
            token,
            selected,
            deferred,
            rejected,
            ...nativeSet(packet),
            sequence: response.count(packet.meta.sequence, "batch ledger"),
            timestamp: timestamp(packet.meta.timestamp),
            componentBaseFee: response.amount(
              packet.meta.componentBaseFee,
              "native component base fee",
            ),
            usedOperations: response.count(
              packet.meta.usedOperations,
              "native used operations",
            ),
            usedBytes: response.count(
              packet.meta.usedBytes,
              "native used bytes",
            ),
          };
        })
      ),
    commit: async (token: Uint8Array): Promise<CreationBatchReceipt> =>
      await world.committed(() => {
        requireCapability();
        const packet = world.request({ op: "apply_creation_batch" }, [
          new Uint8Array(token),
        ]);
        return decodeCreationBatch(pack(packet.meta, packet.blobs));
      }),
    verify: async (bytes: Uint8Array): Promise<boolean> =>
      await world.atomic(() => {
        requireCapability();
        const packet = world.request({ op: "verify_creation_batch" }, [
          new Uint8Array(bytes),
        ]);
        if (typeof packet.meta.verified !== "boolean") {
          throw new ERROR.BridgeFailure("Invalid native batch replay decision");
        }
        return packet.meta.verified;
      }),
  };
}

/** Native batch adapter contract; no caller-selected fee argument is exposed. @internal */
export interface AccountBatches {
  /** Derive an immutable native plan from the original candidate envelopes. */
  preview(
    envelopes: readonly xdr.TransactionEnvelope[],
    closingTime: bigint,
  ): Promise<CreationBatchPlan>;
  /** Commit the one-use native plan capability without a caller-selected price. */
  commit(token: Uint8Array): Promise<CreationBatchReceipt>;
  /** Recompute the complete retained packet without mutating the live world. */
  verify(bytes: Uint8Array): Promise<boolean>;
}
