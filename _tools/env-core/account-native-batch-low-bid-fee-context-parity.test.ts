/** Compare low-bid noninclusion against independently produced actual-Core captures. */
import { assert, assertEquals } from "@std/assert";
import { Keypair, Transaction, TransactionBuilder, xdr } from "stellar-sdk";
import {
  type ClassicPlanningContext,
  createEngineProfile,
  Env,
} from "@colibri/test-tooling/env";
import { b64, hex, sha, unb64 } from "colibri-env-internal/engine/codec.ts";
import { decodeCreationBatch } from "colibri-env-internal/accounts/batches.ts";
import {
  coreBytes,
  coreChangeGroups,
  coreMetadata,
} from "colibri-internal/tests/env/core-comparison.ts";
import { recordColibriTests } from "colibri-internal/tests/recorder/suite.ts";

interface Ledger {
  id: string;
  sequence: number;
  closeTime: string | number;
  baseFee: number;
  maxTxSetSize: number;
  headerXdr: string;
  metadataXdr: string;
}
interface Cell {
  protocol: number;
  wrapped: boolean;
  bid: 100;
  original: string;
  competing: string;
  submitted: { hash: string; status: string };
  competingSubmitted: { hash: string; status: string };
  before: (string | null)[];
  after: (string | null)[];
  first: Ledger;
  second: Ledger;
  chargedFee: string;
  competingChargedFee: string;
  envelopeResubmitted: boolean;
}
interface Config {
  synthetic: boolean;
  protocol: 28 | 29;
  referenceDirectory: string;
  referenceProofSha256: string;
  profileManifest: string;
  profileWasm: string;
  outputPath: string;
}

const configPath = Deno.args[0];
assert(
  configPath,
  "explicit actual-Core reference and private current profile required",
);
const config = JSON.parse(await Deno.readTextFile(configPath)) as Config;
assertEquals(config.synthetic, true);
assert(config.protocol === 28 || config.protocol === 29);
const proofPath = config.referenceDirectory + "/post-run-verification.json";
const proofBytes = await Deno.readFile(proofPath);
assertEquals(hex(sha(proofBytes)), config.referenceProofSha256);
const proof = JSON.parse(new TextDecoder().decode(proofBytes)) as {
  status: string;
  evidenceSha256: Record<string, string>;
};
assertEquals(
  proof.status,
  "VERIFIED_FOUR_NATIVE_LOW_BID_FEE_UPGRADE_REFERENCES",
);
for (const [path, digest] of Object.entries(proof.evidenceSha256)) {
  assertEquals(hex(sha(await Deno.readFile(path))), digest, path);
}
const capturePath =
  `${config.referenceDirectory}/probe-p${config.protocol}.json`;
const captured = JSON.parse(await Deno.readTextFile(capturePath)) as {
  status: string;
  cells: Cell[];
};
assertEquals(captured.status, "PASS");
assertEquals(captured.cells.length, 2);
const observations =
  (await Deno.readTextFile(capturePath + ".observations.jsonl"))
    .trim().split("\n").map((line) =>
      JSON.parse(line) as { wrapped: boolean; phase: string; initial?: Ledger }
    );
const profile = createEngineProfile(
  JSON.parse(await Deno.readTextFile(config.profileManifest)),
  async () => b64(await Deno.readFile(config.profileWasm)),
);
assertEquals(profile.protocol, config.protocol);
const network = "Colibri isolated queued account fee-context comparison";
const key = (seed: number) =>
  Keypair.fromRawEd25519Seed(new Uint8Array(32).fill(seed));
const results: Record<string, unknown>[] = [];
const { describe, it, afterAll } = recordColibriTests(import.meta.url);

