/** Preserve native sponsored and unsponsored signer state during account creation. */
import assert from "node:assert/strict";
import {
  Account,
  Keypair,
  Operation,
  TransactionBuilder,
  xdr,
} from "stellar-sdk";
import { createEngineProfile, Env } from "@colibri/test-tooling/env";
import {
  CoreEnv,
  type CoreEnvOptions,
  type CoreStateSnapshot,
} from "@colibri/test-tooling/env/core";
import { b64, unb64 } from "colibri-env-internal/engine/codec.ts";
import { ledger } from "colibri-native-core-internal/metadata.ts";
import {
  coreChangeGroups,
  coreMetadata,
} from "colibri-internal/tests/env/core-comparison.ts";
import { recordColibriTests } from "colibri-internal/tests/recorder/suite.ts";
import { NativeFixtureReference } from "colibri-tools/env-core/native-fixture-reference.ts";
import {
  accountRoleCases,
} from "colibri-tools/env-core/account-role-matrix.ts";

const configPath = Deno.args[0];
assert(
  configPath,
  "explicit synthetic native runtime and engine profile required",
);
const config = JSON.parse(await Deno.readTextFile(configPath)) as {
  synthetic: boolean;
  options: CoreEnvOptions;
  profileManifest: string;
  profileWasm: string;
  outputPath: string;
};
assert.equal(config.synthetic, true);
const profile = createEngineProfile(
  JSON.parse(await Deno.readTextFile(config.profileManifest)),
  async () => b64(await Deno.readFile(config.profileWasm)),
);
assert.equal(config.options.protocolVersion, profile.protocol);
assert(profile.protocol === 28 || profile.protocol === 29);
const network =
  "Colibri existing signer sponsorship comparison; isolated synthetic ledger only";
const identity = (n: number) =>
  Keypair.fromRawEd25519Seed(new Uint8Array(32).fill(n));
const actors = [identity(101), identity(102), identity(103)];
const destination = identity(104), extraSigner = identity(105);
const sponsoredSigner = identity(106), signerSponsor = identity(107);
const key = (account: Keypair) =>
  xdr.LedgerKey.account(
    new xdr.LedgerKeyAccount({ accountId: account.xdrAccountId() }),
  );
const keys = [...actors, destination, signerSponsor].map(key);
const cases = accountRoleCases()
  .filter((test) => test.counter.name === "combined-capacity")
  .map((test) => ({
    ...test,
    name: "sponsored-signers/" + test.name,
    counter: { ...test.counter, count: 0, overflow: false },
  }));
assert.equal(cases.length, 42);
assert.equal(new Set(cases.map((row) => row.name)).size, cases.length);
type SignerSponsorshipCase = (typeof cases)[number];
const baselines: Partial<Record<"plain" | "rich", CoreStateSnapshot>> = {};
const results: Record<string, unknown>[] = [];
const { describe, it, beforeAll, afterAll } = recordColibriTests(
  import.meta.url,
);

function balanceEntry(before: xdr.LedgerEntry, balance: bigint) {
  const object = before.toXdrObject();
  assert(object.data.type === 0);
  // Explicit balance fixture only: retain every counter, signer and extension byte.
  object.data.account.balance = balance;
  return xdr.LedgerEntry.fromXdrObject(object);
}

function assertSignerOwnership(before: xdr.LedgerEntry | null) {
  assert(before?.data.type === "account");
  const account = before.data.value;
  assert.equal(account.numSubEntries, 2);
  assert.equal(account.signers.length, 2);
  const ext = account.ext;
  assert(ext.type === "v1" && ext.value.ext.type === "v2");
  const sponsored = ext.value.ext.value;
  assert.equal(sponsored.numSponsored, 1);
  assert.equal(sponsored.numSponsoring, 0);
  assert.equal(sponsored.ext.type, "v3");
  const ids = sponsored.signerSponsoringIDs;
  assert.equal(ids.length, 2);
  assert.equal(ids.filter((id) => id === null).length, 1);
  assert.equal(
    ids.filter((id) =>
      id?.toXDR("base64") === signerSponsor.xdrAccountId().toXDR("base64")
    ).length,
    1,
  );
  return sponsored;
}

