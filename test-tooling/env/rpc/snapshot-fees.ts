import { retainedSequenceMatches } from "@/env/transactions/validation.ts";
import { Address, xdr } from "stellar-sdk";
import { sorobanRoles } from "@/env/rpc/operation-authorization.ts";
import { b64 } from "@/env/engine/codec.ts";
import * as ERROR from "@/env/rpc/error.ts";
import {
  type SorobanTransaction,
  transactionBody,
} from "@/env/rpc/transaction.ts";

type AccountEntry = xdr.LedgerEntry & {
  data: Extract<xdr.LedgerEntryData, { type: "account" }>;
};
interface SourceChange {
  before: AccountEntry;
  after: AccountEntry;
}
interface FeeEvidence {
  result: xdr.TransactionResult;
  fees: xdr.SorobanTransactionMetaExtV1;
  allowance: bigint;
  fullFee: bigint;
  success: boolean;
}

/** Read the exact source-account state/update pair emitted by Rust settlement. */
function sourceChange(
  changes: readonly xdr.LedgerEntryChange[],
  source: string,
): SourceChange {
  if (
    changes.length !== 2 || changes[0].type !== "ledgerEntryState" ||
    changes[1].type !== "ledgerEntryUpdated"
  ) {
    throw new ERROR.INVALID_PARAMS(
      "Missing or malformed source-account fee changes",
    );
  }
  const before = changes[0].value;
  const after = changes[1].value;
  for (const entry of [before, after]) {
    if (
      entry.data.type !== "account" ||
      Address.fromScAddress(
          xdr.ScAddress.scAddressTypeAccount(entry.data.value.accountId),
        )
          .toString() !== source
    ) {
      throw new ERROR.INVALID_PARAMS(
        "Fee changes must affect the transaction source",
      );
    }
  }
  return { before: before as AccountEntry, after: after as AccountEntry };
}

/** Preserve captured liabilities/sponsorship; native application owns affordability. */
function supportedExtension(account: xdr.AccountEntry): boolean {
  const ext = account.ext;
  if (ext.type === "v0") return true;
  const v1 = ext.value;
  if (v1.liabilities.buying < 0n || v1.liabilities.selling < 0n) {
    return false;
  }
  if (v1.ext.type === "v0") return true;
  const v2 = v1.ext.value;
  return v2.signerSponsoringIDs.length === account.signers.length;
}

/** Included transactions set exact V3 clock fields, including ordinary failures. */
function consumedSequenceExtension(
  before: xdr.AccountEntry,
  ledger: number,
  timestamp: bigint,
): xdr.AccountEntryExt {
  if (!supportedExtension(before)) {
    throw new ERROR.INVALID_PARAMS(
      "Unsupported retained source-account extension",
    );
  }
  const v1 = before.ext.type === "v1" ? before.ext.value.toXdrObject() : {
    liabilities: { buying: 0n, selling: 0n },
    ext: { v: 0 as const },
  };
  const v2 = v1.ext.v === 2 ? v1.ext.v2 : {
    numSponsored: 0,
    numSponsoring: 0,
    signerSponsoringIDs: before.signers.map(() => null),
    ext: { v: 0 as const },
  };
  // Match native prepare_v3: promote only absent layers. Never reconstruct
  // captured sponsor counters, signer slots or liabilities as zero.
  return xdr.AccountEntryExt.fromXdrObject({
    v: 1,
    v1: {
      ...v1,
      ext: {
        v: 2,
        v2: {
          ...v2,
          ext: {
            v: 3,
            v3: { ext: { v: 0 }, seqLedger: ledger, seqTime: timestamp },
          },
        },
      },
    },
  });
}

/** Validate the exact debit extension; refunds preserve the consumed sequence metadata. */
function accountIdentity(
  change: SourceChange,
  ledger: number,
  timestamp?: bigint,
): void {
  const before = change.before.data.value;
  const after = change.after.data.value;
  const expected = xdr.AccountEntry.fromXdrObject({
    ...before.toXdrObject(),
    balance: after.balance,
    seqNum: after.seqNum,
    ext: (timestamp === undefined
      ? before.ext
      : consumedSequenceExtension(before, ledger, timestamp)).toXdrObject(),
  });
  if (
    b64(expected.toXDR()) !== b64(after.toXDR()) ||
    b64(change.before.ext.toXDR()) !== b64(change.after.ext.toXDR()) ||
    change.after.lastModifiedLedgerSeq !== ledger
  ) {
    throw new ERROR.INVALID_PARAMS(
      "Fee settlement changed unrelated account fields or sequence metadata",
    );
  }
}

