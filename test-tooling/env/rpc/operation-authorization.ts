import { Address, StrKey, xdr } from "stellar-sdk";
import * as ERROR from "@/env/rpc/error.ts";
import * as validate from "@/env/rpc/validation.ts";

/** Versioned internal snapshot evidence; it is never part of RPC wire XDR. */
export interface OperationAuthorizationContext {
  version: 1;
  prestate: string | null;
}

/** Find a role's original account witness; cleanup may retain later phases too. */
export function retainedAuthorizationPrestate(
  changes: readonly xdr.LedgerEntryChange[],
  address: string,
  sequentialCleanup: boolean,
): xdr.LedgerEntry {
  const states = changes.filter((change) =>
    change.type === "ledgerEntryState" &&
    change.value.data.type === "account" &&
    Address.fromScAddress(
        xdr.ScAddress.scAddressTypeAccount(change.value.data.value.accountId),
      ).toString() === address
  );
  const state = states[0];
  if (
    (sequentialCleanup ? states.length === 0 : states.length !== 1) ||
    state.type !== "ledgerEntryState"
  ) {
    throw new ERROR.INVALID_SNAPSHOT("Missing retained authorization prestate");
  }
  return state.value;
}

function accountAddress(source: xdr.MuxedAccount): string {
  return StrKey.encodeEd25519PublicKey(
    source.type === "keyTypeEd25519"
      ? source.value.toBytes()
      : source.value.ed25519.toBytes(),
  );
}

/** Resolve account identities without rewriting either signed envelope. @internal */
export function sorobanRoles(
  envelope: xdr.TransactionEnvelope,
): { source: string; payer: string; actor: string } {
  const transaction = envelope.type === "envelopeTypeTxFeeBump"
    ? envelope.value.tx.innerTx.value.tx
    : envelope.type === "envelopeTypeTx"
    ? envelope.value.tx
    : undefined;
  if (transaction === undefined || transaction.operations.length !== 1) {
    throw new ERROR.INVALID_PARAMS("Expected one V1 Soroban operation");
  }
  const source = accountAddress(transaction.sourceAccount);
  return {
    source,
    payer: envelope.type === "envelopeTypeTxFeeBump"
      ? accountAddress(envelope.value.tx.feeSource)
      : source,
    actor: accountAddress(
      transaction.operations[0].sourceAccount ?? transaction.sourceAccount,
    ),
  };
}

/** Return the operation account only when it differs from the transaction source. */
export function distinctOperationSource(
  envelope: xdr.TransactionEnvelope,
): string | undefined {
  const roles = sorobanRoles(envelope);
  return roles.actor === roles.source ? undefined : roles.actor;
}

function contextFields(value: unknown): Record<string, unknown> {
  const context = validate.object(value, "operation authorization context");
  validate.fields(
    context,
    ["version", "prestate"],
    "operation authorization context",
  );
  if (context.version !== 1 || !Object.hasOwn(context, "prestate")) {
    throw new ERROR.INVALID_PARAMS(
      "Invalid operation authorization context version",
    );
  }
  return context;
}

function checkedPrestate(
  value: unknown,
  source: string,
  ledger: number,
): string {
  const encoded = validate.base64(
    value,
    "operation account prestate",
  );
  const entry = xdr.LedgerEntry.fromXDR(encoded, "base64");
  if (
    entry.toXDR("base64") !== encoded || entry.data.type !== "account" ||
    entry.lastModifiedLedgerSeq > ledger ||
    Address.fromScAddress(
        xdr.ScAddress.scAddressTypeAccount(entry.data.value.accountId),
      )
        .toString() !== source
  ) {
    throw new ERROR.INVALID_PARAMS(
      "Operation account prestate disagrees with the envelope",
    );
  }
  return encoded;
}

