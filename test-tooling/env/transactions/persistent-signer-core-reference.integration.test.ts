/** Actual Core persistent signer effects through direct and RPC public paths. */
import { assert, assertEquals, assertRejects } from "@std/assert";
import { stub } from "@std/testing/mock";
import { host28Engine } from "@colibri/test-ledger-engines";
import { recordColibriTests } from "colibri-internal/tests/recorder/suite.ts";
import { xdr } from "stellar-sdk";
import { Env } from "@/env/env.ts";
import { RpcModel } from "@/env/rpc/index.ts";
import { b64, hex, sha } from "@/env/engine/codec.ts";
import {
  createEngineProfile,
  currentEngine,
  type EngineManifest,
} from "@/env/engine/profiles.ts";
import * as RPC_ERROR from "@/env/rpc/error.ts";
import { coreChangeGroups } from "colibri-internal/tests/env/core-comparison.ts";
import { type RpcHostPort, rpcOwnerAccess } from "@/env/world/port.ts";
interface Witness {
  protocol: number;
  name: string;
  definition: {
    mechanism: string;
    role?: "inner" | "outer" | "actor" | "same";
    failure: boolean;
    ordinary?: boolean;
    missingActor?: boolean;
    rich?: "sponsored-signer" | "sponsoring";
    liability?: "buying" | "selling";
    sponsoredPreauth?: true;
    accountSponsored?: true;
    externalSponsors?: 2 | 3;
    multipleOwners?: true;
    combinedState?: true;
    persistentFallback?: true;
    signerSponsorRole?: "inner" | "outer";
  };
  followup?: Witness;
  fallbackSignerAddress?: string;
  duplicateSubmission?: { hash: string; status: string; error?: string };
  actorAddress?: string;
  entrySponsorAddress?: string;
  signerSponsorAddress?: string;
  sourceAddress: string;
  payerAddress: string;
  envelopeXdr: string;
  admissionHeaderXdr: string;
  closedHeaderXdr: string;
  configurationLedgerEntries: string[];
  addresses: string[];
  accountsBefore: string[];
  accountsAfter: string[];
  resultXdr: string;
  resultMetaXdr: string;
  storageKeys: string[];
}
const fixture = await Deno.readFile(
  new URL(
    import.meta.resolve(
      "colibri-internal/env-engine/fixtures/soroban-signer-lifecycle-core-native.json",
    ),
  ),
);
const corpus = JSON.parse(new TextDecoder().decode(fixture)) as {
  originalSha256: string;
  coreBinarySha256: string;
  networkPassphrase: string;
  testingHighLimits: boolean;
  cases: Witness[];
};
assertEquals(
  hex(sha(fixture)),
  "81ee0c026189225aa354f5dd3c8d86e1f149420991abb436e04dc728d5f2d47b",
);
assertEquals(
  corpus.coreBinarySha256,
  "1555378719cc9688a781fd40a749b027a6d3a0316a7bbd2cbe9aa74a80c91ab0",
);
assertEquals(corpus.cases.length, 24);
assertEquals(corpus.testingHighLimits, true);
const ordinaryFixture = await Deno.readFile(
  new URL(
    import.meta.resolve(
      "colibri-internal/env-engine/fixtures/soroban-ordinary-preauth-core-native.json",
    ),
  ),
);
assertEquals(
  hex(sha(ordinaryFixture)),
  "a153dc09b47ad6b6ab0ebaff74dbdc3f336700ec1c7611e21add79be810e37d6",
);
const ordinaryCorpus = JSON.parse(
  new TextDecoder().decode(ordinaryFixture),
) as typeof corpus;
assertEquals(ordinaryCorpus.coreBinarySha256, corpus.coreBinarySha256);
assertEquals(ordinaryCorpus.networkPassphrase, corpus.networkPassphrase);
assertEquals(ordinaryCorpus.cases.length, 12);
assertEquals(ordinaryCorpus.testingHighLimits, true);
const sponsorshipFixture = await Deno.readFile(
  new URL(
    import.meta.resolve(
      "colibri-internal/env-engine/fixtures/soroban-persistent-sponsorship-core-native.json",
    ),
  ),
);
assertEquals(
  hex(sha(sponsorshipFixture)),
  "856070cc26fad313ed99e468f8d5e45b7530c689da6992b78af74357d2cd492b",
);
const sponsorshipCorpus = JSON.parse(
  new TextDecoder().decode(sponsorshipFixture),
) as typeof corpus;
assertEquals(sponsorshipCorpus.coreBinarySha256, corpus.coreBinarySha256);
assertEquals(sponsorshipCorpus.networkPassphrase, corpus.networkPassphrase);
assertEquals(sponsorshipCorpus.cases.length, 8);
assertEquals(sponsorshipCorpus.testingHighLimits, true);
const liabilitiesFixture = await Deno.readFile(
  new URL(
    import.meta.resolve(
      "colibri-internal/env-engine/fixtures/soroban-persistent-liabilities-core-native.json",
    ),
  ),
);
assertEquals(
  hex(sha(liabilitiesFixture)),
  "6270c16b9eee430af18b8f8e58222bdb72d904a9eaac3683860ab0d1d7cab53b",
);
const liabilitiesCorpus = JSON.parse(
  new TextDecoder().decode(liabilitiesFixture),
) as typeof corpus;
assertEquals(liabilitiesCorpus.coreBinarySha256, corpus.coreBinarySha256);
assertEquals(liabilitiesCorpus.networkPassphrase, corpus.networkPassphrase);
assertEquals(liabilitiesCorpus.cases.length, 8);
assertEquals(liabilitiesCorpus.testingHighLimits, true);
const liabilityRolesFixture = await Deno.readFile(
  new URL(
    import.meta.resolve(
      "colibri-internal/env-engine/fixtures/soroban-liability-roles-core-native.json",
    ),
  ),
);
assertEquals(
  hex(sha(liabilityRolesFixture)),
  "bf88e01731b198d29d6bd4855d61c732eeb0c826e0cca35617cb096d61d578e9",
);
const liabilityRolesCorpus = JSON.parse(
  new TextDecoder().decode(liabilityRolesFixture),
) as typeof corpus;
assertEquals(liabilityRolesCorpus.coreBinarySha256, corpus.coreBinarySha256);
assertEquals(liabilityRolesCorpus.networkPassphrase, corpus.networkPassphrase);
assertEquals(liabilityRolesCorpus.cases.length, 32);
assertEquals(liabilityRolesCorpus.testingHighLimits, true);

