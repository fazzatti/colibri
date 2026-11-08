import assert from "node:assert/strict";
import { Keypair, xdr } from "stellar-sdk";
import {
  type CoreFixtureProducerOptions,
  type CoreFixtureResult,
  type CoreStateSnapshot,
  produceCoreAccountFixture,
} from "colibri-native-core-internal/index.ts";
import * as ERROR from "colibri-native-core-internal/error.ts";
import { FixtureCandidate } from "colibri-native-core-internal/fixture-candidate.ts";
import {
  fixtureConfiguration,
  fixtureLatest,
} from "colibri-native-core-internal/fixture-state.ts";
import { ledger } from "colibri-native-core-internal/metadata.ts";

/** Reusable real-Core account fixture check; the caller supplies a synthetic saved ledger. */
export async function verifyCoreAccountFixtureDefaults(
  previous: CoreStateSnapshot,
  source: xdr.AccountId,
  options: CoreFixtureProducerOptions,
) {
  const original = JSON.stringify(previous);
  const lastRecord = previous.recordsXdr.at(-1);
  assert(lastRecord, "the reference ledger must contain actual close metadata");
  const envelope = xdr.LedgerCloseMeta.fromXDR(
    lastRecord,
    "base64",
  );
  const initial = ledger(envelope);
  assert.equal(initial.protocolVersion, 29);
  assert(initial.sequence > 0, "zero must differ from the canonical default");
  const sourceKey = xdr.LedgerKey.account(
    new xdr.LedgerKeyAccount({ accountId: source }),
  );
  const cases = [
    { name: "omitted", seed: 220, sequence: undefined },
    { name: "explicit-zero", seed: 221, sequence: 0n },
    { name: "explicit-seven", seed: 222, sequence: 7n },
  ] as const;
  const accounts = cases.map((item) =>
    Keypair.fromRawEd25519Seed(new Uint8Array(32).fill(item.seed))
  );
  const keys = accounts.map((account) =>
    xdr.LedgerKey.account(
      new xdr.LedgerKeyAccount({ accountId: account.xdrAccountId() }),
    )
  );

  async function capture(
    snapshot: CoreFixtureResult["snapshot"],
    keys: xdr.LedgerKey[],
  ) {
    const config = snapshot.schema === "colibri.core.fixture-state/1"
      ? fixtureConfiguration(snapshot)
      : snapshot.checkpoint;
    const before = snapshot.schema === "colibri.core.fixture-state/1"
      ? fixtureLatest(snapshot)
      : initial;
    const candidate = await FixtureCandidate.create({
      previous: snapshot,
      config,
      before,
      envelope,
    }, {
      ...options,
      protocolVersion: 29,
      networkPassphrase: config.networkPassphrase,
      startupTimeoutMs: options.startupTimeoutMs ?? 10000,
      requestTimeoutMs: options.requestTimeoutMs ?? 5000,
    });
    try {
      return await candidate.capture(keys);
    } finally {
      await candidate.dispose();
    }
  }

  const baseline = await capture(previous, [sourceKey, ...keys]);
  const sourceEntry = baseline.entries[0].entry;
  assert(sourceEntry?.data.type === "account");
  assert(baseline.entries.slice(1).every((row) => row.entry === null));
  const rows = [];
  for (const [index, test] of cases.entries()) {
    const account = accounts[index];
    const result = await produceCoreAccountFixture(previous, {
      address: account.publicKey(),
      balanceStroops: 100_000_000n,
      ...(test.sequence === undefined ? {} : { sequence: test.sequence }),
    }, options);
    assert(result.success && result.changed);
    assert.equal(result.snapshot.schema, "colibri.core.fixture-state/1");
    assert.equal(JSON.stringify(previous), original);
    const persisted = await capture(result.snapshot, [keys[index], sourceKey]);
    assert.equal(persisted.sequence, baseline.sequence);
    assert.equal(persisted.timestamp, baseline.timestamp);
    assert.equal(persisted.networkPassphrase, baseline.networkPassphrase);
    const entry = persisted.entries[0].entry;
    assert(entry?.data.type === "account");
    const expectedSequence = test.sequence ?? (BigInt(initial.sequence) << 32n);
    assert.equal(entry.lastModifiedLedgerSeq, initial.sequence);
    assert.equal(entry.ext.type, "v0");
    assert.equal(
      entry.data.value.accountId.toXDR("base64"),
      account.xdrAccountId().toXDR("base64"),
    );
    assert.equal(entry.data.value.balance, 100_000_000n);
    assert.equal(entry.data.value.seqNum, expectedSequence);
    assert.equal(entry.data.value.numSubEntries, 0);
    assert.equal(entry.data.value.flags, 0);
    assert.deepEqual(entry.data.value.signers, []);
    assert.deepEqual(
      entry.data.value.thresholds.toBytes(),
      new Uint8Array([1, 0, 0, 0]),
    );
    assert.equal(entry.data.value.homeDomain.toStringStrict(), "");
    assert.equal(entry.data.value.inflationDest, null);
    assert.equal(entry.data.value.ext.type, "v0");
    const persistedSource = persisted.entries[1].entry;
    assert(persistedSource?.data.type === "account");
    assert.equal(persistedSource.toXDR("base64"), sourceEntry.toXDR("base64"));
    const encoded = JSON.stringify(result.snapshot);
    await assert.rejects(
      () =>
        produceCoreAccountFixture(result.snapshot, {
          address: account.publicKey(),
          balanceStroops: 999n,
        }, options),
      ERROR.INVALID_CONFIGURATION,
    );
    assert.equal(JSON.stringify(result.snapshot), encoded);
    rows.push({
      case: test.name,
      address: account.publicKey(),
      sequence: String(entry.data.value.seqNum),
      ledger: persisted.sequence,
      closeTime: String(persisted.timestamp),
      nativeEntryXdr: entry.toXDR("base64"),
      sourceEntryXdr: persistedSource.toXDR("base64"),
      sourceUnchanged: true,
      duplicateRejected: true,
    });
  }
  assert.notEqual(rows[0].sequence, rows[1].sequence);
  assert.equal(JSON.stringify(previous), original);
  return { protocol: 29, rows, parentUnchanged: true };
}
