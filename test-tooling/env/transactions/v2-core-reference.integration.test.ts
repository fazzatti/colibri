/** Exact retained Core witnesses through public Env validation and application. */
import { assert, assertEquals } from "@std/assert";
import { stub } from "@std/testing/mock";
import { host28Engine } from "@colibri/test-ledger-engines";
import { recordColibriTests } from "colibri-internal/tests/recorder/suite.ts";
import { coreBytes } from "colibri-internal/tests/env/core-comparison.ts";
import { StrKey, xdr } from "stellar-sdk";
import { Env } from "@/env/env.ts";
import {
  createEngineProfile,
  currentEngine,
  type EngineManifest,
} from "@/env/engine/profiles.ts";
import { b64, hex, sha } from "@/env/engine/codec.ts";

interface Witness {
  protocol: number;
  name: string;
  kind: string;
  expectedAdmissionAccepted: boolean;
  envelopeHex: string;
  admissionHeaderHex: string;
  validationLedger: number;
  sourceBeforeHex: string;
  sourceAfterHex: string;
  configurationEntryHex: string[];
  coreResultHex: string;
  enforceTimeout: boolean;
  closedHeaderHex: string | null;
  resultMetaHex: string | null;
}
const encoded = await Deno.readFile(
  new URL(
    import.meta.resolve(
      "colibri-internal/env-engine/fixtures/soroban-v2-public-core-reference.json",
    ),
  ),
);
assertEquals(
  hex(sha(encoded)),
  "610d0da836d28864f9ae23e3e0e741a8f2fdf1db3e7e0273892c43fa9906c39c",
);
const corpus = JSON.parse(new TextDecoder().decode(encoded)) as {
  schema: number;
  coreRevision: string;
  coreSha256: string;
  testingHighLimits: boolean;
  networkPassphrase: string;
  networkIdHex: string;
  casesPerProtocol: number;
  caseNames: string[];
  cases: Witness[];
};
assertEquals(corpus.schema, 1);
assertEquals(corpus.coreRevision, "a9d72b0cac3a89ebbcf926af449ac73089e0f8f7");
assertEquals(
  corpus.coreSha256,
  "1555378719cc9688a781fd40a749b027a6d3a0316a7bbd2cbe9aa74a80c91ab0",
);
assertEquals(corpus.testingHighLimits, true);
assertEquals(corpus.casesPerProtocol, 64);
assertEquals(corpus.cases.length, 128);
assertEquals(
  hex(sha(new TextEncoder().encode(corpus.networkPassphrase))),
  corpus.networkIdHex,
);

const privateRoot = Deno.env.get("COLIBRI_CONTRACT_AUTH_ARTIFACT_ROOT");
const profiles = privateRoot
  ? await Promise.all(
    ([[28, "28.0.2"], [29, "29.0.1"]] as const).map(
      async ([protocol, version]) => {
        const stem = `${privateRoot}/artifacts-p${protocol}/host-${
          version.replaceAll(".", "-")
        }`;
        const manifest = JSON.parse(
          await Deno.readTextFile(`${stem}.json`),
        ) as EngineManifest;
        assertEquals(manifest.protocol, protocol);
        assertEquals(manifest.host, version);
        const compressed = await Deno.readFile(`${stem}.wasm.gz`);
        return createEngineProfile(manifest, () =>
          Promise.resolve(b64(compressed)));
      },
    ),
  )
  : [host28Engine, currentEngine];
const output = Deno.env.get("COLIBRI_V2_PUBLIC_REFERENCE_RESULTS");
const selectedNames = Deno.env.get("COLIBRI_V2_PUBLIC_REFERENCE_NAMES")?.split(
  ",",
);
if (selectedNames) {
  assert(
    selectedNames.length > 0 &&
      new Set(selectedNames).size === selectedNames.length,
  );
  for (const name of selectedNames) assert(corpus.caseNames.includes(name));
}
const observations: Record<string, unknown>[] = [];
const { describe, it, beforeAll, afterAll } = recordColibriTests(
  import.meta.url,
);

