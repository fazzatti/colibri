/** Original Core V2 bodies under independent timeout and creation-time auth policies. */
import { assert, assertEquals } from "@std/assert";
import { stub } from "@std/testing/mock";
import { xdr } from "stellar-sdk";
import { recordColibriTests } from "colibri-internal/tests/recorder/suite.ts";
import { coreBytes } from "colibri-internal/tests/env/core-comparison.ts";
import { Env } from "@/env/env.ts";
import { b64, hex, sha } from "@/env/engine/codec.ts";
import {
  createEngineProfile,
  type EngineManifest,
} from "@/env/engine/profiles.ts";

interface Witness {
  protocol: number;
  name: string;
  envelopeHex: string;
  admissionHeaderHex: string;
  sourceBeforeHex: string;
  configurationEntryHex: string[];
  coreResultHex: string;
  expectedAdmissionAccepted: boolean;
}
const bytes = await Deno.readFile(
  new URL(
    import.meta.resolve(
      "colibri-internal/env-engine/fixtures/soroban-v2-public-core-reference.json",
    ),
  ),
);
assertEquals(
  hex(sha(bytes)),
  "610d0da836d28864f9ae23e3e0e741a8f2fdf1db3e7e0273892c43fa9906c39c",
);
const corpus = JSON.parse(new TextDecoder().decode(bytes)) as {
  networkPassphrase: string;
  cases: Witness[];
};
assertEquals(corpus.cases.length, 128);
const names = [
  "v2-all-zero",
  "ledger-min-above",
  "ledger-max-at",
  "minimum-above-current",
  "age-above-actual-v3",
  "gap-above-actual-v3",
  "time-min-above",
  "time-expired",
  "lower-ledger-before-expired-time",
  "unsigned",
];
const root = Deno.env.get("COLIBRI_CONTRACT_AUTH_ARTIFACT_ROOT");
assert(root, "Qualified private profiles required");
const { describe, it } = recordColibriTests(import.meta.url);
for (const [protocol, version] of [[28, "28-0-2"], [29, "29-0-1"]] as const) {
  const stem = `${root}/artifacts-p${protocol}/host-${version}`;
  const manifest = JSON.parse(
    await Deno.readTextFile(stem + ".json"),
  ) as EngineManifest;
  assertEquals(manifest.protocol, protocol);
  const compressed = await Deno.readFile(stem + ".wasm.gz");
  const profile = createEngineProfile(
    manifest,
    () => Promise.resolve(b64(compressed)),
  );
  const rows = corpus.cases.filter((r) =>
    r.protocol === protocol && names.includes(r.name)
  );
  assertEquals(rows.length, names.length);
  describe(`V2/time/auth policy independence P${protocol}`, () => {
    for (const row of rows) {
      it(
        row.name +
          ": original signed input and pure independently controlled decisions",
        async () => {
          const header = xdr.LedgerHeader.fromXDR(
            coreBytes(row.admissionHeaderHex),
          );
          using _clock = stub(
            Date,
            "now",
            () => Number(header.scpValue.closeTime) * 1000,
          );
          for (const enforceTimeout of [false, true]) {
            for (const envelope of ["enforce", "bypass"] as const) {
              for (const contract of ["enforce", "bypass"] as const) {
                await Env.use({
                  profile,
                  networkPassphrase: corpus.networkPassphrase,
                  enforceTimeout,
                  auth: { envelope, contract },
                }, async (env) => {
                  assertEquals(env.auth, { envelope, contract });
                  await env.testing.ledger.set({
                    sequence: header.ledgerSeq,
                    timestamp: header.scpValue.closeTime,
                  });
                  await env.testing.network.configure({
                    base_fee: BigInt(header.baseFee),
                    base_reserve: BigInt(header.baseReserve),
                  });
                  const entries = row.configurationEntryHex.map((v) =>
                    xdr.LedgerEntry.fromXDR(coreBytes(v))
                  );
                  assertEquals(entries.length, 13);
                  await env.testing.network.loadConfiguration({
                    configSettingEntries: entries.map((e) => {
                      assert(e.data.type === "configSetting");
                      return e.data.value;
                    }),
                    ledgerEntries: entries,
                    provenance: {
                      label:
                        "Original pinned Core V2 policy-independence control",
                      ledger: header.ledgerSeq,
                    },
                  });
                  await env.accounts.import(
                    xdr.LedgerEntry.fromXDR(coreBytes(row.sourceBeforeHex)),
                  );
                  const original = xdr.TransactionEnvelope.fromXDR(
                    coreBytes(row.envelopeHex),
                  );
                  const before = await env.snapshots.capture();
                  const decision = await env.transactions.validate(
                    original,
                    "admission",
                  );
                  const isTimeOnly = row.name === "time-min-above" ||
                    row.name === "time-expired";
                  const expected = row.name === "unsigned"
                    ? envelope === "bypass"
                    : isTimeOnly
                    ? !enforceTimeout
                    : row.expectedAdmissionAccepted;
                  assertEquals(
                    decision.accepted,
                    expected,
                    `${row.name}/time=${enforceTimeout}/envelope=${envelope}/contract=${contract}`,
                  );
                  if (!decision.accepted) {
                    const canonical = xdr.TransactionResult.fromXDR(
                      coreBytes(row.coreResultHex),
                    );
                    assertEquals(
                      decision.transactionResult.result.toXDR(),
                      canonical.result.toXDR(),
                    );
                    assertEquals(
                      decision.admissionFeeQuote,
                      canonical.feeCharged,
                    );
                    assertEquals(decision.transactionResult.feeCharged, 0n);
                  }
                  assertEquals(await env.snapshots.capture(), before);
                  assertEquals(hex(original.toXDR()), row.envelopeHex);
                });
              }
            }
          }
        },
      );
    }
  });
}
