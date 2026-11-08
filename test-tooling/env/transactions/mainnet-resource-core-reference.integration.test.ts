/** Original signed Mainnet-limit Core witnesses; admission and application stay distinct. */
import { assert, assertEquals } from "@std/assert";
import { host28Engine } from "@colibri/test-ledger-engines";
import { recordColibriTests } from "colibri-internal/tests/recorder/suite.ts";
import { StrKey, xdr } from "stellar-sdk";
import { Env } from "@/env/env.ts";
import { b64, hex, sha } from "@/env/engine/codec.ts";
import {
  createEngineProfile,
  currentEngine,
  type EngineManifest,
} from "@/env/engine/profiles.ts";

interface Context {
  protocol: number;
  mode: "mainnet" | "mainnet-cli" | "integer";
  headerXdr: string;
  configuration: string[];
}
interface Witness {
  stage: "admission" | "application";
  protocol: number;
  name: string;
  context: string;
  envelopeXdr: string;
  envelopeSha256: string;
  sourceBefore: string;
  headerXdr?: string;
  status?: "PENDING" | "ERROR";
  errorXdr?: string | null;
  closedHeaderXdr?: string;
  coreStatus?: "SUCCESS" | "FAILED";
  resultXdr?: string;
  resultMetaXdr?: string;
  sourceAfter?: string;
  codeAfter?: string | null;
  ttlAfter?: string | null;
}
const bytes = await Deno.readFile(
  new URL(import.meta.resolve(
    "colibri-internal/env-engine/fixtures/mainnet-resource-core-reference.json",
  )),
);
assertEquals(
  hex(sha(bytes)),
  "b52890eb9b157ab711bd243700ec2dd61e3bc85f47f37b7cb2ef53f476a9a9bb",
);
const corpus = JSON.parse(new TextDecoder().decode(bytes)) as {
  schema: number;
  coreRevision: string;
  coreSha256: string;
  testingHighLimits: boolean;
  mainnetSourceLedger: number;
  mainnetSourceProtocol: number;
  networkPassphrase: string;
  contexts: Record<string, Context>;
  cases: Witness[];
};
assertEquals(corpus.schema, 1);
assertEquals(corpus.coreRevision, "a9d72b0cac3a89ebbcf926af449ac73089e0f8f7");
assertEquals(
  corpus.coreSha256,
  "380ab48642bd5ad59f6c3e9fce51413ebc03981c4c4b37917d68104121333e14",
);
assertEquals(corpus.testingHighLimits, false);
assertEquals(corpus.mainnetSourceLedger, 65073731);
assertEquals(corpus.mainnetSourceProtocol, 29);
assertEquals(corpus.cases.length, 84);
assertEquals(
  new Set(corpus.cases.map((r) => `${r.protocol}:${r.name}`)).size,
  84,
);
const root = Deno.env.get("COLIBRI_CONTRACT_AUTH_ARTIFACT_ROOT");
const profiles = root
  ? await Promise.all(
    ([[28, "28-0-2"], [29, "29-0-1"]] as const).map(
      async ([protocol, version]) => {
        const stem = `${root}/artifacts-p${protocol}/host-${version}`;
        const manifest = JSON.parse(
          await Deno.readTextFile(stem + ".json"),
        ) as EngineManifest;
        assertEquals(manifest.protocol, protocol);
        const compressed = await Deno.readFile(stem + ".wasm.gz");
        return createEngineProfile(manifest, () =>
          Promise.resolve(b64(compressed)));
      },
    ),
  )
  : [host28Engine, currentEngine];
