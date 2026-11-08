import { decodeLedgerBatch } from "@/env/ledger/receipt.ts";
import {
  ledgerBatchAccounts,
  ledgerBatchPhases,
} from "@/env/rpc/ledger-batch.ts";
import { Address, xdr } from "stellar-sdk";
import { b64, hex, sha, unb64 } from "@/env/engine/codec.ts";
import type {
  AccountCommit,
  AccountHistory,
  AccountTransactionKind,
} from "@/env/world/account-history.ts";
import type { RpcHostPort } from "@/env/world/port.ts";
import {
  distinctOperationSource,
  sorobanRoles,
} from "@/env/rpc/operation-authorization.ts";
import type {
  ModelLedger,
  ModelTransaction,
  RpcSnapshot,
} from "@/env/rpc/types.ts";
import * as ERROR from "@/env/rpc/error.ts";

interface Binding {
  kind: AccountTransactionKind;
  ledger: ModelLedger;
  rows: ModelTransaction[];
}

function invalid(message: string): never {
  throw new ERROR.INVALID_SNAPSHOT(message);
}

function metadata(row: ModelTransaction): xdr.TransactionMetaV4 {
  const decoded = xdr.TransactionMeta.fromXDR(row.resultMetaXdr, "base64");
  if (decoded.type !== "v4") invalid("Account history requires v4 metadata");
  return decoded.value;
}

function classic(row: ModelTransaction): boolean {
  return row.classicReplay !== undefined || row.classicBatch !== undefined;
}

function fees(row: ModelTransaction): xdr.LedgerEntryChange[] {
  const encoded = row.classicReplay?.feeChanges ?? row.classicBatch?.feeChanges;
  if (encoded === undefined) invalid("Missing native account fee phase");
  return xdr.decodeArray(xdr.LedgerEntryChange, unb64(encoded));
}

function phases(binding: Binding): xdr.LedgerEntryChange[][] {
  if (binding.kind === "ledger-batch") {
    return ledgerBatchPhases(
      decodeLedgerBatch(unb64(binding.ledger.ledgerBatch!)),
    );
  }
  const result = binding.kind === "classic-batch" ? binding.rows.map(fees) : [];
  for (const row of binding.rows) {
    if (binding.kind === "classic") result.push(fees(row));
    const meta = metadata(row);
    result.push(
      meta.txChangesBefore,
      ...meta.operations.map((op) => op.changes),
      meta.txChangesAfter,
    );
  }
  return result;
}

function accountName(id: xdr.AccountId): string {
  return Address.fromScAddress(xdr.ScAddress.scAddressTypeAccount(id))
    .toString();
}

function accountChange(
  change: xdr.LedgerEntryChange,
): { name: string; value: string | null } | undefined {
  if (change.type === "ledgerEntryRemoved") {
    return change.value.type === "account"
      ? { name: accountName(change.value.value.accountId), value: null }
      : undefined;
  }
  return change.value.data.type === "account"
    ? {
      name: accountName(change.value.data.value.accountId),
      value: b64(change.value.toXDR()),
    }
    : undefined;
}

interface PhaseAccount {
  name: string;
  value: string | null;
}

function checkPhaseState(
  pending: Set<string>,
  item: PhaseAccount,
  before: string | null,
): void {
  if (pending.has(item.name) || before !== item.value || before === null) {
    invalid("Account phase STATE disagrees with its predecessor");
  }
  pending.add(item.name);
}

/** Validate an account mutation only after its matching predecessor has been consumed. */
function checkPhaseMutation(
  change: xdr.LedgerEntryChange,
  pending: Set<string>,
  item: PhaseAccount,
  before: string | null,
  ledger: number,
): void {
  if (change.type === "ledgerEntryCreated") {
    if (pending.has(item.name) || before !== null) {
      invalid("Account phase fabricated a creation");
    }
  } else if (
    change.type === "ledgerEntryUpdated" || change.type === "ledgerEntryRemoved"
  ) {
    if (!pending.delete(item.name)) {
      invalid("Account phase update lacks its original STATE");
    }
  } else invalid("An account cannot be restored from a Soroban archive");
  if (
    change.type !== "ledgerEntryRemoved" &&
    change.value.lastModifiedLedgerSeq !== ledger
  ) {
    invalid("Account phase has an inconsistent modification ledger");
  }
}

