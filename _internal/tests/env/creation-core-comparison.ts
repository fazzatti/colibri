/** Original extended Core observations through the normal public Env API.
 * The corpus must be sealed and pinned by its caller. This helper neither
 * generates expected results nor substitutes fixture transactions or actors.
 */
import { assert, assertEquals, assertThrows } from "@std/assert";
import { stub } from "@std/testing/mock";
import { TransactionBuilder, xdr } from "stellar-sdk";
import type { Env } from "@colibri/test-tooling/env";
import { hex, sha, unb64 } from "colibri-env-internal/engine/codec.ts";
import { createAccountEnv } from "colibri-internal/tests/env/account-world.ts";
import {
  coreBytes,
  coreChangeGroups,
  coreMetadata,
} from "colibri-internal/tests/env/core-comparison.ts";
import {
  type CreationMatrixCase,
  creationMatrixCases,
  creationMatrixNetwork,
} from "colibri-internal/tests/env/creation-matrix.ts";

interface Entry {
  keyHex: string;
  entryHex: string;
}

/** An unchanged row emitted by the actual-Core extended creation producer. */
export interface CreationCoreObservation {
  protocol: number;
  name: string;
  configuration: CreationMatrixCase;
  admitted: boolean;
  baseFee: number;
  baseReserve: number;
  networkIdHex: string;
  admission: { ledger: number; timestamp: string; headerHex: string };
  closedLedger: {
    ledger: number;
    timestamp: string;
    headerHex: string;
    fullMetadataHex?: string;
  } | null;
  keysHex: string[];
  beforeTransaction: Entry[];
  after: Entry[];
  envelopeHex: string;
  transactionResultHex: string | null;
  transactionMetaHex: string | null;
  feeProcessingHex: string[];
  lookupStatus?: string;
  processingCount?: number;
}

function checkObservation(row: CreationCoreObservation) {
  const declared = creationMatrixCases.find((cell) => cell.name === row.name);
  assert(declared, row.name);
  assertEquals(row.configuration, declared, row.name);
  assertEquals(row.admitted, declared.expected.admitted, row.name);
  assertEquals(row.baseFee, declared.baseFee, row.name);
  assertEquals(row.baseReserve, declared.baseReserve, row.name);
  assertEquals(
    row.networkIdHex,
    hex(sha(new TextEncoder().encode(creationMatrixNetwork))),
    row.name,
  );
  assertEquals(new Set(row.keysHex).size, row.keysHex.length, row.name);
  assert(row.transactionResultHex !== null, row.name);
  // These cells explicitly have room for their original transaction. The
  // separate capacity100/101-resource control is not an application witness.
  assertEquals(row.transactionMetaHex !== null, row.admitted, row.name);
  assertEquals(row.closedLedger !== null, row.admitted, row.name);
  const header = xdr.LedgerHeader.fromXDR(coreBytes(row.admission.headerHex));
  assertEquals(header.ledgerSeq, row.admission.ledger, row.name);
  assertEquals(header.scpValue.closeTime, BigInt(row.admission.timestamp));
  assertEquals(header.baseFee, row.baseFee, row.name);
  assertEquals(header.baseReserve, row.baseReserve, row.name);
  if (row.admitted) {
    assert(row.closedLedger !== null, row.name);
    const closed = xdr.LedgerHeader.fromXDR(
      coreBytes(row.closedLedger.headerHex),
    );
    assertEquals(closed.ledgerSeq, row.admission.ledger + 1, row.name);
    assertEquals(closed.ledgerSeq, row.closedLedger.ledger, row.name);
    assertEquals(closed.scpValue.closeTime, BigInt(row.closedLedger.timestamp));
    assertEquals(closed.baseFee, row.baseFee, row.name);
    assertEquals(closed.baseReserve, row.baseReserve, row.name);
    const count = declared.sponsored ? 3 : declared.count;
    const container = declared.role === "fee-bump" ||
      declared.role === "fee-bump-source";
    assert(header.maxTxSetSize >= count + Number(container), row.name);
    if (row.processingCount !== undefined) {
      assertEquals(row.processingCount, 1, row.name);
    }
  } else {
    assertEquals(row.after, row.beforeTransaction, row.name);
    assertEquals(row.feeProcessingHex, [], row.name);
  }
}

async function checkEntries(
  env: Env,
  row: CreationCoreObservation,
  entries: readonly Entry[],
) {
  const expected = new Map(
    entries.map((entry) => [entry.keyHex, entry.entryHex]),
  );
  assertEquals(expected.size, entries.length, row.name);
  for (const entry of entries) {
    assert(row.keysHex.includes(entry.keyHex), row.name);
    const native = xdr.LedgerEntry.fromXDR(coreBytes(entry.entryHex));
    assert(native.data.type === "account", row.name);
    assertEquals(
      xdr.LedgerKey.account(
        new xdr.LedgerKeyAccount({ accountId: native.data.value.accountId }),
      ).toXDR("hex"),
      entry.keyHex,
      row.name,
    );
  }
  // Include keys absent from both maps, so a leaked/partially-created account
  // cannot disappear from the comparison just because Core has no entry.
  const actual = await env.storage.inspect(
    row.keysHex.map((key) => xdr.LedgerKey.fromXDR(coreBytes(key))),
  );
  assertEquals(
    actual.map((entry) =>
      entry.state === "missing" ? undefined : entry.entry.toXDR("hex")
    ),
    row.keysHex.map((key) => expected.get(key)),
    row.name,
  );
}