const liabilityPreauthFixture = await Deno.readFile(
  new URL(
    import.meta.resolve(
      "colibri-internal/env-engine/fixtures/soroban-liability-preauth-core-native.json",
    ),
  ),
);
assertEquals(
  hex(sha(liabilityPreauthFixture)),
  "5432de6c8b117f5b2c966964f2f2f0f588b61ddee159109166cd1892697f7c1b",
);
const liabilityPreauthCorpus = JSON.parse(
  new TextDecoder().decode(liabilityPreauthFixture),
) as typeof corpus;
assertEquals(liabilityPreauthCorpus.coreBinarySha256, corpus.coreBinarySha256);
assertEquals(
  liabilityPreauthCorpus.networkPassphrase,
  corpus.networkPassphrase,
);
assertEquals(liabilityPreauthCorpus.cases.length, 32);
assertEquals(liabilityPreauthCorpus.testingHighLimits, true);

const sponsoredPreauthFixture = await Deno.readFile(
  new URL(
    import.meta.resolve(
      "colibri-internal/env-engine/fixtures/soroban-sponsored-preauth-core-native.json",
    ),
  ),
);
assertEquals(
  hex(sha(sponsoredPreauthFixture)),
  "adbacd56d015986ae68a74b0b9385d590567e94b5e191047b575b86856f00acc",
);
const sponsoredPreauthCorpus = JSON.parse(
  new TextDecoder().decode(sponsoredPreauthFixture),
) as typeof corpus;
assertEquals(sponsoredPreauthCorpus.coreBinarySha256, corpus.coreBinarySha256);
assertEquals(
  sponsoredPreauthCorpus.networkPassphrase,
  corpus.networkPassphrase,
);
assertEquals(sponsoredPreauthCorpus.cases.length, 16);
assertEquals(sponsoredPreauthCorpus.testingHighLimits, true);

const accountSponsorshipFixture = await Deno.readFile(
  new URL(
    import.meta.resolve(
      "colibri-internal/env-engine/fixtures/soroban-sponsored-account-entry-core-native.json",
    ),
  ),
);
assertEquals(
  hex(sha(accountSponsorshipFixture)),
  "cfb0e2b20e6927941685833061d81468d39736862f7623a9391e1b7d0e08083a",
);
const accountSponsorshipCorpus = JSON.parse(
  new TextDecoder().decode(accountSponsorshipFixture),
) as typeof corpus;
assertEquals(
  accountSponsorshipCorpus.coreBinarySha256,
  corpus.coreBinarySha256,
);
assertEquals(
  accountSponsorshipCorpus.networkPassphrase,
  corpus.networkPassphrase,
);
assertEquals(accountSponsorshipCorpus.cases.length, 16);
assertEquals(accountSponsorshipCorpus.testingHighLimits, true);

const multipleSponsorsFixture = await Deno.readFile(
  new URL(
    import.meta.resolve(
      "colibri-internal/env-engine/fixtures/soroban-multiple-sponsors-core-native.json",
    ),
  ),
);
assertEquals(
  hex(sha(multipleSponsorsFixture)),
  "b14dca7c77c58920430409b6b51876234825d962d088787d2b94574fbbe5ac0b",
);
const multipleSponsorsCorpus = JSON.parse(
  new TextDecoder().decode(multipleSponsorsFixture),
) as typeof corpus;
assertEquals(multipleSponsorsCorpus.coreBinarySha256, corpus.coreBinarySha256);
assertEquals(
  multipleSponsorsCorpus.networkPassphrase,
  corpus.networkPassphrase,
);
assertEquals(multipleSponsorsCorpus.cases.length, 4);
assertEquals(multipleSponsorsCorpus.testingHighLimits, true);

const sponsorRoleAliasesFixture = await Deno.readFile(
  new URL(
    import.meta.resolve(
      "colibri-internal/env-engine/fixtures/soroban-sponsor-role-aliases-core-native.json",
    ),
  ),
);
assertEquals(
  hex(sha(sponsorRoleAliasesFixture)),
  "1d622c60478b90d2dfbff94796bc5ef5f1358bcf3b2a194d6109452ebadf7230",
);
const sponsorRoleAliasesCorpus = JSON.parse(
  new TextDecoder().decode(sponsorRoleAliasesFixture),
) as typeof corpus;
assertEquals(
  sponsorRoleAliasesCorpus.coreBinarySha256,
  corpus.coreBinarySha256,
);
assertEquals(
  sponsorRoleAliasesCorpus.networkPassphrase,
  corpus.networkPassphrase,
);
assertEquals(sponsorRoleAliasesCorpus.cases.length, 16);
assertEquals(sponsorRoleAliasesCorpus.testingHighLimits, true);

const multiOwnerSponsorsFixture = await Deno.readFile(
  new URL(
    import.meta.resolve(
      "colibri-internal/env-engine/fixtures/soroban-multi-owner-sponsors-core-native.json",
    ),
  ),
);
assertEquals(
  hex(sha(multiOwnerSponsorsFixture)),
  "ad6ee1d0194347a4f98a6a43a57d455ea6ab97f798b9d4116a2abe17f8b89485",
);
const multiOwnerSponsorsCorpus = JSON.parse(
  new TextDecoder().decode(multiOwnerSponsorsFixture),
) as typeof corpus;
assertEquals(
  multiOwnerSponsorsCorpus.coreBinarySha256,
  corpus.coreBinarySha256,
);
assertEquals(
  multiOwnerSponsorsCorpus.networkPassphrase,
  corpus.networkPassphrase,
);
assertEquals(multiOwnerSponsorsCorpus.cases.length, 8);
assertEquals(multiOwnerSponsorsCorpus.testingHighLimits, true);

const combinedAccountStateFixture = await Deno.readFile(
  new URL(
    import.meta.resolve(
      "colibri-internal/env-engine/fixtures/soroban-combined-account-state-core-native.json",
    ),
  ),
);
assertEquals(
  hex(sha(combinedAccountStateFixture)),
  "14f20a160e2d548ec04ffc0c1d27e16b358cb5a27e5975c8391f3959eb261b7e",
);
const combinedAccountStateCorpus = JSON.parse(
  new TextDecoder().decode(combinedAccountStateFixture),
) as typeof corpus;
assertEquals(
  combinedAccountStateCorpus.coreBinarySha256,
  corpus.coreBinarySha256,
);
assertEquals(
  combinedAccountStateCorpus.networkPassphrase,
  corpus.networkPassphrase,
);
assertEquals(combinedAccountStateCorpus.cases.length, 8);
assertEquals(combinedAccountStateCorpus.testingHighLimits, true);

