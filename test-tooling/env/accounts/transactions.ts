import { FeeBumpTransaction, Transaction, xdr } from "stellar-sdk";
import * as ERROR from "@/env/error.ts";
import * as response from "@/env/engine/response.ts";
import type { Packet } from "@/env/engine/packet.ts";
import type { OperationWorld } from "@/env/world/request.ts";

/** @internal Exact native Classic outcome; no Soroban data or metering is invented. */
export interface CreationReceipt {
  envelopeAuth: "enforce" | "bypass";
  phase: "applied" | "rejected";
  success: boolean;
  transactionResult: xdr.TransactionResult;
  transactionMeta?: xdr.TransactionMeta;
  feeChanges: xdr.LedgerEntryChange[];
  charged: bigint;
  diagnostics: xdr.DiagnosticEvent[];
  replayWitness?: Uint8Array;
  packet: Packet;
}

/** @internal Classify creation/SetOptions containers only; Rust decides validity, proofs, fees and effects. */
export function creationTransaction(
  input: unknown,
  network: string,
): Transaction | FeeBumpTransaction | undefined {
  if (typeof input !== "string") return undefined;
  let envelope: xdr.TransactionEnvelope;
  try {
    envelope = xdr.TransactionEnvelope.fromXDR(input, "base64");
  } catch {
    return undefined;
  }
  // The SDK's decoded XDR union has exactly V0/V1/fee-bump arms. Unknown
  // discriminators fail fromXDR above; no second, unreachable arm check is needed.
  const operations = envelope.type === "envelopeTypeTxFeeBump"
    ? envelope.value.tx.innerTx.value.tx.operations
    : envelope.value.tx.operations;
  // A Soroban-first mixed container belongs to native Soroban validation,
  // never to Classic execution merely because it also contains SetOptions.
  // Classic-first mixed containers retain their explicit capability guard.
  const first = operations[0];
  if (
    first &&
    ["invokeHostFunction", "restoreFootprint", "extendFootprintTtl"].includes(
      first.body.type,
    )
  ) return undefined;
  if (
    operations.length !== 0 && !operations.some((o) =>
      [
        "createAccount",
        "setOptions",
        "beginSponsoringFutureReserves",
        "endSponsoringFutureReserves",
      ].includes(o.body.type)
    )
  ) return undefined;
  if (
    operations.some((o) =>
      ![
        "createAccount",
        "setOptions",
        "beginSponsoringFutureReserves",
        "endSponsoringFutureReserves",
      ].includes(o.body.type)
    )
  ) {
    throw new ERROR.Unsupported(
      "Public Classic ingress currently supports CreateAccount, SetOptions and their sponsorship operations",
    );
  }
  if (envelope.toXDR("base64") !== input) {
    throw new ERROR.InvalidArgument("Noncanonical transaction XDR");
  }
  return envelope.type === "envelopeTypeTxFeeBump"
    ? new FeeBumpTransaction(envelope, network)
    : new Transaction(envelope, network);
}