async function setup(env: Env, row: CreationCoreObservation) {
  assertEquals(env.profile.protocol, row.protocol, row.name);
  assertEquals(env.auth.envelope, "enforce", row.name);
  assertEquals(env.auth.contract, "enforce", row.name);
  await env.testing.ledger.set({
    sequence: row.admission.ledger,
    timestamp: BigInt(row.admission.timestamp),
  });
  await env.testing.network.configure({
    base_fee: BigInt(row.baseFee),
    base_reserve: BigInt(row.baseReserve),
  });
  for (const entry of row.beforeTransaction) {
    const native = xdr.LedgerEntry.fromXDR(coreBytes(entry.entryHex));
    const imported = await env.accounts.import(native);
    assertThrows(() => imported.account.signer());
    assertEquals(
      (await env.accounts.get(imported.address))?.toXDR(),
      native.toXDR(),
      row.name,
    );
  }
  await checkEntries(env, row, row.beforeTransaction);
}

async function checkIncluded(
  env: Env,
  row: CreationCoreObservation,
  hash: string,
) {
  assert(row.transactionResultHex !== null && row.transactionMetaHex !== null);
  const result = await env.rpc.server.getTransaction(hash);
  assert(result.status !== "NOT_FOUND", row.name);
  const expected = xdr.TransactionResult.fromXDR(
    coreBytes(row.transactionResultHex),
  );
  assertEquals(
    result.status,
    expected.result.type === "txSuccess" ||
      expected.result.type === "txFeeBumpInnerSuccess"
      ? "SUCCESS"
      : "FAILED",
    row.name,
  );
  assertEquals(result.envelopeXdr.toXDR("hex"), row.envelopeHex, row.name);
  assertEquals(result.resultXdr.toXDR(), expected.toXDR(), row.name);
  assertEquals(
    coreMetadata(result.resultMetaXdr),
    coreMetadata(
      xdr.TransactionMeta.fromXDR(coreBytes(row.transactionMetaHex)),
    ),
    row.name,
  );
  const rpc = await env.rpc.snapshot();
  assertEquals(rpc.ledgers.length, 1, row.name);
  assertEquals(rpc.ledgers[0].transactions.length, 1, row.name);
  const retained = rpc.ledgers[0].transactions[0].classicReplay;
  assert(retained, row.name);
  assertEquals(
    coreChangeGroups(
      xdr.decodeArray(xdr.LedgerEntryChange, unb64(retained.feeChanges)),
    ),
    coreChangeGroups(
      row.feeProcessingHex.map((change) =>
        xdr.LedgerEntryChange.fromXDR(coreBytes(change))
      ),
    ),
    row.name,
  );
}

/** Compare one uncongested cell, retaining original signatures and full native effects. */
export async function compareCreationCoreObservation(
  row: CreationCoreObservation,
): Promise<void> {
  checkObservation(row);
  let localTime = BigInt(row.admission.timestamp);
  using _clock = stub(Date, "now", () => Number(localTime) * 1000);
  const env = await createAccountEnv(row.name, {
    networkPassphrase: creationMatrixNetwork,
    enforceTimeout: true,
    rpc: { autoClose: false },
  });
  try {
    await setup(env, row);
    // Include the lazy controller in the pre-submission world so rejection
    // atomicity compares the same initialized public transport boundary.
    const server = env.rpc.server;
    const before = await env.snapshots.capture();
    const original = xdr.TransactionEnvelope.fromXDR(
      coreBytes(row.envelopeHex),
    );
    const transaction = TransactionBuilder.fromXDR(
      original,
      creationMatrixNetwork,
    );
    const sent = await server.sendTransaction(transaction);
    assertEquals(sent.hash, hex(transaction.hash()), row.name);
    assertEquals(sent.status, row.admitted ? "PENDING" : "ERROR", row.name);
    assertEquals(env.ledger.info().sequence, row.admission.ledger, row.name);
    await checkEntries(env, row, row.beforeTransaction);
    if (!row.admitted) {
      assert(sent.errorResult && row.transactionResultHex !== null, row.name);
      assertEquals(
        sent.errorResult.toXDR("hex"),
        row.transactionResultHex,
        row.name,
      );
      assertEquals(await env.snapshots.capture(), before, row.name);
    } else {
      assert(row.closedLedger !== null, row.name);
      assertEquals(
        (await env.rpc.server.getTransaction(sent.hash)).status,
        "NOT_FOUND",
        row.name,
      );
      const pending = await env.snapshots.capture();
      assertEquals(
        await env.snapshots.export(pending),
        pending.bytes,
        row.name,
      );
      await env.snapshots.restore(pending);
      assertEquals(await env.snapshots.capture(), pending, row.name);
      await checkEntries(env, row, row.beforeTransaction);
      localTime = BigInt(row.closedLedger.timestamp);
      const closed = await env.rpc.close({ timestamp: localTime });
      assertEquals(closed.ledger, row.closedLedger.ledger, row.name);
      assertEquals(closed.included, [sent.hash], row.name);
      assertEquals(closed.remaining, [], row.name);
      await checkIncluded(env, row, sent.hash);
    }
    await checkEntries(env, row, row.after);
    const after = await env.snapshots.capture();
    await env.snapshots.restore(after);
    assertEquals(await env.snapshots.capture(), after, row.name);
    await checkEntries(env, row, row.after);
  } finally {
    await env.dispose();
  }
}