const postRemovalFixture = await Deno.readFile(
  new URL(
    import.meta.resolve(
      "colibri-internal/env-engine/fixtures/soroban-post-removal-followup-core-native.json",
    ),
  ),
);
assertEquals(
  hex(sha(postRemovalFixture)),
  "17b6ff707002d21e27844ccccf0cfb51de881520286954247108cd48da0df389",
);
const postRemovalCorpus = JSON.parse(
  new TextDecoder().decode(postRemovalFixture),
) as typeof corpus;
assertEquals(postRemovalCorpus.coreBinarySha256, corpus.coreBinarySha256);
assertEquals(postRemovalCorpus.networkPassphrase, corpus.networkPassphrase);
assertEquals(postRemovalCorpus.cases.length, 2);
assertEquals(postRemovalCorpus.testingHighLimits, true);

const raw = (value: string) =>
  Uint8Array.from(value.match(/../g) ?? [], (v) => parseInt(v, 16));
const root = Deno.env.get("COLIBRI_CONTRACT_AUTH_ARTIFACT_ROOT");
const profiles = root
  ? await Promise.all(
    ([[28, "28.0.2"], [29, "29.0.1"]] as const).map(
      async ([protocol, version]) => {
        const stem = `${root}/artifacts-p${protocol}/host-${
          version.replaceAll(".", "-")
        }`;
        const manifest = JSON.parse(
          await Deno.readTextFile(`${stem}.json`),
        ) as EngineManifest;
        const compressed = await Deno.readFile(`${stem}.wasm.gz`);
        assertEquals(manifest.protocol, protocol);
        return createEngineProfile(manifest, () =>
          Promise.resolve(b64(compressed)));
      },
    ),
  )
  : [host28Engine, currentEngine];