const { describe, it, beforeAll, afterAll } = recordColibriTests(
  import.meta.url,
);
function entries(context: Context) {
  return context.configuration.map((encoded) =>
    xdr.LedgerEntry.fromXDR(encoded, "base64")
  );
}
function setting(entry: xdr.LedgerEntry) {
  assert(entry.data.type === "configSetting");
  return entry.data.value;
}
for (const profile of profiles) {
  describe(`Recorded Mainnet resource boundaries P${profile.protocol}`, () => {
    let env: Env;
    beforeAll(async () => {
      env = await Env.create({
        profile,
        networkPassphrase: corpus.networkPassphrase,
      });
      const pristine = await env.testing.network.getConfiguration();
      assertEquals(pristine.configSettingEntries.length, 19);
      assert(
        pristine.provenance.label.includes("mainnet-65073731-clean-window-v1"),
      );
      const original = entries(corpus.contexts[`p${profile.protocol}-mainnet`])
        .map(setting);
      // Twelve static ceilings/cost tables agree. Core's populated-state pricing
      // window is deliberately different from a pristine portable world.
      const resourceIds = new Set([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 15]);
      for (
        const expected of original.filter((s) =>
          resourceIds.has(s.toXdrObject().configSettingID)
        )
      ) {
        const actual = pristine.configSettingEntries.find((s) =>
          s.type === expected.type
        );
        assertEquals(actual?.toXDR(), expected.toXDR());
      }
      const controlled = entries(
        corpus.contexts[`p${profile.protocol}-integer`],
      ).map(setting);
      for (const expected of original) {
        const actual = controlled.find((s) => s.type === expected.type);
        assert(actual);
        if (expected.type === "configSettingLiveSorobanStateSizeWindow") {
          continue;
        }
        if (expected.type === "configSettingContractComputeV0") {
          assert(actual.type === expected.type);
          assertEquals(actual.value.toXdrObject(), {
            ...expected.value.toXdrObject(),
            ledgerMaxInstructions: 0xffff_ffffn,
          });
        } else if (expected.type === "configSettingContractLedgerCostV0") {
          assert(actual.type === expected.type);
          assertEquals(actual.value.toXdrObject(), {
            ...expected.value.toXdrObject(),
            ledgerMaxDiskReadBytes: 0xffff_ffff,
            ledgerMaxWriteBytes: 0xffff_ffff,
          });
        } else assertEquals(actual.toXDR(), expected.toXDR());
      }
    });
    afterAll(async () => {
      await env?.dispose();
    });
    const selected = corpus.cases.filter((r) =>
      r.protocol === profile.protocol
    );
    assertEquals(selected.length, 42);
    assertEquals(selected.filter((r) => r.stage === "application").length, 6);
    for (const row of selected) {
      it(row.name, async () => {
        await env.reset();
        const context = corpus.contexts[row.context];
        assertEquals(context.protocol, profile.protocol);
        const opening = xdr.LedgerHeader.fromXDR(
          row.headerXdr ?? context.headerXdr,
          "base64",
        );
        assertEquals(opening.ledgerVersion, profile.protocol);
        await env.testing.ledger.set({
          sequence: opening.ledgerSeq,
          timestamp: opening.scpValue.closeTime,
        });
        await env.testing.network.configure({
          base_fee: BigInt(opening.baseFee),
          base_reserve: BigInt(opening.baseReserve),
        });
        if (row.stage === "application") {
          // Only application loads exact Core state, including its dynamic window.
          const configuration = entries(context);
          await env.testing.network.loadConfiguration({
            configSettingEntries: configuration.map(setting),
            ledgerEntries: configuration,
            provenance: {
              label: "Actual Core Mainnet resources and current-state window",
              ledger: opening.ledgerSeq,
            },
          });
        }
        const source = xdr.LedgerEntry.fromXDR(row.sourceBefore, "base64");
        assert(source.data.type === "account");
        await env.accounts.import(source);
        assertEquals(env.inspect().config.envelope_auth, "enforce");
        assertEquals(env.inspect().config.contract_auth, "enforce");
        const envelope = xdr.TransactionEnvelope.fromXDR(
          row.envelopeXdr,
          "base64",
        );
        assertEquals(hex(sha(envelope.toXDR())), row.envelopeSha256);
        if (row.stage === "admission") {
          const before = await env.snapshots.capture();
          const validation = await env.transactions.validate(
            envelope,
            "admission",
          );
          assertEquals(validation.accepted, row.status === "PENDING");
          if (row.status === "ERROR") {
            assert(!validation.accepted && row.errorXdr);
            const core = xdr.TransactionResult.fromXDR(row.errorXdr, "base64");
            assertEquals(validation.admissionFeeQuote, core.feeCharged);
            assertEquals(
              validation.transactionResult.result.toXDR(),
              core.result.toXDR(),
            );
            assertEquals(validation.transactionResult.feeCharged, 0n);
          }
          assertEquals((await env.snapshots.capture()).bytes, before.bytes);
        } else {
          assert(row.closedHeaderXdr && row.resultXdr && row.resultMetaXdr);
          const closed = xdr.LedgerHeader.fromXDR(
            row.closedHeaderXdr,
            "base64",
          );
          await env.testing.ledger.set({
            sequence: closed.ledgerSeq,
            timestamp: closed.scpValue.closeTime,
          });
          const applied = await env.transactions.apply(envelope);
          assertEquals(applied.phase, "applied");
          assertEquals(applied.success, row.coreStatus === "SUCCESS");
          assertEquals(
            applied.transactionResult.toXDR("base64"),
            row.resultXdr,
          );
          const meta = xdr.TransactionMeta.fromXDR(row.resultMetaXdr, "base64");
          assert(meta.type === "v4");
          // On these protocols the refund happens after transaction metadata
          // finalization. Compare actual closed-ledger queries, not a reserved
          // balance extracted from txChangesBefore/After or a synthesized refund.
          assert(row.sourceAfter);
          const expectedAccount = xdr.LedgerEntry.fromXDR(
            row.sourceAfter,
            "base64",
          );
          assert(expectedAccount.data.type === "account");
          assertEquals(
            expectedAccount.data.value.accountId.toXDR(),
            source.data.value.accountId.toXDR(),
          );
          const address = StrKey.encodeEd25519PublicKey(
            source.data.value.accountId.value.toBytes(),
          );
          assertEquals(
            (await env.accounts.get(address))?.toXDR(),
            expectedAccount.toXDR(),
          );
          assert(envelope.type === "envelopeTypeTx");
          const operation = envelope.value.tx.operations[0].body;
          assert(operation.type === "invokeHostFunction");
          const host = operation.value.hostFunction;
          assert(host.type === "hostFunctionTypeUploadContractWasm");
          const code = xdr.LedgerKey.contractCode(
            new xdr.LedgerKeyContractCode({ hash: sha(host.value) }),
          );
          const inspected = (await env.storage.inspect([code]))[0];
          const stored = row.codeAfter
            ? xdr.LedgerEntry.fromXDR(row.codeAfter, "base64")
            : null;
          assertEquals(!!stored, row.coreStatus === "SUCCESS");
          assertEquals(inspected.state, stored ? "live" : "missing");
          if (stored) {
            assert(inspected.state === "live");
            assertEquals(inspected.entry.toXDR(), stored.toXDR());
            assert(row.ttlAfter);
            const ttl = xdr.LedgerEntry.fromXDR(row.ttlAfter, "base64");
            assert(ttl.data.type === "ttl");
            assertEquals(ttl.data.value.keyHash.toBytes(), sha(code.toXDR()));
            assertEquals(inspected.ttlEntry?.toXDR(), ttl.toXDR());
          }
          // Full Core metadata is retained; only these exact state projections
          // and the complete result/fee are claimed as application comparisons.
        }
        assertEquals(envelope.toXDR("base64"), row.envelopeXdr);
      });
    }
  });
}