/** Cross-check stored sums and bounds; this does not calculate any protocol fee rate. */
function feeBounds(
  { result, fees, allowance, fullFee, success }: FeeEvidence,
  reservation: SourceChange,
): { refund: bigint; requestedRefund: bigint } {
  const nonRefundable = fees.totalNonRefundableResourceFeeCharged;
  const refundable = fees.totalRefundableResourceFeeCharged;
  const rent = fees.rentFeeCharged;
  const resource = nonRefundable + refundable;
  if (
    nonRefundable < 0n || refundable < 0n || rent < 0n ||
    rent > refundable || resource > allowance ||
    result.feeCharged < resource || result.feeCharged > fullFee
  ) {
    throw new ERROR.INVALID_PARAMS(
      "Inconsistent retained resource-fee amounts",
    );
  }
  if (!success && refundable !== 0n) {
    throw new ERROR.INVALID_PARAMS(
      "Failed operation retained refundable consumption",
    );
  }
  const reserved = reservation.before.data.value.balance -
    reservation.after.data.value.balance;
  const inclusion = reserved - allowance;
  if (inclusion < 0n || inclusion > fullFee - allowance) {
    throw new ERROR.INVALID_PARAMS(
      "Retained inclusion charge exceeds the submitted bid",
    );
  }
  const refund = reserved - result.feeCharged;
  const requestedRefund = allowance - resource;
  if (refund < 0n || refund > requestedRefund) {
    throw new ERROR.INVALID_PARAMS(
      "Retained refund disagrees with the reserved fee and charged result",
    );
  }
  return { refund, requestedRefund };
}

/** Follow the payer through real operation metadata before validating its refund. */
function operationPayer(
  meta: xdr.TransactionMetaV4,
  source: string,
  reserved: AccountEntry,
  ledger: number,
): AccountEntry {
  let current = reserved;
  for (const operation of meta.operations) {
    const changes = operation.changes.filter((change) => {
      const data = change.type === "ledgerEntryRemoved"
        ? change.value
        : change.value.data;
      return data.type === "account" && Address.fromScAddress(
            xdr.ScAddress.scAddressTypeAccount(data.value.accountId),
          ).toString() === source;
    });
    if (changes.length === 0) continue;
    const change = sourceChange(changes, source);
    if (
      b64(change.before.toXDR()) !== b64(current.toXDR()) ||
      change.after.data.value.seqNum !== current.data.value.seqNum ||
      change.after.data.value.balance < 0n ||
      change.after.lastModifiedLedgerSeq !== ledger
    ) {
      throw new ERROR.INVALID_PARAMS(
        "Operation payer changes disagree with the reserved account state",
      );
    }
    current = change.after;
  }
  return current;
}

/** Check refund duplication and exact sequence/balance conservation in retained source entries. */
function refundChange(
  meta: xdr.TransactionMetaV4,
  source: string,
  reserved: AccountEntry,
  refund: bigint,
  requestedRefund: bigint,
  ledger: number,
): void {
  if (refund !== requestedRefund) {
    const account = reserved.data.value;
    const buying = account.ext.type === "v1"
      ? account.ext.value.liabilities.buying
      : 0n;
    const capacity = (1n << 63n) - 1n - account.balance - buying;
    // Refusal is all-or-nothing and must follow the actual post-operation
    // payer. Native replay still authenticates the entire account/fee chain.
    if (
      refund !== 0n || buying < 0n || requestedRefund <= capacity
    ) {
      throw new ERROR.INVALID_PARAMS(
        "Retained refund refusal lacks receive-capacity evidence",
      );
    }
  }
  if (refund === 0n) {
    if (meta.txChangesAfter.length !== 0) {
      throw new ERROR.INVALID_PARAMS(
        "Zero refund retained an account mutation",
      );
    }
    return;
  }
  const change = sourceChange(meta.txChangesAfter, source);
  accountIdentity(change, ledger);
  if (
    b64(change.before.toXDR()) !== b64(reserved.toXDR()) ||
    change.after.data.value.seqNum !== reserved.data.value.seqNum ||
    change.after.data.value.balance !== reserved.data.value.balance + refund
  ) {
    throw new ERROR.INVALID_PARAMS(
      "Retained refund disagrees with source-account changes",
    );
  }
}