function codeKey(entry: xdr.LedgerEntry): xdr.LedgerKey {
  assert(entry.data.type === "contractCode");
  return xdr.LedgerKey.contractCode(
    new xdr.LedgerKeyContractCode({ hash: entry.data.value.hash }),
  );
}

for (const profile of profiles) {
  const cases = corpus.cases.filter((row) => row.protocol === profile.protocol);
  assertEquals(cases.map((row) => row.name), corpus.caseNames);
  assertEquals(new Set(cases.map((row) => row.name)).size, 64);
  describe(`Original public Env V2/Core witnesses P${profile.protocol}`, () => {
    const worlds = new Map<boolean, Env>();
    const expectedCoreTtls = new Map<string, xdr.LedgerEntry>();
    beforeAll(async () => {
      // The original time-bound witnesses use an explicit local-clock policy.
      // Storage-bearing uploads belong to the other lane and retain their actual
      // previous Env writes; no Core poststate is imported to manufacture parity.
      for (const enforceTimeout of [false, true]) {
        worlds.set(
          enforceTimeout,
          await Env.create({
            profile,
            networkPassphrase: corpus.networkPassphrase,
            enforceTimeout,
          }),
        );
      }
    });
    afterAll(async () => {
      for (const env of worlds.values()) await env.dispose();
    });
    for (
      const row of cases.filter((row) =>
        !selectedNames || selectedNames.includes(row.name)
      )
    ) {
      it(row.name, async () => {
        const observed: Record<string, unknown> = {
          protocol: row.protocol,
          name: row.name,
          status: "INCOMPLETE",
          envelopeSha256: hex(sha(coreBytes(row.envelopeHex))),
          coreResultHex: row.coreResultHex,
          expectedAdmissionAccepted: row.expectedAdmissionAccepted,
        };
        observations.push(observed);
        try {
          const env = worlds.get(row.enforceTimeout);
          assert(env);
          assertEquals(env.auth, { envelope: "enforce", contract: "enforce" });
          const header = xdr.LedgerHeader.fromXDR(
            coreBytes(row.admissionHeaderHex),
          );
          assertEquals(header.ledgerVersion, profile.protocol);
          let localMillis = Number(header.scpValue.closeTime) * 1000;
          // Only this test's Date.now input changes; no OS clock or guard changes.
          using _clock = stub(Date, "now", () => localMillis);
          await env.testing.ledger.set({
            sequence: header.ledgerSeq,
            timestamp: header.scpValue.closeTime,
          });
          await env.testing.network.configure({
            base_fee: BigInt(header.baseFee),
            base_reserve: BigInt(header.baseReserve),
          });
          const entries = row.configurationEntryHex.map((value) =>
            xdr.LedgerEntry.fromXDR(coreBytes(value))
          );
          assertEquals(entries.length, 13);
          await env.testing.network.loadConfiguration({
            configSettingEntries: entries.map((entry) => {
              assert(entry.data.type === "configSetting");
              return entry.data.value;
            }),
            ledgerEntries: entries,
            provenance: {
              label: "Retained actual Core V2 witness",
              ledger: header.ledgerSeq,
            },
          });
          const source = xdr.LedgerEntry.fromXDR(
            coreBytes(row.sourceBeforeHex),
          );
          assert(source.data.type === "account");
          const address = StrKey.encodeEd25519PublicKey(
            source.data.value.accountId.value.toBytes(),
          );
          await env.accounts.import(source, { onExists: "replace" });
          const envelope = xdr.TransactionEnvelope.fromXDR(
            coreBytes(row.envelopeHex),
          );
          assertEquals(hex(envelope.toXDR()), row.envelopeHex);
          const core = xdr.TransactionResult.fromXDR(
            coreBytes(row.coreResultHex),
          );
          const before = await env.snapshots.capture();
          const admission = await env.transactions.validate(
            envelope,
            "admission",
          );
          assertEquals(admission.accepted, row.expectedAdmissionAccepted);
          assertEquals((await env.snapshots.capture()).bytes, before.bytes);
          observed.admissionCompared = true;
          if (row.name === "ledger-min-at") {
            // The original red specifically distinguishes current-world direct
            // validation from next-ledger admission and collection.
            assertEquals(
              (await env.transactions.validate(envelope)).accepted,
              false,
            );
            const collected = await env.transactions.validate(
              envelope,
              "collection",
            );
            assert(collected.accepted);
            assertEquals(collected.collectable, true);
            assertEquals((await env.snapshots.capture()).bytes, before.bytes);
            observed.publicContextIsolationCompared = true;
          }
          if (!admission.accepted) {
            assertEquals(admission.admissionFeeQuote, core.feeCharged);
            const rejected = new xdr.TransactionResult({
              feeCharged: 0n,
              result: core.result,
              ext: core.ext,
            });
            assertEquals(admission.transactionResult.toXDR(), rejected.toXDR());
            await env.testing.ledger.set({ sequence: row.validationLedger });
            const unchanged = await env.snapshots.capture();
            const applied = await env.transactions.apply(envelope);
            assertEquals(applied.phase, "rejected");
            assertEquals(applied.success, false);
            assertEquals(applied.transactionResult.toXDR(), rejected.toXDR());
            assertEquals(
              (await env.snapshots.capture()).bytes,
              unchanged.bytes,
            );
            observed.noMutationOrDebit = true;
          } else {
            assert(row.closedHeaderHex && row.resultMetaHex);
            const closed = xdr.LedgerHeader.fromXDR(
              coreBytes(row.closedHeaderHex),
            );
            assertEquals(closed.ledgerSeq, row.validationLedger);
            localMillis = Number(closed.scpValue.closeTime) * 1000;
            await env.testing.ledger.set({
              sequence: closed.ledgerSeq,
              timestamp: closed.scpValue.closeTime,
            });
            const applied = await env.transactions.apply(envelope);
            assert(applied.phase === "applied" && applied.success);
            assertEquals(applied.transactionResult.toXDR(), core.toXDR());
            assertEquals(applied.fees.charged, core.feeCharged);
            const after = await env.accounts.get(address);
            assert(after?.data.type === "account");
            assertEquals(hex(after.toXDR()), row.sourceAfterHex);
            assertEquals(
              after.data.value.balance,
              source.data.value.balance - core.feeCharged,
            );
            const metadata = xdr.TransactionMeta.fromXDR(
              coreBytes(row.resultMetaHex),
            );
            assert(metadata.type === "v4");
            const changes = metadata.value.operations.flatMap((op) =>
              op.changes
            );
            for (const change of changes) {
              if (
                (change.type === "ledgerEntryCreated" ||
                  change.type === "ledgerEntryUpdated" ||
                  change.type === "ledgerEntryState") &&
                change.value.data.type === "ttl"
              ) {
                expectedCoreTtls.set(
                  hex(change.value.data.value.keyHash.toBytes()),
                  change.value,
                );
              }
            }
            for (const change of changes) {
              if (
                (change.type === "ledgerEntryCreated" ||
                  change.type === "ledgerEntryUpdated") &&
                change.value.data.type === "contractCode"
              ) {
                const entry = change.value;
                const [view] = await env.storage.inspect([codeKey(entry)]);
                assert(view.state === "live");
                assertEquals(view.entry.toXDR(), entry.toXDR());
                const keyHash = hex(sha(codeKey(entry).toXDR()));
                const ttl = expectedCoreTtls.get(keyHash);
                assert(ttl, "a prior or current actual Core TTL is required");
                assert(view.ttlEntry);
                assertEquals(view.ttlEntry.toXDR(), ttl.toXDR());
                observed.exactCodeAndTtlCompared = true;
              }
            }
            observed.exactAppliedResultFeesAndSourceCompared = true;
          }
          assertEquals(hex(envelope.toXDR()), row.envelopeHex);
          assertEquals(
            hex((await env.accounts.get(address))!.toXDR()),
            row.sourceAfterHex,
          );
          observed.applicationCompared = true;
          observed.status = "PASS";
        } catch (cause) {
          observed.status = "FAIL";
          observed.error = cause instanceof Error
            ? cause.message
            : String(cause);
          throw cause;
        } finally {
          if (output) {
            await Deno.writeTextFile(output, JSON.stringify(observed) + "\n", {
              append: true,
            });
          }
        }
      });
    }
  });
}