const { describe, it } = recordColibriTests(import.meta.url);
// Explicit continuation selector: terminal receipts retain the other 56 role
// steps. Normal package execution still registers the complete case inventory.
assert(Deno.args.length <= 1);
assert(
  Deno.args[0] === undefined || Deno.args[0] === "outer-rpc-recovery" ||
    Deno.args[0] === "sponsored-rpc-recovery" ||
    Deno.args[0] === "same-payer-rpc",
);
const outerRpcRecovery = Deno.args[0] === "outer-rpc-recovery";
const sponsoredRpcRecovery = Deno.args[0] === "sponsored-rpc-recovery";
const samePayerRpc = Deno.args[0] === "same-payer-rpc";
async function setup(env: Env, row: Witness, closed: boolean) {
  const header = xdr.LedgerHeader.fromXDR(
    raw(closed ? row.closedHeaderXdr : row.admissionHeaderXdr),
  );
  await env.testing.ledger.set({
    sequence: header.ledgerSeq,
    timestamp: header.scpValue.closeTime,
  });
  await env.testing.network.configure({
    base_fee: BigInt(header.baseFee),
    base_reserve: BigInt(header.baseReserve),
  });
  const entries = row.configurationLedgerEntries.map((v) =>
    xdr.LedgerEntry.fromXDR(raw(v))
  );
  assertEquals(entries.length, 15);
  await env.testing.network.loadConfiguration({
    configSettingEntries: entries.map((entry) => {
      assert(entry.data.type === "configSetting");
      return entry.data.value;
    }),
    ledgerEntries: entries,
    provenance: {
      label: "Actual Core signer lifecycle; explicit test high limits",
      ledger: header.ledgerSeq,
    },
  });
  for (const value of row.accountsBefore) {
    await env.accounts.import(xdr.LedgerEntry.fromXDR(raw(value)));
  }
  return header;
}
async function resultingAccounts(env: Env, row: Witness) {
  if (row.definition.missingActor) {
    assert(typeof row.actorAddress === "string");
    assertEquals(await env.accounts.get(row.actorAddress), undefined);
  }
  for (let n = 0; n < row.addresses.length; n++) {
    assertEquals(
      hex((await env.accounts.get(row.addresses[n]))!.toXDR()),
      row.accountsAfter[n],
      row.name,
    );
  }
  for (const value of row.storageKeys) {
    const key = xdr.LedgerKey.fromXDR(raw(value));
    if (key.type !== "ttl") {
      assertEquals(
        (await env.storage.inspect([key]))[0].state,
        "missing",
        row.name,
      );
    }
  }
}
for (const profile of profiles) {
  for (
    const group of [
      {
        label: "Actual Core persistent signer application",
        rows: corpus.cases,
        count: 12,
      },
      {
        label: "Actual Core ordinary preauth application",
        rows: ordinaryCorpus.cases,
        count: 6,
      },
      {
        label: "Actual Core persistent sponsorship application",
        rows: sponsorshipCorpus.cases,
        count: 4,
      },
      {
        label: "Actual Core persistent liabilities application",
        rows: liabilitiesCorpus.cases,
        count: 4,
      },
      {
        label: "Actual Core liability roles application",
        rows: liabilityRolesCorpus.cases,
        count: 16,
      },
      {
        label: "Actual Core liability preauth application",
        rows: liabilityPreauthCorpus.cases,
        count: 16,
      },
      {
        label: "Actual Core sponsor role aliases application",
        rows: sponsorRoleAliasesCorpus.cases,
        count: 8,
      },
      {
        label: "Actual Core post-removal valid followup",
        rows: postRemovalCorpus.cases,
        count: 1,
      },
      {
        label: "Actual Core combined charged-account state application",
        rows: combinedAccountStateCorpus.cases,
        count: 4,
      },
      {
        label: "Actual Core multiple sponsored owners application",
        rows: multiOwnerSponsorsCorpus.cases,
        count: 4,
      },
      {
        label: "Actual Core multiple external sponsors application",
        rows: multipleSponsorsCorpus.cases,
        count: 2,
      },
      {
        label: "Actual Core sponsored account-entry application",
        rows: accountSponsorshipCorpus.cases,
        count: 8,
      },
      {
        label: "Actual Core sponsored preauth application",
        rows: sponsoredPreauthCorpus.cases,
        count: 8,
      },
    ]
  ) {
    describe(`${group.label} P${profile.protocol}`, () => {
      const rows = group.rows.filter((row) =>
        row.protocol === profile.protocol
      );
      assertEquals(rows.length, group.count);
      for (const row of rows) {
        if (
          sponsoredRpcRecovery && group.rows !== sponsoredPreauthCorpus.cases
        ) continue;
        if (
          outerRpcRecovery &&
          (group.rows !== liabilityRolesCorpus.cases ||
            row.definition.role !== "outer")
        ) continue;
        if (
          samePayerRpc &&
          (group.rows !== liabilityRolesCorpus.cases ||
            row.definition.role !== "same")
        ) continue;
        if (!outerRpcRecovery && !sponsoredRpcRecovery && !samePayerRpc) {
          it(`${row.name}: direct exact result/account state and snapshot restore`, async () => {
            const env = await Env.create({
              profile,
              networkPassphrase: corpus.networkPassphrase,
              enforceTimeout: false,
            });
            try {
              await setup(env, row, true);
              const original = xdr.TransactionEnvelope.fromXDR(
                raw(row.envelopeXdr),
              );
              const before = await env.snapshots.capture();
              assertEquals(
                (await env.transactions.validate(original)).accepted,
                true,
              );
              assertEquals((await env.snapshots.capture()).bytes, before.bytes);
              const receipt = await env.transactions.apply(original);
              assertEquals(receipt.phase, "applied");
              assertEquals(
                hex(receipt.transactionResult.toXDR()),
                row.resultXdr,
              );
              assertEquals(hex(original.toXDR()), row.envelopeXdr);
              assert(receipt.phase === "applied");
              assertEquals(
                receipt.success,
                !row.definition.failure && !row.definition.missingActor,
              );
              if (!receipt.success) {
                assertEquals(receipt.events, []);
                assertEquals(receipt.changes, []);
              }
              await resultingAccounts(env, row);
              const saved = await env.snapshots.capture();
              await env.snapshots.restore(saved);
              assertEquals(await env.snapshots.capture(), saved);
              if (row.followup) {
                const next = row.followup;
                assert(
                  row.definition.persistentFallback &&
                    row.fallbackSignerAddress,
                );
                assertEquals(next.accountsBefore, row.accountsAfter);
                assertEquals(
                  next.configurationLedgerEntries,
                  row.configurationLedgerEntries,
                );
                const header = xdr.LedgerHeader.fromXDR(
                  raw(next.closedHeaderXdr),
                );
                const applyNext = async () => {
                  await env.testing.ledger.set({
                    sequence: header.ledgerSeq,
                    timestamp: header.scpValue.closeTime,
                  });
                  const originalNext = xdr.TransactionEnvelope.fromXDR(
                    raw(next.envelopeXdr),
                  );
                  const unchanged = await env.snapshots.capture();
                  assertEquals(
                    (await env.transactions.validate(originalNext)).accepted,
                    true,
                  );
                  assertEquals(await env.snapshots.capture(), unchanged);
                  const receiptNext = await env.transactions.apply(
                    originalNext,
                  );
                  assertEquals(receiptNext.phase, "applied");
                  assert(receiptNext.phase === "applied");
                  assertEquals(receiptNext.success, true);
                  assertEquals(
                    hex(receiptNext.transactionResult.toXDR()),
                    next.resultXdr,
                  );
                  assertEquals(hex(originalNext.toXDR()), next.envelopeXdr);
                  await resultingAccounts(env, next);
                };
                await applyNext();
                const final = await env.snapshots.capture();
                await env.snapshots.restore(final);
                assertEquals(await env.snapshots.capture(), final);
                await env.snapshots.restore(saved);
                await resultingAccounts(env, row);
                await applyNext();
                assertEquals(await env.snapshots.capture(), final);
              }
            } finally {
              await env.dispose();
            }
          });
        }
        it(`${row.name}: RPC retained wrapper, fees, snapshots, historical proof and replay`, async () => {
          const env = await Env.create({
            profile,
            networkPassphrase: corpus.networkPassphrase,
            enforceTimeout: false,
          });
          try {
            await setup(env, row, false);
            const model = new RpcModel(env, { autoClose: false });
            const submitted = await model.call("sendTransaction", {
              transaction: b64(raw(row.envelopeXdr)),
            });
            assert("status" in submitted && "hash" in submitted);
            assertEquals(submitted.status, "PENDING");
            assert(typeof submitted.hash === "string");
            const pending = await model.snapshots.capture();
            await model.snapshots.restore(pending);
            const closed = xdr.LedgerHeader.fromXDR(raw(row.closedHeaderXdr));
            await model.close({ timestamp: closed.scpValue.closeTime });
            const applied = await model.snapshots.capture();
            const retained = applied.ledgers[0].transactions[0];
            assertEquals(
              hex(
                xdr.TransactionResult.fromXDR(retained.resultXdr, "base64")
                  .toXDR(),
              ),
              row.resultXdr,
            );
            assertEquals(retained.envelopeXdr, b64(raw(row.envelopeXdr)));
            assertEquals(
              retained.status,
              row.definition.failure || row.definition.missingActor
                ? "FAILED"
                : "SUCCESS",
            );
            await resultingAccounts(env, row);
            const rpc = await model.server.getTransaction(submitted.hash);
            assert(rpc.status !== "NOT_FOUND");
            assertEquals(hex(rpc.resultXdr.toXDR()), row.resultXdr);
            const coreMeta = xdr.TransactionMeta.fromXDR(
              raw(row.resultMetaXdr),
            );
            assert(coreMeta.type === "v4" && rpc.resultMetaXdr.type === "v4");
            assertEquals(
              coreChangeGroups(rpc.resultMetaXdr.value.txChangesBefore),
              coreChangeGroups(coreMeta.value.txChangesBefore),
            );
            if (row.definition.accountSponsored) {
              assertEquals(
                coreChangeGroups(rpc.resultMetaXdr.value.txChangesAfter),
                coreChangeGroups(coreMeta.value.txChangesAfter),
              );
              for (const variant of ["entry-sponsor", "entry-units"] as const) {
                const forged = structuredClone(applied),
                  stored = forged.ledgers[0].transactions[0];
                const owner = row.definition.role === "outer"
                  ? row.payerAddress
                  : row.definition.role === "actor"
                  ? row.actorAddress
                  : row.sourceAddress;
                assert(owner);
                const change = (entry: xdr.LedgerEntry) => {
                  const object = entry.toXdrObject();
                  assert(object.data.type === 0 && object.ext.v === 1);
                  assert(
                    object.data.account.ext.v === 1 &&
                      object.data.account.ext.v1.ext.v === 2,
                  );
                  if (variant === "entry-sponsor") {
                    object.ext.v1.sponsoringId = null;
                  } else object.data.account.ext.v1.ext.v2.numSponsored -= 1;
                  return xdr.LedgerEntry.fromXdrObject(object);
                };
                if (row.definition.role === "actor") {
                  const context = stored.operationAuthorization;
                  assert(context?.prestate);
                  const actual = xdr.LedgerEntry.fromXDR(
                    context.prestate,
                    "base64",
                  );
                  assertEquals(
                    actual.toXDR(),
                    xdr.LedgerEntry.fromXDR(
                      raw(row.accountsBefore[row.addresses.indexOf(owner)]),
                    ).toXDR(),
                  );
                  context.prestate = b64(change(actual).toXDR());
                } else {
                  const decoded = xdr.TransactionMeta.fromXDR(
                    stored.resultMetaXdr,
                    "base64",
                  );
                  assert(decoded.type === "v4");
                  const phases = [...decoded.value.txChangesBefore];
                  const id = xdr.LedgerEntry.fromXDR(
                    raw(row.accountsBefore[row.addresses.indexOf(owner)]),
                  );
                  assert(id.data.type === "account");
                  const ownerId = id.data.value.accountId.toXDR("base64");
                  const index = phases.findIndex((c) =>
                    c.type === "ledgerEntryUpdated" &&
                    c.value.data.type === "account" &&
                    c.value.data.value.accountId.toXDR("base64") === ownerId
                  );
                  assert(index >= 0);
                  const updated = phases[index];
                  assert(updated.type === "ledgerEntryUpdated");
                  phases[index] = xdr.LedgerEntryChange.ledgerEntryUpdated(
                    change(updated.value),
                  );
                  stored.resultMetaXdr = b64(
                    xdr.TransactionMeta.v4(
                      xdr.TransactionMetaV4.fromXdrObject({
                        ...decoded.value.toXdrObject(),
                        txChangesBefore: phases.map((c) => c.toXdrObject()),
                      }),
                    ).toXDR(),
                  );
                }
                await assertRejects(
                  () => model.snapshots.restore(forged),
                  RPC_ERROR.INVALID_SNAPSHOT,
                );
                assertEquals(await model.snapshots.capture(), applied);
              }
            }
            if (row.definition.rich || row.definition.liability) {
              assertEquals(
                coreChangeGroups(rpc.resultMetaXdr.value.txChangesAfter),
                coreChangeGroups(coreMeta.value.txChangesAfter),
              );
              const variants = row.definition.liability
                ? ["liability"] as const
                : row.definition.rich === "sponsored-signer"
                ? ["counter", "signer-slot"] as const
                : ["counter"] as const;
              for (const variant of variants) {
                const forged = structuredClone(applied);
                const stored = forged.ledgers[0].transactions[0];
                if (
                  variant === "liability" && row.definition.role === "actor"
                ) {
                  // A read-only actor has no fee phase. Bind its entire retained
                  // authorization account to history, not merely its sequence.
                  const context = stored.operationAuthorization;
                  assert(context?.prestate);
                  const entry = xdr.LedgerEntry.fromXDR(
                    context.prestate,
                    "base64",
                  );
                  assert(entry.data.type === "account");
                  assert(row.actorAddress);
                  const owner = row.addresses.indexOf(row.actorAddress);
                  assert(owner >= 0);
                  const expected = xdr.LedgerEntry.fromXDR(
                    raw(row.accountsBefore[owner]),
                  );
                  assert(expected.data.type === "account");
                  assertEquals(
                    entry.toXDR(),
                    expected.toXDR(),
                  );
                  const object = entry.toXdrObject();
                  assert(
                    object.data.type === 0 && object.data.account.ext.v === 1,
                  );
                  const kind = row.definition.liability;
                  assert(kind);
                  assertEquals(
                    object.data.account.ext.v1.liabilities[kind],
                    500n,
                  );
                  object.data.account.ext.v1.liabilities[kind] = 0n;
                  context.prestate = b64(
                    xdr.LedgerEntry.fromXdrObject(object).toXDR(),
                  );
                  await assertRejects(
                    () => model.snapshots.restore(forged),
                    RPC_ERROR.INVALID_SNAPSHOT,
                  );
                  assertEquals(await model.snapshots.capture(), applied);
                  continue;
                }
                const decoded = xdr.TransactionMeta.fromXDR(
                  stored.resultMetaXdr,
                  "base64",
                );
                assert(decoded.type === "v4");
                const phases = [...decoded.value.txChangesBefore];
                let ownerId: string | undefined;
                let ownerExtension:
                  | ReturnType<
                    xdr.AccountEntryExt["toXdrObject"]
                  >
                  | undefined;
                if (variant === "liability") {
                  const address = row.definition.role === "outer"
                    ? row.payerAddress
                    : row.sourceAddress;
                  const owner = row.addresses.indexOf(address);
                  assert(owner >= 0);
                  const entry = xdr.LedgerEntry.fromXDR(
                    raw(row.accountsBefore[owner]),
                  );
                  assert(entry.data.type === "account");
                  ownerId = entry.data.value.accountId.toXDR("base64");
                  const afterEntry = xdr.LedgerEntry.fromXDR(
                    raw(row.accountsAfter[owner]),
                  );
                  assert(afterEntry.data.type === "account");
                  ownerExtension = afterEntry.data.value.ext.toXdrObject();
                }
                const index = phases.findLastIndex((c) =>
                  c.type === "ledgerEntryUpdated" &&
                  (ownerId === undefined ||
                    (c.value.data.type === "account" &&
                      c.value.data.value.accountId.toXDR("base64") === ownerId))
                );
                assert(index >= 0);
                const changed = phases[index];
                assert(changed.type === "ledgerEntryUpdated");
                const object = changed.value.toXdrObject();
                assert(object.data.type === 0);
                const ext = object.data.account.ext;
                assert(ext.v === 1);
                if (variant === "liability") {
                  // Preserve the exact Core extension after all signer phases:
                  // a preauth payer can consume its key without consuming a
                  // sequence, while a master payer retains its original layout.
                  assertEquals(ext, ownerExtension);
                  if (row.definition.role !== "outer") {
                    assert(ext.v1.ext.v === 2);
                  }
                  const kind = row.definition.liability;
                  assert(kind);
                  assertEquals(ext.v1.liabilities[kind], 500n);
                  ext.v1.liabilities[kind] = 0n;
                } else {
                  assert(ext.v1.ext.v === 2);
                  const v2 = ext.v1.ext.v2;
                  if (variant === "signer-slot") {
                    const slot = v2.signerSponsoringIDs.findIndex((id) =>
                      id !== null
                    );
                    assert(slot >= 0);
                    v2.signerSponsoringIDs[slot] = null;
                  } else if (row.definition.rich === "sponsored-signer") {
                    assertEquals(v2.numSponsored, 1);
                    v2.numSponsored = 0;
                  } else {
                    assertEquals(v2.numSponsoring, 1);
                    v2.numSponsoring = 0;
                  }
                }
                phases[index] = xdr.LedgerEntryChange.ledgerEntryUpdated(
                  xdr.LedgerEntry.fromXdrObject(object),
                );
                stored.resultMetaXdr = b64(
                  xdr.TransactionMeta.v4(xdr.TransactionMetaV4.fromXdrObject({
                    ...decoded.value.toXdrObject(),
                    txChangesBefore: phases.map((c) => c.toXdrObject()),
                  })).toXDR(),
                );
                await assertRejects(
                  () => model.snapshots.restore(forged),
                  RPC_ERROR.INVALID_SNAPSHOT,
                );
                assertEquals(await model.snapshots.capture(), applied);
              }
            }
            if (row.definition.mechanism === "preauth") {
              assertEquals(retained.signerCleanup, 1);
              for (
                const variant of [
                  "missing",
                  "extra",
                  "wrong-field",
                  "missing-layout",
                  "reservation-debit",
                ] as const
              ) {
                const forged = structuredClone(applied);
                const stored = forged.ledgers[0].transactions[0];
                if (variant === "missing-layout") delete stored.signerCleanup;
                else {
                  const decoded = xdr.TransactionMeta.fromXDR(
                    stored.resultMetaXdr,
                    "base64",
                  );
                  assert(decoded.type === "v4");
                  const phases = [...decoded.value.txChangesBefore];
                  if (variant === "missing") phases.splice(2, 2);
                  else if (variant === "extra") {
                    phases.push(...phases.slice(-2));
                  } else if (variant === "reservation-debit") {
                    // Retain the original envelope/fee fields and corrupt only
                    // the captured payer reservation. Conservation must reject
                    // it before replacing any live world or history state.
                    const reserved = phases[1];
                    assert(reserved.type === "ledgerEntryUpdated");
                    const object = reserved.value.toXdrObject();
                    assert(object.data.type === 0);
                    object.data.account.balance += 1n;
                    phases[1] = xdr.LedgerEntryChange.ledgerEntryUpdated(
                      xdr.LedgerEntry.fromXdrObject(object),
                    );
                  } else {
                    const last = phases.at(-1)!;
                    assert(last.type === "ledgerEntryUpdated");
                    const object = last.value.toXdrObject();
                    assert(object.data.type === 0);
                    object.data.account.thresholds[3] ^= 1;
                    phases[phases.length - 1] = xdr.LedgerEntryChange
                      .ledgerEntryUpdated(
                        xdr.LedgerEntry.fromXdrObject(object),
                      );
                  }
                  stored.resultMetaXdr = b64(
                    xdr.TransactionMeta.v4(xdr.TransactionMetaV4.fromXdrObject({
                      ...decoded.value.toXdrObject(),
                      txChangesBefore: phases.map((c) => c.toXdrObject()),
                    })).toXDR(),
                  );
                }
                await assertRejects(
                  () => model.snapshots.restore(forged),
                  RPC_ERROR.INVALID_SNAPSHOT,
                );
                assertEquals(await model.snapshots.capture(), applied);
              }
            }

            if (row.definition.signerSponsorRole) {
              const sponsorAddress =
                row.definition.signerSponsorRole === "inner"
                  ? row.sourceAddress
                  : row.payerAddress;
              const sponsorIndex = row.addresses.indexOf(sponsorAddress);
              assert(sponsorIndex >= 0);
              const sponsor = xdr.LedgerEntry.fromXDR(
                raw(row.accountsBefore[sponsorIndex]),
              );
              assert(sponsor.data.type === "account");
              const id = sponsor.data.value.accountId.toXDR("base64");
              for (
                const variant of [
                  "sponsor-prestate",
                  "sponsor-counter",
                  "missing-sponsor-cleanup",
                ] as const
              ) {
                const forged = structuredClone(applied),
                  stored = forged.ledgers[0].transactions[0];
                const decoded = xdr.TransactionMeta.fromXDR(
                  stored.resultMetaXdr,
                  "base64",
                );
                assert(decoded.type === "v4");
                const phases = [...decoded.value.txChangesBefore];
                const belongs = (c: xdr.LedgerEntryChange) =>
                  (c.type === "ledgerEntryState" ||
                    c.type === "ledgerEntryUpdated") &&
                  c.value.data.type === "account" &&
                  c.value.data.value.accountId.toXDR("base64") === id;
                const index = variant === "sponsor-prestate"
                  ? phases.findIndex((c) =>
                    belongs(c) && c.type === "ledgerEntryState"
                  )
                  : phases.findLastIndex((c) =>
                    belongs(c) && c.type === "ledgerEntryUpdated"
                  );
                assert(index >= 0);
                if (variant === "missing-sponsor-cleanup") {
                  assert(
                    index >= 3 && belongs(phases[index - 1]) &&
                      phases[index - 1].type === "ledgerEntryState",
                  );
                  phases.splice(index - 1, 2);
                } else {
                  const original = phases[index];
                  assert(
                    original.type === "ledgerEntryState" ||
                      original.type === "ledgerEntryUpdated",
                  );
                  const object = original.value.toXdrObject();
                  assert(
                    object.data.type === 0 && object.data.account.ext.v === 1 &&
                      object.data.account.ext.v1.ext.v === 2,
                  );
                  object.data.account.ext.v1.ext.v2.numSponsoring += 1;
                  const changed = xdr.LedgerEntry.fromXdrObject(object);
                  phases[index] = original.type === "ledgerEntryState"
                    ? xdr.LedgerEntryChange.ledgerEntryState(changed)
                    : xdr.LedgerEntryChange.ledgerEntryUpdated(changed);
                }
                stored.resultMetaXdr = b64(
                  xdr.TransactionMeta.v4(
                    xdr.TransactionMetaV4.fromXdrObject({
                      ...decoded.value.toXdrObject(),
                      txChangesBefore: phases.map((c) => c.toXdrObject()),
                    }),
                  ).toXDR(),
                );
                await assertRejects(
                  () => model.snapshots.restore(forged),
                  RPC_ERROR.INVALID_SNAPSHOT,
                );
                assertEquals(await model.snapshots.capture(), applied);
              }
            }
            if (row.definition.sponsoredPreauth) {
              const roles = new Set([
                row.sourceAddress,
                row.payerAddress,
                row.actorAddress,
              ]);
              if (row.definition.combinedState) {
                assert(row.entrySponsorAddress && row.signerSponsorAddress);
                assert(row.entrySponsorAddress !== row.signerSponsorAddress);
                assert(row.addresses.includes(row.entrySponsorAddress));
                assert(row.addresses.includes(row.signerSponsorAddress));
              }
              // An unchanged account-entry sponsor needs no cleanup phase;
              // only matching key sponsors belong to this Native proof.
              const sponsors = row.addresses.filter((address) =>
                !roles.has(address) &&
                (!row.definition.combinedState ||
                  address === row.signerSponsorAddress)
              );
              assertEquals(
                sponsors.length,
                row.definition.signerSponsorRole
                  ? 0
                  : row.definition.externalSponsors ?? 1,
              );
              for (const sponsor of sponsors) {
                const sponsorId = xdr.LedgerEntry.fromXDR(
                  raw(row.accountsBefore[row.addresses.indexOf(sponsor)]),
                );
                assert(sponsorId.data.type === "account");
                const id = sponsorId.data.value.accountId.toXDR("base64");
                for (
                  const variant of [
                    "missing-sponsor",
                    "sponsor-prestate",
                    "sponsor-counter",
                  ] as const
                ) {
                  const forged = structuredClone(applied),
                    stored = forged.ledgers[0].transactions[0];
                  const decoded = xdr.TransactionMeta.fromXDR(
                    stored.resultMetaXdr,
                    "base64",
                  );
                  assert(decoded.type === "v4");
                  let phases = [...decoded.value.txChangesBefore];
                  const external = (c: xdr.LedgerEntryChange) =>
                    (c.type === "ledgerEntryState" ||
                      c.type === "ledgerEntryUpdated") &&
                    c.value.data.type === "account" &&
                    c.value.data.value.accountId.toXDR("base64") === id;
                  if (variant === "missing-sponsor") {
                    phases = phases.filter((c) => !external(c));
                  } else {
                    const index = phases.findIndex((c) =>
                      external(c) &&
                      c.type === (variant === "sponsor-prestate"
                          ? "ledgerEntryState"
                          : "ledgerEntryUpdated")
                    );
                    assert(index >= 0);
                    const entry = phases[index];
                    assert(
                      entry.type === "ledgerEntryState" ||
                        entry.type === "ledgerEntryUpdated",
                    );
                    const object = entry.value.toXdrObject();
                    assert(
                      object.data.type === 0 &&
                        object.data.account.ext.v === 1 &&
                        object.data.account.ext.v1.ext.v === 2,
                    );
                    object.data.account.ext.v1.ext.v2.numSponsoring += 1;
                    const changed = xdr.LedgerEntry.fromXdrObject(object);
                    phases[index] = entry.type === "ledgerEntryState"
                      ? xdr.LedgerEntryChange.ledgerEntryState(changed)
                      : xdr.LedgerEntryChange.ledgerEntryUpdated(changed);
                  }
                  stored.resultMetaXdr = b64(
                    xdr.TransactionMeta.v4(
                      xdr.TransactionMetaV4.fromXdrObject({
                        ...decoded.value.toXdrObject(),
                        txChangesBefore: phases.map((c) => c.toXdrObject()),
                      }),
                    ).toXDR(),
                  );
                  const rejected = await assertRejects(
                    () => model.snapshots.restore(forged),
                    RPC_ERROR.INVALID_SNAPSHOT,
                  );
                  assert(
                    rejected.meta.cause !== undefined,
                    "Rejected native proof preserves its diagnostic cause",
                  );
                  assertEquals(await model.snapshots.capture(), applied);
                }
              }
            }

            if (row.followup) {
              const next = row.followup;
              assert(
                row.definition.persistentFallback && row.fallbackSignerAddress,
              );
              assertEquals(next.accountsBefore, row.accountsAfter);
              assertEquals(
                next.configurationLedgerEntries,
                row.configurationLedgerEntries,
              );
              assertEquals(row.duplicateSubmission?.status, "TRY_AGAIN_LATER");
              // Core transaction admission and RPC retained-history dedup are
              // distinct APIs (task1116 R02); neither status substitutes for the other.
              const duplicate = await model.call("sendTransaction", {
                transaction: b64(raw(row.envelopeXdr)),
              });
              assert("status" in duplicate);
              assertEquals(duplicate.status, "DUPLICATE");
              assertEquals(await model.snapshots.capture(), applied);
              const nextHeader = xdr.LedgerHeader.fromXDR(
                raw(next.closedHeaderXdr),
              );
              const applyNext = async () => {
                const nextSubmitted = await model.call("sendTransaction", {
                  transaction: b64(raw(next.envelopeXdr)),
                });
                assert("status" in nextSubmitted && "hash" in nextSubmitted);
                assertEquals(nextSubmitted.status, "PENDING");
                assert(typeof nextSubmitted.hash === "string");
                await model.close({ timestamp: nextHeader.scpValue.closeTime });
                await resultingAccounts(env, next);
                const state = await model.snapshots.capture();
                assertEquals(state.ledgers.length, 2);
                assertEquals(state.ledgers[1].transactions.length, 1);
                const stored = state.ledgers[1].transactions[0];
                assertEquals(stored.status, "SUCCESS");
                assertEquals(stored.envelopeXdr, b64(raw(next.envelopeXdr)));
                const rpcNext = await model.server.getTransaction(
                  nextSubmitted.hash,
                );
                assert(rpcNext.status !== "NOT_FOUND");
                assertEquals(hex(rpcNext.resultXdr.toXDR()), next.resultXdr);
                const metaNext = xdr.TransactionMeta.fromXDR(
                  raw(next.resultMetaXdr),
                );
                assert(
                  metaNext.type === "v4" && rpcNext.resultMetaXdr.type === "v4",
                );
                assertEquals(
                  coreChangeGroups(rpcNext.resultMetaXdr.value.txChangesBefore),
                  coreChangeGroups(metaNext.value.txChangesBefore),
                );
                assertEquals(
                  coreChangeGroups(rpcNext.resultMetaXdr.value.txChangesAfter),
                  coreChangeGroups(metaNext.value.txChangesAfter),
                );
                return state;
              };
              const final = await applyNext();
              await model.snapshots.restore(
                await model.snapshots.import(
                  await model.snapshots.export(final),
                ),
              );
              assertEquals(await model.snapshots.capture(), final);
              const fork = await model.snapshots.fork();
              try {
                assertEquals(await fork.snapshots.capture(), final);
              } finally {
                await fork.dispose();
              }
              // Restore the actual post-failure state and authorize again;
              // never import a replacement account to make the later call pass.
              await model.snapshots.restore(applied);
              await resultingAccounts(env, row);
              assertEquals(await applyNext(), final);
              return;
            }

            for (const address of row.addresses) {
              const entry = (await env.accounts.get(address))!.toXdrObject();
              assert(entry.data.type === 0);
              entry.data.account.thresholds = new Uint8Array([0, 3, 3, 3]);
              await env.accounts.import(xdr.LedgerEntry.fromXdrObject(entry), {
                onExists: "replace",
              });
            }
            const history = await model.snapshots.capture();
            await model.snapshots.restore(
              await model.snapshots.import(
                await model.snapshots.export(history),
              ),
            );
            assertEquals(await model.snapshots.capture(), history);
            const fork = await model.snapshots.fork();
            try {
              assertEquals(await fork.snapshots.capture(), history);
            } finally {
              await fork.dispose();
            }
            await model.snapshots.restore(pending);
            await model.close({ timestamp: closed.scpValue.closeTime });
            assertEquals(await model.snapshots.capture(), applied);
          } finally {
            await env.dispose();
          }
        });
      }
    });
  }
  describe(`Native cleanup verifier failures P${profile.protocol}`, () => {
    for (
      const row of [
        corpus.cases.find((item) =>
          item.protocol === profile.protocol &&
          item.name === "preauth-inner-restore-success"
        ),
        ordinaryCorpus.cases.find((item) =>
          item.protocol === profile.protocol &&
          item.name === "ordinary-preauth-inner-restore"
        ),
        ordinaryCorpus.cases.find((item) =>
          item.protocol === profile.protocol &&
          item.name === "ordinary-preauth-actor-restore"
        ),
        ordinaryCorpus.cases.find((item) =>
          item.protocol === profile.protocol &&
          item.name === "ordinary-preauth-missing-actor-restore"
        ),
      ]
    ) {
      assert(row);
      it(`rejects missing or false Native cleanup verification without replacing retained state: ${row.name}`, async () => {
        const env = await Env.create({
          profile,
          networkPassphrase: corpus.networkPassphrase,
          enforceTimeout: false,
        });
        try {
          await setup(env, row, false);
          // Exercise the legacy per-transaction cleanup proof boundary explicitly.
          // Fresh default whole-batch proof failures have separate native controls.
          await env.testing.network.configure({
            classic_planning_context: null,
            parallel_planning_context: null,
          });
          const model = new RpcModel(env, { autoClose: false });
          const submitted = await model.call("sendTransaction", {
            transaction: b64(raw(row.envelopeXdr)),
          });
          assert(typeof submitted === "object" && submitted !== null);
          assert("status" in submitted);
          assertEquals(submitted.status, "PENDING");
          const closed = xdr.LedgerHeader.fromXDR(raw(row.closedHeaderXdr));
          await model.close({ timestamp: closed.scpValue.closeTime });
          await resultingAccounts(env, row);
          const applied = await model.snapshots.capture();
          assertEquals(
            applied.ledgers[0].transactions[0].envelopeXdr,
            b64(raw(row.envelopeXdr)),
          );
          assertEquals(
            applied.ledgers[0].transactions[0].resultXdr,
            b64(raw(row.resultXdr)),
          );
          const snapshots = env[rpcOwnerAccess]().world.snapshots;
          const fork = snapshots.fork.bind(snapshots);
          for (const mode of ["missing", "false"] as const) {
            const observed: {
              envelope: string;
              changes: number;
              ledger: number;
              timestamp: string;
            }[] = [];
            const reject: NonNullable<RpcHostPort["verifySignerCleanup"]> = (
              envelope,
              changes,
              context,
            ) => {
              observed.push({
                envelope: hex(envelope.toXDR()),
                changes: changes.length,
                ledger: context.ledger,
                timestamp: String(context.timestamp),
              });
              return Promise.resolve(false);
            };
            {
              using _fault = stub(snapshots, "fork", async (...args) => {
                const child = await fork(...args);
                Object.defineProperty(child, "verifySignerCleanup", {
                  configurable: true,
                  value: mode === "missing" ? undefined : reject,
                });
                return child;
              });
              await assertRejects(
                () => model.snapshots.restore(applied),
                RPC_ERROR.INVALID_SNAPSHOT,
              );
              assertEquals(observed.length, mode === "missing" ? 0 : 1);
              if (mode === "false") {
                assertEquals(observed[0].envelope, row.envelopeXdr);
                assert(observed[0].changes >= 4);
                assertEquals(observed[0].ledger, applied.ledgers[0].sequence);
                assertEquals(
                  observed[0].timestamp,
                  applied.ledgers[0].timestamp,
                );
              }
              assertEquals(await model.snapshots.capture(), applied);
            }
          }
          await model.snapshots.restore(applied);
          assertEquals(await model.snapshots.capture(), applied);
        } finally {
          await env.dispose();
        }
      });
    }
  });
}