/** Validate the retained operation context without claiming historical provenance. */
export function validateOperationAuthorization(
  envelope: xdr.TransactionEnvelope,
  value: unknown,
  result: xdr.TransactionResult,
  ledger: number,
  applied: boolean,
): OperationAuthorizationContext | undefined {
  const source = distinctOperationSource(envelope);
  if (value === undefined) {
    if (applied && source !== undefined) {
      throw new ERROR.INVALID_PARAMS("Missing operation authorization context");
    }
    return undefined;
  }
  if (!applied || source === undefined) {
    throw new ERROR.INVALID_PARAMS(
      "Unexpected operation authorization context",
    );
  }
  const context = contextFields(value);
  const code = result.result.type === "txFeeBumpInnerFailed"
    ? result.result.value.result.result
    : result.result;
  const noAccount = code.type === "txFailed" && code.value.length === 1 &&
    code.value[0].type === "opNoAccount";
  if (context.prestate === null) {
    if (!noAccount) {
      throw new ERROR.INVALID_PARAMS(
        "Missing operation account disagrees with result",
      );
    }
    return { version: 1, prestate: null };
  }
  if (noAccount) {
    throw new ERROR.INVALID_PARAMS(
      "Present operation account disagrees with result",
    );
  }
  const encoded = checkedPrestate(context.prestate, source, ledger);
  return { version: 1, prestate: encoded };
}

/** Identify only account effects; unrelated ledger changes do not alter this witness. */
function changedAccount(change: xdr.LedgerEntryChange): string | undefined {
  if (change.type === "ledgerEntryRemoved") {
    return change.value.type === "account"
      ? change.value.value.accountId.toXDR("base64")
      : undefined;
  }
  return change.value.data.type === "account"
    ? change.value.data.value.accountId.toXDR("base64")
    : undefined;
}

function validAccountEffect(
  change: xdr.LedgerEntryChange,
  ledger: number,
): boolean {
  if (change.type === "ledgerEntryRemoved") return true;
  return change.type === "ledgerEntryUpdated" &&
    change.value.lastModifiedLedgerSeq === ledger;
}

/**
 * Connect an operation-account witness to any account mutation in that
 * operation's metadata. This checks one phase, not earlier or later history.
 */
export function validateOperationAccountEffects(
  context: OperationAuthorizationContext | undefined,
  changes: readonly xdr.LedgerEntryChange[],
  ledger: number,
  beforeChanges: readonly xdr.LedgerEntryChange[] = [],
  sequentialCleanup = false,
): void {
  if (!context || context.prestate === null) return;
  const before = xdr.LedgerEntry.fromXDR(context.prestate, "base64");
  if (before.data.type !== "account") {
    throw new ERROR.INVALID_PARAMS("Operation prestate is not an account");
  }
  const id = before.data.value.accountId.toXDR("base64");
  const expected = operationPrestate(
    context.prestate,
    id,
    beforeChanges,
    sequentialCleanup,
  );
  const accountChanges = changes.filter((change) =>
    changedAccount(change) === id
  );
  if (accountChanges.length === 0) return;
  const [state, next] = accountChanges;
  if (
    accountChanges.length !== 2 || state.type !== "ledgerEntryState" ||
    state.value.toXDR("base64") !== expected ||
    !validAccountEffect(next, ledger)
  ) {
    throw new ERROR.INVALID_PARAMS(
      "Operation account effects disagree with its authorization prestate",
    );
  }
}

/** Authorization precedes fee reservation, which may touch the operation payer. */
function operationPrestate(
  original: string,
  id: string,
  changes: readonly xdr.LedgerEntryChange[],
  sequentialCleanup: boolean,
): string {
  const matching = changes.filter((change) => changedAccount(change) === id);
  if (matching.length === 0) return original;
  if (
    matching.length % 2 !== 0 || (!sequentialCleanup && matching.length !== 2)
  ) {
    throw new ERROR.INVALID_PARAMS(
      "Operation authorization disagrees with its pre-application account phase",
    );
  }
  let current = original;
  for (let n = 0; n < matching.length; n += 2) {
    const state = matching[n], next = matching[n + 1];
    if (
      state.type !== "ledgerEntryState" || next.type !== "ledgerEntryUpdated" ||
      state.value.toXDR("base64") !== current
    ) {
      throw new ERROR.INVALID_PARAMS(
        "Operation authorization disagrees with its pre-application account phase",
      );
    }
    current = next.value.toXDR("base64");
  }
  return current;
}