/** Decode declared resource-fee evidence before checking its conservation. */
function declaredFeeMetadata(
  meta: xdr.TransactionMetaV4,
  inner: ReturnType<typeof transactionBody>,
): { allowance: bigint; fees: xdr.SorobanTransactionMetaExtV1 } {
  const ext = meta.sorobanMeta!.ext;
  const envelope = inner.toEnvelope();
  if (envelope.type !== "envelopeTypeTx") {
    throw new ERROR.INVALID_PARAMS(
      "Expected the original Soroban inner envelope",
    );
  }
  const data = envelope.value.tx.ext;
  if (ext.type !== "v1" || data.type !== "sorobanData") {
    throw new ERROR.INVALID_PARAMS(
      "Applied model metadata requires declared resource-fee data",
    );
  }
  return { allowance: data.value.resourceFee, fees: ext.value };
}

/** Validate source fee/sequence effects against authoritative result and Soroban metadata copies. */
export function validateFeeMetadata(
  result: xdr.TransactionResult,
  meta: xdr.TransactionMetaV4,
  tx: SorobanTransaction,
  ledger: number,
  timestamp: bigint,
  success: boolean,
  signerCleanup = false,
): void {
  const inner = transactionBody(tx);
  const { allowance, fees } = declaredFeeMetadata(meta, inner);
  const fullFee = BigInt(tx.fee);
  const evidence = { result, fees, allowance, fullFee, success };
  const { source, payer } = sorobanRoles(tx.toEnvelope());
  const distinct = payer !== source;
  if (signerCleanup) {
    cleanupFeeMetadata(
      meta,
      tx,
      ledger,
      evidence,
    );
    return;
  }
  if (meta.txChangesBefore.length !== (distinct ? 4 : 2)) {
    throw new ERROR.INVALID_PARAMS(
      "Unexpected payer/source account phase count",
    );
  }
  const before = sourceChange(meta.txChangesBefore.slice(0, 2), payer);
  accountIdentity(before, ledger, distinct ? undefined : timestamp);
  const { refund, requestedRefund } = feeBounds(evidence, before);
  const original = before.before.data.value;
  const reserved = before.after.data.value;
  if (
    original.balance < fullFee || reserved.balance < 0n ||
    reserved.seqNum !== (distinct ? original.seqNum : BigInt(inner.sequence))
  ) {
    throw new ERROR.INVALID_PARAMS(
      "Retained debit or sequence disagrees with the envelope",
    );
  }
  const sequence = distinct
    ? sourceChange(meta.txChangesBefore.slice(2), source)
    : before;
  sequenceChange(sequence, inner, ledger, timestamp);
  if (
    distinct &&
    sequence.before.data.value.balance !== sequence.after.data.value.balance
  ) {
    throw new ERROR.INVALID_PARAMS(
      "Inner transaction source was charged the outer payer's fee",
    );
  }
  const current = operationPayer(meta, payer, before.after, ledger);
  refundChange(meta, payer, current, refund, requestedRefund, ledger);
}

/** Structural conservation for v1 cleanup phases. Rust independently replays
 * every account field/removal and clock transition before publication/import;
 * this adapter does not choose signers or reproduce ledger-authority rules. */
function cleanupFeeMetadata(
  meta: xdr.TransactionMetaV4,
  tx: SorobanTransaction,
  ledger: number,
  evidence: FeeEvidence,
): void {
  const roles = sorobanRoles(tx.toEnvelope());
  const changes = meta.txChangesBefore;
  if (changes.length < 4 || changes.length > 14 || changes.length % 2 !== 0) {
    throw new ERROR.INVALID_PARAMS("Invalid native cleanup phase count");
  }
  const reservation = sourceChange(changes.slice(0, 2), roles.payer);
  accountIdentity(reservation, ledger);
  const { refund, requestedRefund } = feeBounds(
    evidence,
    reservation,
  );
  const { fullFee } = evidence;
  const original = reservation.before.data.value,
    reserved = reservation.after.data.value;
  if (
    original.balance < fullFee || reserved.balance < 0n ||
    reserved.seqNum !== original.seqNum
  ) {
    throw new ERROR.INVALID_PARAMS(
      "Native cleanup reservation disagrees with the envelope",
    );
  }
  const allowed = cleanupRelatedAccounts(
    changes,
    new Set(Object.values(roles)),
  );
  const { initial, current } = cleanupAccountChain(changes, allowed, ledger);
  const beforeSource = initial.get(roles.source),
    afterSource = current.get(roles.source);
  const payer = current.get(roles.payer), inner = transactionBody(tx);
  if (
    !beforeSource || !afterSource || !payer ||
    !retainedSequenceMatches(beforeSource.data.value.seqNum, inner) ||
    afterSource.data.value.seqNum !== BigInt(inner.sequence)
  ) {
    throw new ERROR.INVALID_PARAMS(
      "Native cleanup source sequence disagrees with the envelope",
    );
  }
  const afterOperation = operationPayer(meta, roles.payer, payer, ledger);
  refundChange(
    meta,
    roles.payer,
    afterOperation,
    refund,
    requestedRefund,
    ledger,
  );
}