/** Follow exact STATE/change pairs, including sequential native outer/inner fee-bump phases. */
function applyPhase(
  current: Map<string, string | null>,
  changes: xdr.LedgerEntryChange[],
  ledger: number,
): void {
  const pending = new Set<string>();
  for (const change of changes) {
    const item = accountChange(change);
    if (!item) continue;
    if (!current.has(item.name)) {
      invalid("Account phase has no native state anchor");
    }
    const before = current.get(item.name) ?? null;
    if (change.type === "ledgerEntryState") {
      checkPhaseState(pending, item, before);
    } else {
      checkPhaseMutation(change, pending, item, before, ledger);
      current.set(item.name, item.value);
    }
  }
  if (pending.size) invalid("Account phase contains an unpaired STATE");
}

function bindingIndex(
  snapshot: RpcSnapshot,
  history: AccountHistory,
): Map<number, Binding> {
  const result = new Map<number, Binding>();
  let previous = history.base;
  const add = (id: number | undefined, binding: Binding) => {
    if (
      !Number.isSafeInteger(id) || id === undefined || id <= previous ||
      id > history.head
    ) invalid("Missing, duplicate or out-of-order account commit binding");
    result.set(id, binding);
    previous = id;
  };
  for (const ledger of snapshot.ledgers) {
    if (
      ledger.creationBatch !== undefined || ledger.ledgerBatch !== undefined
    ) {
      if (ledger.transactions.some((row) => row.accountCommit !== undefined)) {
        invalid(
          "A shared native batch cannot contain per-row account bindings",
        );
      }
      if (ledger.transactions.length) {
        add(ledger.accountCommit, {
          kind: ledger.ledgerBatch === undefined
            ? "classic-batch"
            : "ledger-batch",
          ledger,
          rows: ledger.transactions,
        });
      } else if (ledger.accountCommit !== undefined) {
        invalid("Empty native batch has an account commit binding");
      }
      continue;
    }
    if (ledger.accountCommit !== undefined) {
      invalid("Non-batch ledger has a shared account binding");
    }
    for (const row of ledger.transactions) {
      const applied = classic(row) || metadata(row).sorobanMeta !== null;
      if (applied) {
        add(row.accountCommit, {
          kind: classic(row) ? "classic" : "soroban",
          ledger,
          rows: [row],
        });
      } else if (row.accountCommit !== undefined) {
        invalid("Unapplied transaction has an account commit binding");
      }
    }
  }
  return result;
}

function proofAccounts(
  row: ModelTransaction,
): { payer: string; source: string; actor?: string } | undefined {
  if (classic(row) || metadata(row).sorobanMeta === null) return undefined;
  const envelope = xdr.TransactionEnvelope.fromXDR(row.envelopeXdr, "base64");
  const roles = sorobanRoles(envelope);
  return {
    payer: roles.payer,
    source: roles.source,
    actor: distinctOperationSource(envelope),
  };
}

function checkProofStates(
  row: ModelTransaction,
  current: Map<string, string | null>,
): void {
  const accounts = proofAccounts(row);
  if (!accounts) return;
  for (const name of new Set([accounts.payer, accounts.source])) {
    const states = metadata(row).txChangesBefore.filter((change) =>
      change.type === "ledgerEntryState" &&
      change.value.data.type === "account" &&
      accountName(change.value.data.value.accountId) === name
    );
    const state = states[0];
    if (
      (row.signerCleanup === 1 ? states.length === 0 : states.length !== 1) ||
      state.type !== "ledgerEntryState" ||
      !current.has(name) ||
      current.get(name) !== b64(state.value.toXDR())
    ) {
      invalid(
        "Payer/source authorization witness disagrees with native commit prestate",
      );
    }
  }
  if (accounts.actor !== undefined) {
    const context = row.operationAuthorization;
    if (
      !context || !current.has(accounts.actor) ||
      current.get(accounts.actor) !== context.prestate
    ) {
      invalid(
        "Operation authorization witness disagrees with native commit prestate",
      );
    }
  }
}

/** Collect account identities before reading native anchors; no phase may invent a new anchor. */
function referencedAccounts(
  history: AccountHistory,
  bindings: Map<number, Binding>,
): Set<string> {
  const names = new Set(
    history.commits.flatMap((commit) =>
      commit.changes.map((change) => change.address)
    ),
  );
  for (const binding of bindings.values()) {
    if (binding.kind === "ledger-batch") {
      for (
        const name of ledgerBatchAccounts(unb64(binding.ledger.ledgerBatch!))
          .keys()
      ) names.add(name);
    }
    for (const phase of phases(binding)) {
      for (const change of phase) {
        const item = accountChange(change);
        if (item) names.add(item.name);
      }
    }
    for (const row of binding.rows) {
      const accounts = proofAccounts(row);
      if (accounts) {
        names.add(accounts.payer);
        names.add(accounts.source);
        if (accounts.actor !== undefined) names.add(accounts.actor);
      }
    }
  }
  return names;
}