function buildTransaction(
  test: SignerSponsorshipCase,
  before: (xdr.LedgerEntry | null)[],
  baseFee: number,
) {
  const innerSource = test.wrapped ? test.role.funder : 0;
  const native = before[innerSource];
  assert(native?.data.type === "account");
  const inner = new TransactionBuilder(
    new Account(
      actors[innerSource].publicKey(),
      String(native.data.value.seqNum),
    ),
    { fee: String(baseFee), networkPassphrase: network },
  )
    .addOperation(
      Operation.beginSponsoringFutureReserves({
        source: actors[test.role.sponsor].publicKey(),
        sponsoredId: destination.publicKey(),
      }),
    )
    .addOperation(
      Operation.createAccount({
        source: actors[test.role.funder].publicKey(),
        destination: destination.publicKey(),
        startingBalance: test.kind === "funding" ? "0.0000001" : "0",
      }),
    )
    .addOperation(
      Operation.endSponsoringFutureReserves({
        source: destination.publicKey(),
      }),
    ).setTimeout(0).build();
  const signers = [
    ...new Set([innerSource, test.role.funder, test.role.sponsor]),
  ].map((index) => actors[index]);
  inner.sign(...signers, destination);
  if (!test.wrapped) return inner;
  const wrapped = TransactionBuilder.buildFeeBumpTransaction(
    actors[0],
    String(baseFee),
    inner,
    network,
  );
  wrapped.sign(actors[0]);
  return wrapped;
}

function expectedError(test: SignerSponsorshipCase) {
  if (test.kind === "funding") {
    return test.delta < 0 ? "createAccountUnderfunded" : undefined;
  }
  if (test.delta < 0) return "createAccountLowReserve";
  return test.counter.overflow ? "opTooManySponsoring" : undefined;
}

function assertOutcome(
  test: SignerSponsorshipCase,
  record: xdr.LedgerCloseMeta,
  before: (xdr.LedgerEntry | null)[],
  after: (xdr.LedgerEntry | null)[],
  fee: bigint,
) {
  const processed = record.value.txProcessing[0];
  assert.equal(processed.result.result.feeCharged, fee);
  const outer = processed.result.result.result;
  const error = expectedError(test);
  if (test.wrapped) {
    assert.equal(
      outer.type,
      error ? "txFeeBumpInnerFailed" : "txFeeBumpInnerSuccess",
    );
  }
  const inner = outer.type === "txFeeBumpInnerFailed" ||
      outer.type === "txFeeBumpInnerSuccess"
    ? outer.value.result.result
    : outer;
  assert.equal(inner.type, error ? "txFailed" : "txSuccess");
  if (error) {
    assert(inner.type === "txFailed");
    const operation = inner.value[1];
    if (error === "opTooManySponsoring") assert.equal(operation.type, error);
    else {
      assert(
        operation.type === "opInner" &&
          operation.value.type === "createAccount",
      );
      assert.equal(operation.value.value.type, error);
    }
    assert.equal(after[3], null);
  } else {
    assert(after[3]?.data.type === "account");
    assert.equal(
      after[3].data.value.balance,
      test.kind === "funding" ? 1n : 0n,
    );
    const ext = after[3].data.value.ext;
    assert(ext.type === "v1" && ext.value.ext.type === "v2");
    assert.equal(ext.value.ext.value.numSponsored, 2);
  }
  const innerSource = test.wrapped ? test.role.funder : 0;
  for (let index = 0; index < actors.length; index++) {
    const old = before[index], next = after[index];
    assert(old?.data.type === "account" && next?.data.type === "account");
    const expectedBalance = old.data.value.balance - (index === 0 ? fee : 0n) -
      (!error && index === test.role.funder && test.kind === "funding"
        ? 1n
        : 0n);
    assert.equal(next.data.value.balance, expectedBalance);
    assert.equal(
      next.data.value.seqNum,
      old.data.value.seqNum + (index === innerSource ? 1n : 0n),
    );
    assert.equal(next.data.value.numSubEntries, old.data.value.numSubEntries);
    assert.equal(next.data.value.flags, old.data.value.flags);
    assert.deepEqual(
      next.data.value.homeDomain.bytes,
      old.data.value.homeDomain.bytes,
    );
    assert.equal(
      next.data.value.thresholds.toXDR("base64"),
      old.data.value.thresholds.toXDR("base64"),
    );
    assert.deepEqual(
      next.data.value.signers.map((signer) => signer.toXDR("base64")),
      old.data.value.signers.map((signer) => signer.toXDR("base64")),
    );
  }
  // A sponsor of the existing signer is not the sponsor of the new account.
  assert.equal(after[4]?.toXDR("base64"), before[4]?.toXDR("base64"));
  for (let index = 0; index < actors.length; index++) {
    const old = before[index], next = after[index];
    assert(old?.data.type === "account" && next?.data.type === "account");
    const oldExt = old.data.value.ext, nextExt = next.data.value.ext;
    assert(oldExt.type === "v1" && oldExt.value.ext.type === "v2");
    assert(nextExt.type === "v1" && nextExt.value.ext.type === "v2");
    assert.equal(
      nextExt.value.ext.value.numSponsored,
      oldExt.value.ext.value.numSponsored,
    );
    assert.deepEqual(
      nextExt.value.ext.value.signerSponsoringIDs.map((id) =>
        id?.toXDR("base64") ?? null
      ),
      oldExt.value.ext.value.signerSponsoringIDs.map((id) =>
        id?.toXDR("base64") ?? null
      ),
    );
  }
  const sponsor = after[test.role.sponsor];
  assert(sponsor?.data.type === "account");
  const ext = sponsor.data.value.ext;
  assert(ext.type === "v1" && ext.value.ext.type === "v2");
  assert.equal(
    ext.value.ext.value.numSponsoring,
    test.counter.count + (error ? 0 : 2),
  );
}