function nativeMeta(ledger: Ledger) {
  const meta = xdr.LedgerCloseMeta.fromXDR(ledger.metadataXdr, "base64");
  assert(meta.type === "v2");
  return meta.value;
}
function context(ledger: Ledger): ClassicPlanningContext {
  const header = xdr.LedgerHeader.fromXDR(ledger.headerXdr, "base64");
  assertEquals(header.ledgerVersion, config.protocol);
  assertEquals(header.ledgerSeq, ledger.sequence);
  assertEquals(header.maxTxSetSize, 2);
  assert(/^[0-9a-f]{64}$/.test(ledger.id));
  return {
    ledger_sequence: ledger.sequence,
    previous_hash: Array.from(coreBytes(ledger.id)),
    maximum_operations: header.maxTxSetSize,
    // Pinned Core Config::getClassicByteAllowance / Peer.h, no test override.
    maximum_bytes: 2 * 1024 * 1024,
    // Explicit fixture seed. Distinct rates and one selected tx per ledger do
    // not require, or prove, the node-local winner of an equal-rate tie.
    comparison_seed: Array(8).fill(0),
  };
}
function accountId(entry: xdr.LedgerEntry): string {
  assert(entry.data.type === "account");
  return entry.data.value.accountId.toXDR("base64");
}
function applyChanges(
  state: Map<string, xdr.LedgerEntry>,
  changes: readonly xdr.LedgerEntryChange[],
) {
  for (const change of changes) {
    if (
      change.type === "ledgerEntryCreated" ||
      change.type === "ledgerEntryUpdated"
    ) {
      state.set(accountId(change.value), change.value);
    } else if (change.type === "ledgerEntryRemoved") {
      assert(change.value.type === "account");
      state.delete(change.value.value.accountId.toXDR("base64"));
    } else assertEquals(change.type, "ledgerEntryState");
  }
}
function applyNative(
  state: Map<string, xdr.LedgerEntry>,
  ledger: Ledger,
): void {
  const rows = nativeMeta(ledger).txProcessing;
  for (const row of rows) applyChanges(state, row.feeProcessing);
  for (const row of rows) {
    const meta = row.txApplyProcessing;
    assert(meta.type === "v4");
    applyChanges(state, meta.value.txChangesBefore);
    for (const operation of meta.value.operations) {
      applyChanges(state, operation.changes);
    }
    applyChanges(state, meta.value.txChangesAfter);
  }
}