async function nativeAnchors(
  names: Set<string>,
  world: RpcHostPort,
): Promise<Map<string, string | null>> {
  const current = new Map<string, string | null>();
  for (const name of names) {
    const entry = await world.accounts.get(name);
    if (entry && entry.data.type !== "account") {
      invalid("Native account anchor is not an account");
    }
    current.set(name, entry ? b64(entry.toXDR()) : null);
  }
  return current;
}

/** Rewind the exact native diff without changing the retained source objects. */
function precedingState(
  current: Map<string, string | null>,
  commit: AccountCommit,
): Map<string, string | null> {
  const before = new Map(current);
  for (const change of commit.changes) {
    if ((current.get(change.address) ?? null) !== change.after) {
      invalid("Native account history has a disconnected transition");
    }
    before.set(change.address, change.before);
  }
  return before;
}

/** Match the owning adapter's original applied bytes, including signatures.
 * Legacy non-V2 records retain their prior contract. V2 never had a qualified
 * legacy history representation, so missing identity must fail closed. */
function checkEnvelopeIdentity(commit: AccountCommit, binding: Binding): void {
  if (binding.kind === "ledger-batch") {
    if (
      commit.envelopeSha256 !== undefined ||
      commit.batchSha256 !== hex(sha(unb64(binding.ledger.ledgerBatch!)))
    ) {
      invalid(
        "Retained mixed batch disagrees with original account commit identity",
      );
    }
    return;
  }
  if (commit.batchSha256 !== undefined) {
    invalid("Non-mixed commit contains batch identity");
  }
  if (commit.envelopeSha256 !== undefined) {
    if (
      binding.kind === "classic-batch" || binding.rows.length !== 1 ||
      hex(sha(unb64(binding.rows[0].envelopeXdr))) !== commit.envelopeSha256
    ) {
      invalid(
        "Retained envelope disagrees with original account commit identity",
      );
    }
    return;
  }
  if (binding.kind === "soroban") {
    const envelope = xdr.TransactionEnvelope.fromXDR(
      binding.rows[0].envelopeXdr,
      "base64",
    );
    if (
      envelope.type === "envelopeTypeTxFeeBump" ||
      (envelope.type === "envelopeTypeTx" &&
        envelope.value.tx.cond.type === "precondV2")
    ) {
      invalid(
        "Retained Soroban V2 history requires original envelope identity",
      );
    }
  }
}

/** Validate the receipt's semantic phases against this one native before/after transition. */
function checkBoundCommit(
  commit: AccountCommit,
  binding: Binding | undefined,
  before: Map<string, string | null>,
  current: Map<string, string | null>,
  names: Set<string>,
): void {
  if (
    !binding || commit.kind !== `rpc-${binding.kind}` ||
    commit.sequence !== binding.ledger.sequence
  ) {
    invalid("RPC receipt does not match its native account commit");
  }
  checkEnvelopeIdentity(commit, binding);
  const result = new Map(before);
  if (binding.kind === "ledger-batch") {
    const witness = ledgerBatchAccounts(unb64(binding.ledger.ledgerBatch!));
    for (const name of names) {
      if ((witness.get(name) ?? null) !== (before.get(name) ?? null)) {
        invalid(
          "Native mixed-batch authorization world disagrees with account history prestate",
        );
      }
    }
  } else {
    for (const row of binding.rows) checkProofStates(row, result);
  }
  for (const phase of phases(binding)) {
    applyPhase(result, phase, binding.ledger.sequence);
  }
  for (const name of names) {
    if ((result.get(name) ?? null) !== (current.get(name) ?? null)) {
      invalid(
        "Retained fee/operation/refund phases disagree with the native account commit",
      );
    }
  }
}

/**
 * Bind every retained RPC phase and proof checkpoint to actual native account
 * commits. Direct fixture/host changes remain explicit parts of the same suffix.
 * The logical snapshot is not an independently authenticated ledger certificate.
 */
export async function verifyAccountBindings(
  snapshot: RpcSnapshot,
  world: RpcHostPort,
): Promise<void> {
  const history = world.accountHistory?.read();
  if (!history) invalid("RPC snapshot lacks native account history");
  const bindings = bindingIndex(snapshot, history),
    names = referencedAccounts(history, bindings);
  let current = await nativeAnchors(names, world);
  for (const commit of [...history.commits].reverse()) {
    const before = precedingState(current, commit),
      binding = bindings.get(commit.id);
    if (commit.kind.startsWith("rpc-")) {
      checkBoundCommit(commit, binding, before, current, names);
      bindings.delete(commit.id);
    } else if (binding) {
      invalid("RPC receipt is bound to a direct account commit");
    }
    current = before;
  }
  if (bindings.size) {
    invalid("RPC receipt references discarded native account history");
  }
}