async function comparePublic(
  baseline: CoreStateSnapshot,
  before: (xdr.LedgerEntry | null)[],
  after: (xdr.LedgerEntry | null)[],
  record: xdr.LedgerCloseMeta,
  transaction: ReturnType<typeof buildTransaction>,
) {
  const initial = ledger(
    xdr.LedgerCloseMeta.fromXDR(baseline.recordsXdr.at(-1)!, "base64"),
  );
  const header = record.value.ledgerHeader.header;
  const env = await Env.create({
    profile,
    networkPassphrase: network,
    seed: "existing-signer-sponsorship",
    rpc: { autoClose: false },
  });
  try {
    await env.testing.ledger.set({
      sequence: initial.sequence,
      timestamp: BigInt(initial.closeTime),
    });
    await env.testing.network.configure({
      base_fee: BigInt(header.baseFee),
      base_reserve: BigInt(header.baseReserve),
    });
    for (const entry of before) if (entry) await env.accounts.import(entry);
    const sent = await env.rpc.server.sendTransaction(transaction);
    assert.equal(sent.status, "PENDING");
    assert.deepEqual(
      (await env.rpc.close({
        timestamp: BigInt(String(header.scpValue.closeTime)),
      })).included,
      [sent.hash],
    );
    const actual = await env.rpc.server.getTransaction(sent.hash);
    assert(actual.status !== "NOT_FOUND");
    const processed = record.value.txProcessing[0];
    assert.deepEqual(
      actual.envelopeXdr.toXDR(),
      transaction.toEnvelope().toXDR(),
    );
    assert.deepEqual(actual.resultXdr.toXDR(), processed.result.result.toXDR());
    assert.deepEqual(
      coreMetadata(actual.resultMetaXdr),
      coreMetadata(processed.txApplyProcessing),
    );
    const savedRpc = await env.rpc.snapshot(),
      replay = savedRpc.ledgers[0].transactions[0].classicReplay;
    assert(replay);
    assert.deepEqual(
      coreChangeGroups(
        xdr.decodeArray(xdr.LedgerEntryChange, unb64(replay.feeChanges)),
      ),
      coreChangeGroups(processed.feeProcessing),
    );
    const state = await env.storage.inspect(keys);
    assert.deepEqual(
      state.map((entry) =>
        entry.state === "missing" ? null : entry.entry.toXDR("base64")
      ),
      after.map((entry) => entry?.toXDR("base64") ?? null),
    );
    const saved = await env.snapshots.capture();
    await env.snapshots.restore(saved);
    assert.deepEqual(await env.snapshots.capture(), saved);
  } finally {
    await env.dispose();
  }
}