/** Structural role/sponsor identity discovery; Native owns matching and cleanup. */
function cleanupRelatedAccounts(
  changes: readonly xdr.LedgerEntryChange[],
  roles: ReadonlySet<string>,
): ReadonlySet<string> {
  const allowed = new Set(roles);
  // Structural adapter only: permit captured signer sponsors named by original
  // role states. Native proof v2 still checks the exact matching keys, contexts,
  // counters and phase chain before publication or snapshot restoration.
  for (const change of changes) {
    if (
      change.type !== "ledgerEntryState" || change.value.data.type !== "account"
    ) continue;
    const account = change.value.data.value;
    const address = Address.fromScAddress(
      xdr.ScAddress.scAddressTypeAccount(account.accountId),
    ).toString();
    if (
      !roles.has(address) || account.ext.type !== "v1" ||
      account.ext.value.ext.type !== "v2"
    ) continue;
    for (const sponsor of account.ext.value.ext.value.signerSponsoringIDs) {
      if (sponsor !== null) {
        allowed.add(
          Address.fromScAddress(xdr.ScAddress.scAddressTypeAccount(sponsor))
            .toString(),
        );
      }
    }
  }
  return allowed;
}

/** Follow role/sponsor account states without selecting keys or deciding cleanup. */
function cleanupAccountChain(
  changes: readonly xdr.LedgerEntryChange[],
  allowed: ReadonlySet<string>,
  ledger: number,
): {
  initial: ReadonlyMap<string, AccountEntry>;
  current: ReadonlyMap<string, AccountEntry>;
} {
  const initial = new Map<string, AccountEntry>();
  const current = new Map<string, AccountEntry>();
  for (let n = 0; n < changes.length; n += 2) {
    const state = changes[n];
    if (
      state.type !== "ledgerEntryState" || state.value.data.type !== "account"
    ) {
      throw new ERROR.INVALID_PARAMS(
        "Native cleanup phase is not an account STATE",
      );
    }
    const address = Address.fromScAddress(
      xdr.ScAddress.scAddressTypeAccount(state.value.data.value.accountId),
    ).toString();
    if (!allowed.has(address)) {
      throw new ERROR.INVALID_PARAMS(
        "Native cleanup phase has an unrelated account",
      );
    }
    const phase = sourceChange(changes.slice(n, n + 2), address);
    const previous = current.get(address);
    if (
      (previous && b64(previous.toXDR()) !== b64(phase.before.toXDR())) ||
      phase.after.lastModifiedLedgerSeq !== ledger ||
      (n !== 0 &&
        phase.before.data.value.balance !== phase.after.data.value.balance)
    ) {
      throw new ERROR.INVALID_PARAMS(
        "Native cleanup phases contain a disconnected or charged transition",
      );
    }
    if (!initial.has(address)) initial.set(address, phase.before);
    current.set(address, phase.after);
  }
  return { initial, current };
}

/** Sequence consumption belongs to the signed inner source, including failure. */
function sequenceChange(
  change: SourceChange,
  tx: ReturnType<typeof transactionBody>,
  ledger: number,
  timestamp: bigint,
): void {
  accountIdentity(change, ledger, timestamp);
  if (
    !retainedSequenceMatches(change.before.data.value.seqNum, tx) ||
    change.after.data.value.seqNum !== BigInt(tx.sequence)
  ) {
    throw new ERROR.INVALID_PARAMS(
      "Retained inner source sequence disagrees with the original envelope",
    );
  }
}