describe(`Actual Core${config.protocol} original low-bid rejection across a fee upgrade`, () => {
  afterAll(async () => {
    await Deno.writeTextFile(
      config.outputPath,
      JSON.stringify(
        {
          status: results.length === 2 ? "PASS_LOW_BID_CELLS" : "INCOMPLETE",
          protocol: config.protocol,
          results,
          actualCoreReferenceProof: config.referenceProofSha256,
          originalBid100CellsQualified: results.length,
          qualifiedPositiveCellsFromThisRun: 0,
          completeF06FamilyAccepted: false,
          fullTaskAccepted: false,
          publicArtifactsAdopted: false,
        },
        null,
        2,
      ) + "\n",
    );
  });
  for (const cell of captured.cells) {
    it(`${cell.wrapped ? "wrapped" : "ordinary"} original bid100 remains uncharged and unincluded after the fee upgrade`, async () => {
      assertEquals(cell.protocol, config.protocol);
      assertEquals(cell.bid, 100);
      assertEquals(cell.envelopeResubmitted, false);
      assertEquals(cell.chargedFee, "0");
      assertEquals(cell.competingChargedFee, "40000");
      assertEquals(cell.after, cell.before);
      const initial = observations.find((row) =>
        row.wrapped === cell.wrapped && row.phase === "admission"
      )?.initial;
      assert(initial);
      const setup = nativeMeta(initial);
      assertEquals(setup.txProcessing.length, 1);
      const setupMeta = setup.txProcessing[0].txApplyProcessing;
      assert(setupMeta.type === "v4");
      const blockerId = key(233).xdrAccountId().toXDR("base64");
      const blocker = setupMeta.value.operations.flatMap((row) => row.changes)
        .find((change) =>
          change.type === "ledgerEntryCreated" &&
          accountId(change.value) === blockerId
        );
      assert(blocker?.type === "ledgerEntryCreated");
      const before = cell.before.filter((entry): entry is string =>
        entry !== null
      )
        .map((entry) => xdr.LedgerEntry.fromXDR(entry, "base64"));
      assert(before[0].data.type === "account");
      const expected = new Map(
        before.map((entry) => [accountId(entry), entry]),
      );
      expected.set(accountId(blocker.value), blocker.value);
      const ids = [
        before[0].data.value.accountId,
        key(231).xdrAccountId(),
        key(232).xdrAccountId(),
        key(233).xdrAccountId(),
        key(234).xdrAccountId(),
        key(235).xdrAccountId(),
      ];
      const keys = ids.map((accountId) =>
        xdr.LedgerKey.account(new xdr.LedgerKeyAccount({ accountId }))
      );
      const inspect = async (env: Env) =>
        (await env.storage.inspect(keys))
          .map((entry) =>
            entry.state === "missing" ? null : entry.entry.toXDR("base64")
          );
      const expectedEntries = () =>
        ids.map((id) =>
          expected.get(id.toXDR("base64"))?.toXDR("base64") ?? null
        );
      const transaction = TransactionBuilder.fromXDR(cell.original, network);
      const competing = TransactionBuilder.fromXDR(cell.competing, network);
      assertEquals(transaction.fee, cell.wrapped ? "200" : "100");
      assert(competing instanceof Transaction);
      assertEquals(competing.source, key(233).publicKey());
      assertEquals(competing.operations.length, 2);
      const env = await Env.create({
        profile,
        networkPassphrase: network,
        rpc: { autoClose: false, maxTransactions: 1 },
      });
      try {
        assertEquals(env.auth.envelope, "enforce");
        await env.testing.ledger.set({
          sequence: initial.sequence,
          timestamp: BigInt(initial.closeTime),
        });
        const header = xdr.LedgerHeader.fromXDR(initial.headerXdr, "base64");
        await env.testing.network.configure({
          base_fee: BigInt(header.baseFee),
          base_reserve: BigInt(header.baseReserve),
          classic_planning_context: context(initial),
        });
        for (const entry of expected.values()) await env.accounts.import(entry);
        assertEquals(await inspect(env), expectedEntries());
        const sent = await env.rpc.server.sendTransaction(transaction);
        const other = await env.rpc.server.sendTransaction(competing);
        assertEquals(sent.status, "PENDING");
        assertEquals(other.status, "PENDING");
        assertEquals(sent.hash, cell.submitted.hash);
        assertEquals(other.hash, cell.competingSubmitted.hash);
        const first = await env.rpc.close({
          timestamp: BigInt(cell.first.closeTime),
        });
        assertEquals(first.ledger, cell.first.sequence);
        assertEquals(first.included, [other.hash]);
        assertEquals(first.remaining, [sent.hash]);
        assertEquals(first.nativeCreation?.componentBaseFee, "20000");
        const nativeFirst = nativeMeta(cell.first);
        assertEquals(nativeFirst.txProcessing.length, 1);
        const result = await env.rpc.server.getTransaction(other.hash);
        assert(result.status === "SUCCESS");
        assertEquals(result.envelopeXdr.toXDR("base64"), cell.competing);
        assertEquals(
          result.resultXdr.toXDR(),
          nativeFirst.txProcessing[0].result.result.toXDR(),
        );
        assertEquals(result.resultXdr.feeCharged, 40_000n);
        assertEquals(
          coreMetadata(result.resultMetaXdr),
          coreMetadata(nativeFirst.txProcessing[0].txApplyProcessing),
        );
        const firstLedger = (await env.rpc.snapshot()).ledgers[0];
        assert(firstLedger.creationBatch);
        const firstBatch = decodeCreationBatch(
          unb64(firstLedger.creationBatch),
        );
        assertEquals(firstBatch.rows.length, 1);
        assertEquals(
          firstBatch.transactionSet.toXDR(),
          nativeFirst.txSet.toXDR(),
        );
        assertEquals(
          coreChangeGroups(firstBatch.rows[0].receipt.feeChanges),
          coreChangeGroups(nativeFirst.txProcessing[0].feeProcessing),
        );
        applyNative(expected, cell.first);
        assertEquals(await inspect(env), expectedEntries());
        assertEquals((await inspect(env)).slice(0, 3), cell.before);
        await env.testing.network.configure({
          base_fee: BigInt(cell.first.baseFee),
          classic_planning_context: context(cell.first),
        });
        const pending = await env.snapshots.capture();
        const imported = await env.snapshots.import(
          await env.snapshots.export(pending),
        );
        const fork = await env.snapshots.fork(imported);
        const checkEmpty = async (world: Env) => {
          const native = nativeMeta(cell.second);
          assertEquals(native.txProcessing, []);
          const snapshot = await world.rpc.snapshot();
          const retained = snapshot.ledgers.at(-1);
          assert(retained?.creationBatch);
          assertEquals(retained.sequence, cell.second.sequence);
          assertEquals(retained.transactions, []);
          assertEquals(retained.events, []);
          const batch = decodeCreationBatch(unb64(retained.creationBatch));
          assertEquals(batch.rows, []);
          assertEquals(batch.transactionSet.toXDR(), native.txSet.toXDR());
          assertEquals(batch.envelopes.length, 1);
          assertEquals(batch.envelopes[0].toXDR("base64"), cell.original);
          assertEquals(
            (await world.rpc.server.getTransaction(sent.hash)).status,
            "NOT_FOUND",
          );
          assertEquals(await inspect(world), expectedEntries());
          assertEquals((await inspect(world)).slice(0, 3), cell.after);
        };
        try {
          assertEquals(
            (await env.rpc.snapshot()).pending[0].envelope,
            cell.original,
          );
          assertEquals(
            (await fork.rpc.snapshot()).pending[0].envelope,
            cell.original,
          );
          const second = await env.rpc.close({
            timestamp: BigInt(cell.second.closeTime),
          });
          assertEquals(second.ledger, cell.second.sequence);
          assertEquals(second.included, []);
          assertEquals(second.remaining, []);
          assertEquals(second.nativeCreation?.rejected, [sent.hash]);
          assertEquals(second.nativeCreation?.componentBaseFee, "137");
          applyNative(expected, cell.second);
          await checkEmpty(env);
          const final = await env.snapshots.capture();
          await env.snapshots.restore(
            await env.snapshots.import(await env.snapshots.export(final)),
          );
          assertEquals(await env.snapshots.capture(), final);
          const forkClose = await fork.rpc.close({
            timestamp: BigInt(cell.second.closeTime),
          });
          assertEquals(forkClose.included, []);
          assertEquals(forkClose.nativeCreation?.rejected, [sent.hash]);
          await checkEmpty(fork);
          assertEquals(
            await env.snapshots.capture(),
            final,
            "fork cannot mutate its parent",
          );
          await env.snapshots.restore(pending);
          assertEquals(await env.snapshots.capture(), pending);
          assertEquals(
            (await env.rpc.snapshot()).pending[0].envelope,
            cell.original,
          );
        } finally {
          await fork.dispose();
        }
        assertEquals(transaction.toXDR(), cell.original);
        assertEquals(competing.toXDR(), cell.competing);
        results.push({
          protocol: config.protocol,
          wrapped: cell.wrapped,
          bid: 100,
          target: sent.hash,
          competing: other.hash,
          competingFee: "40000",
          targetFee: "0",
          targetStatus: "NOT_FOUND",
          exactEmptySetAndNoTargetEffects: true,
          exactCompetingSetResultMetadataFeeChangesAndAffectedAccounts: true,
          pendingExportImportRestoreFork: true,
          resubmission: false,
          completeF06FamilyAccepted: false,
        });
      } finally {
        await env.dispose();
      }
    });
  }
});