/** @internal Shared guarded binary ingress used by the normal RPC submission route. */
export function createAccountTransactions(
  world: OperationWorld,
): AccountTransactions {
  const request = (
    op: string,
    envelope: xdr.TransactionEnvelope,
    context?: "admission" | "collection",
  ) => {
    const metadata = world.request({ op: "metadata" });
    if (
      metadata.meta.classicTransactions !== "account-creation-v1" ||
      metadata.meta.classicPending !== "native-admission-v1"
    ) {
      throw new ERROR.Unsupported(
        "Selected engine lacks canonical account-creation transactions",
      );
    }
    const operations = envelope.type === "envelopeTypeTxFeeBump"
      ? envelope.value.tx.innerTx.value.tx.operations
      : envelope.value.tx.operations;
    if (
      operations.some((operation) => operation.body.type === "setOptions") &&
      metadata.meta.classicSetOptions !== "native-set-options-v1"
    ) {
      throw new ERROR.Unsupported(
        "Selected engine lacks canonical SetOptions transactions",
      );
    }
    return world.request({
      op,
      localTime: Math.floor(Date.now() / 1000).toString(),
      ...(context === undefined ? {} : { context }),
    }, [new Uint8Array(envelope.toXDR())]);
  };
  return {
    validate: async (
      envelope: xdr.TransactionEnvelope,
      context: "admission" | "collection" = "admission",
    ) =>
      await world.atomic(() =>
        response.decodeResponse(() => {
          const packet = request(
            "validate_creation_transaction",
            envelope,
            context,
          );
          if (
            packet.meta.kind !== "classic-account-creation" ||
            typeof packet.meta.accepted !== "boolean" ||
            typeof packet.meta.collectable !== "boolean" ||
            packet.meta.context !== context ||
            (packet.meta.collectable === true &&
              packet.meta.accepted !== true) ||
            packet.meta.charged !== "0"
          ) throw new ERROR.BridgeFailure("Invalid native Classic admission");
          const transactionResult = xdr.TransactionResult.fromXDR(
            response.blob(packet, packet.meta.transactionResult),
          );
          const admissionWitness = packet.meta.admissionWitness === null
            ? undefined
            : response.blob(packet, packet.meta.admissionWitness);
          if (
            (context === "admission" && packet.meta.accepted === true) !==
              (admissionWitness !== undefined)
          ) {
            throw new ERROR.BridgeFailure(
              "Inconsistent native Classic admission context",
            );
          }
          if (
            ["txSuccess", "txFeeBumpInnerSuccess"].includes(
              transactionResult.result.type,
            ) !== packet.meta.accepted
          ) {
            throw new ERROR.BridgeFailure(
              "Classic admission result disagrees with its status",
            );
          }
          return {
            envelopeAuth: response.variant(packet.meta.envelopeAuth, [
              "enforce",
              "bypass",
            ], "envelope auth policy"),
            accepted: packet.meta.accepted,
            admissionWitness,
            collectable: packet.meta.collectable,
            transactionResult,
            diagnostics: response.list(
              packet,
              "diagnostics",
              (b) => xdr.DiagnosticEvent.fromXDR(b),
            ),
            packet,
          };
        })
      ),
    apply: async (
      envelope: xdr.TransactionEnvelope,
    ): Promise<CreationReceipt> =>
      await world.committed(() =>
        response.decodeResponse(() => {
          const packet = request("apply_creation_transaction", envelope);
          if (
            packet.meta.kind !== "classic-account-creation" ||
            typeof packet.meta.success !== "boolean"
          ) throw new ERROR.BridgeFailure("Invalid native Classic application");
          const phase = response.variant(packet.meta.phase, [
            "applied",
            "rejected",
          ], "Classic phase");
          const transactionResult = xdr.TransactionResult.fromXDR(
            response.blob(packet, packet.meta.transactionResult),
          );
          const transactionMeta = packet.meta.transactionMeta === null
            ? undefined
            : xdr.TransactionMeta.fromXDR(
              response.blob(packet, packet.meta.transactionMeta),
            );
          const charged = response.amount(
            packet.meta.charged,
            "Classic charge",
          );
          const replayWitness = packet.meta.replayWitness === null
            ? undefined
            : response.blob(packet, packet.meta.replayWitness);
          const success = ["txSuccess", "txFeeBumpInnerSuccess"].includes(
            transactionResult.result.type,
          );
          if (
            (phase === "applied") !== (transactionMeta !== undefined) ||
            (phase === "applied") !== (replayWitness !== undefined) ||
            packet.meta.success !== (phase === "applied" && success) ||
            charged !==
              (phase === "applied" ? transactionResult.feeCharged : 0n)
          ) {
            throw new ERROR.BridgeFailure(
              "Inconsistent native Classic result/metadata/charge",
            );
          }
          const feeChanges = xdr.decodeArray(
            xdr.LedgerEntryChange,
            response.blob(packet, packet.meta.feeChanges),
          );
          if (phase === "rejected" && feeChanges.length !== 0) {
            throw new ERROR.BridgeFailure(
              "Rejected Classic transaction contains fee changes",
            );
          }
          return {
            envelopeAuth: response.variant(packet.meta.envelopeAuth, [
              "enforce",
              "bypass",
            ], "envelope auth policy"),
            phase,
            success: packet.meta.success,
            transactionResult,
            transactionMeta,
            charged,
            replayWitness,
            feeChanges,
            diagnostics: response.list(packet, "diagnostics", (b) =>
              xdr.DiagnosticEvent.fromXDR(b)),
            packet,
          };
        })
      ),
    verifyAdmission: async (
      envelope: xdr.TransactionEnvelope,
      witness: Uint8Array,
    ): Promise<boolean> =>
      await world.atomic(() => {
        const packet = world.request({ op: "verify_creation_admission" }, [
          new Uint8Array(envelope.toXDR()),
          witness,
        ]);
        if (typeof packet.meta.consistent !== "boolean") {
          throw new ERROR.BridgeFailure(
            "Invalid native pending admission decision",
          );
        }
        return packet.meta.consistent;
      }),
    verifyProof: async (envelope: xdr.TransactionEnvelope): Promise<boolean> =>
      await world.atomic(() => {
        const packet = world.request({ op: "verify_creation_proof" }, [
          new Uint8Array(envelope.toXDR()),
        ]);
        const policy = response.variant(packet.meta.envelopeAuth, [
          "enforce",
          "bypass",
        ], "envelope auth policy");
        const proof = response.variant(packet.meta.proof, [
          "verified",
          "bypassed",
          "rejected",
        ], "envelope proof");
        if (
          (proof === "verified" && policy !== "enforce") ||
          (proof === "bypassed" && policy !== "bypass")
        ) {
          throw new ERROR.BridgeFailure(
            "Invalid native Classic proof decision",
          );
        }
        return proof !== "rejected";
      }),
    verify: async (
      envelope: xdr.TransactionEnvelope,
      witness: Uint8Array,
      result: xdr.TransactionResult,
      metadata: xdr.TransactionMeta,
      feeChanges: Uint8Array,
    ): Promise<boolean> =>
      await world.atomic(() => {
        const packet = world.request({ op: "verify_creation_transaction" }, [
          new Uint8Array(envelope.toXDR()),
          witness,
          new Uint8Array(result.toXDR()),
          new Uint8Array(metadata.toXDR()),
          feeChanges,
        ]);
        if (typeof packet.meta.verified !== "boolean") {
          throw new ERROR.BridgeFailure(
            "Invalid native Classic replay decision",
          );
        }
        return packet.meta.verified;
      }),
  };
}

/** @internal Exact guarded native admission outcome. */
export interface CreationValidation {
  envelopeAuth: "enforce" | "bypass";
  accepted: boolean;
  admissionWitness: Uint8Array | undefined;
  collectable: boolean;
  transactionResult: xdr.TransactionResult;
  diagnostics: xdr.DiagnosticEvent[];
  packet: Packet;
}

/** @internal Native creation adapter contract for portable RPC ownership. */
export interface AccountTransactions {
  validate: (
    envelope: xdr.TransactionEnvelope,
    context?: "admission" | "collection",
  ) => Promise<CreationValidation>;
  apply: (envelope: xdr.TransactionEnvelope) => Promise<CreationReceipt>;
  verifyAdmission: (
    envelope: xdr.TransactionEnvelope,
    witness: Uint8Array,
  ) => Promise<boolean>;
  verifyProof: (envelope: xdr.TransactionEnvelope) => Promise<boolean>;
  verify: (
    envelope: xdr.TransactionEnvelope,
    witness: Uint8Array,
    result: xdr.TransactionResult,
    metadata: xdr.TransactionMeta,
    feeChanges: Uint8Array,
  ) => Promise<boolean>;
}