describe(`Actual Core${profile.protocol} existing signer sponsorship and account creation`, () => {
  beforeAll(async () => {
    const core = await CoreEnv.create({
      ...config.options,
      protocolVersion: profile.protocol,
      networkPassphrase: network,
      testingHighLimits: false,
      emitClassicEvents: true,
    });
    try {
      await core.upgrade({ baseFee: 137, baseReserve: 7 });
      await core.close(BigInt(core.latest().closeTime) + 1n);
      for (const actor of [...actors, signerSponsor]) {
        await core.createAccount(actor, "100");
      }
      baselines.plain = await core.captureState();
      const unchanged = JSON.stringify(baselines.plain);
      for (const actor of actors) {
        const tx = core.build(actor, [
          Operation.setOptions({
            homeDomain: "role.example",
            lowThreshold: 1,
            medThreshold: 1,
            highThreshold: 1,
            signer: { ed25519PublicKey: extraSigner.publicKey(), weight: 1 },
          }),
        ]);
        const sent = await core.submit(tx);
        assert.equal(sent.status, "PENDING");
        await core.close(BigInt(core.latest().closeTime) + 1n);
        assert.equal(core.transaction(sent.hash).status, "SUCCESS");
      }
      for (const actor of actors) {
        const transaction = core.build(actor, [
          Operation.beginSponsoringFutureReserves({
            source: signerSponsor.publicKey(),
            sponsoredId: actor.publicKey(),
          }),
          Operation.setOptions({
            source: actor.publicKey(),
            signer: {
              ed25519PublicKey: sponsoredSigner.publicKey(),
              weight: 1,
            },
          }),
          Operation.endSponsoringFutureReserves({ source: actor.publicKey() }),
        ]);
        transaction.sign(signerSponsor);
        const sent = await core.submit(transaction);
        assert.equal(sent.status, "PENDING");
        await core.close(BigInt(core.latest().closeTime) + 1n);
        assert.equal(core.transaction(sent.hash).status, "SUCCESS");
      }
      baselines.rich = await core.captureState();
      assert.equal(JSON.stringify(baselines.plain), unchanged);
      await Deno.writeTextFile(
        config.outputPath + ".baselines.json",
        JSON.stringify(baselines),
      );
    } finally {
      await core.dispose();
    }
  });
  afterAll(async () => {
    await Deno.writeTextFile(
      config.outputPath,
      JSON.stringify(
        {
          protocol: profile.protocol,
          status: results.length === cases.length && results.every((row) =>
              row.status === "PASS"
            )
            ? "PASS"
            : "INCOMPLETE",
          configuredBaseFee: 137,
          configuredBaseReserve: 7,
          existingSignerSponsorshipCreatedByActualOperations: true,
          syntheticBalanceBoundary: true,
          expectedCases: cases.map((test) => test.name),
          results,
          fullTaskAccepted: false,
        },
        null,
        2,
      ) + "\n",
    );
  });
  for (const test of cases) {
    it(test.name, async () => {
      const row: Record<string, unknown> = {
        name: test.name,
        status: "INCOMPLETE",
      };
      results.push(row);
      let reference: NativeFixtureReference | undefined;
      try {
        const baseline = baselines[test.counter.rich ? "rich" : "plain"];
        assert(baseline);
        const original = JSON.stringify(baseline);
        reference = await NativeFixtureReference.create(
          baseline,
          config.options,
        );
        const initial = await reference.entries(keys);
        const sponsor = initial[test.role.sponsor];
        assert(sponsor?.data.type === "account");
        for (const entry of initial.slice(0, 3)) assertSignerOwnership(entry);
        const sponsorship = assertSignerOwnership(sponsor);
        const external = initial[4];
        assert(external?.data.type === "account");
        const externalExt = external.data.value.ext;
        assert(
          externalExt.type === "v1" && externalExt.value.ext.type === "v2",
        );
        assert.equal(externalExt.value.ext.value.numSponsoring, 3);
        assert.equal(externalExt.value.ext.value.numSponsored, 0);
        const header =
          xdr.LedgerCloseMeta.fromXDR(baseline.recordsXdr.at(-1)!, "base64")
            .value.ledgerHeader.header;
        assert.equal(header.baseFee, 137);
        assert.equal(header.baseReserve, 7);
        const transaction = buildTransaction(test, initial, header.baseFee);
        const fee = BigInt(transaction.fee);
        // Select native boundary INPUTS; actual Core, not this arithmetic, determines outcomes.
        const minimumBefore = (2n + BigInt(sponsor.data.value.numSubEntries) +
          BigInt(test.counter.count) - BigInt(sponsorship.numSponsored)) *
          BigInt(header.baseReserve);
        const balance = minimumBefore + 2n * BigInt(header.baseReserve) +
          (test.role.sponsor === 0 ? fee : 0n) +
          (test.kind === "funding" ? 1n : 0n) + BigInt(test.delta);
        const changed = balanceEntry(sponsor, balance);
        row.fixture = await reference.replace(sponsor, changed);
        const before = await reference.entries(keys);
        assert.equal(
          before[test.role.sponsor]?.toXDR("base64"),
          changed.toXDR("base64"),
        );
        const record = await reference.apply(transaction.toXDR());
        const after = await reference.entries(keys);
        const observation = {
          protocol: profile.protocol,
          name: test.name,
          transactionXdr: transaction.toXDR(),
          metadataXdr: record.toXDR("base64"),
          keysXdr: keys.map((key) => key.toXDR("base64")),
          before: before.map((entry) => entry?.toXDR("base64") ?? null),
          after: after.map((entry) => entry?.toXDR("base64") ?? null),
        };
        await Deno.writeTextFile(
          config.outputPath + ".observations.jsonl",
          JSON.stringify(observation) + "\n",
          { append: true },
        );
        assertOutcome(test, record, before, after, fee);
        await comparePublic(baseline, before, after, record, transaction);
        assert.equal(JSON.stringify(baseline), original);
        row.status = "PASS";
      } catch (error) {
        row.status = "FAIL";
        row.error = error instanceof Error ? error.stack : String(error);
        throw error;
      } finally {
        if (reference) row.processDiagnostics = await reference.dispose();
        await Deno.writeTextFile(
          config.outputPath + ".receipts.jsonl",
          JSON.stringify(row) + "\n",
          { append: true },
        );
      }
    });
  }
});
