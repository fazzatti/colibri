/** Actual Core is the oracle; no RPC/auth doubles or alternative fee payer. */
import { assert, assertEquals } from "@std/assert";
import { Env } from "@colibri/test-tooling/env";
import {
  createEngineProfile,
  currentEngine,
  type EngineManifest,
} from "colibri-env-internal/engine/profiles.ts";
import { b64 } from "colibri-env-internal/engine/codec.ts";
import { host28Engine } from "@colibri/test-ledger-engines";
import { CoreEnv, type CoreEnvOptions } from "@colibri/test-tooling/env/core";
import { recordColibriTests } from "colibri-internal/tests/recorder/suite.ts";
import {
  Account,
  Address,
  Asset,
  Contract,
  Keypair,
  nativeToScVal,
  Operation,
  SorobanDataBuilder,
  TransactionBuilder,
  xdr,
} from "stellar-sdk";

const { describe, it } = recordColibriTests(import.meta.url);
const issuer = Keypair.fromRawEd25519Seed(new Uint8Array(32).fill(81));
const john = Keypair.fromRawEd25519Seed(new Uint8Array(32).fill(82));
const bob = Keypair.fromRawEd25519Seed(new Uint8Array(32).fill(83));
const artifactRoot = Deno.env.get("COLIBRI_CONTRACT_AUTH_ARTIFACT_ROOT");
const profiles = artifactRoot
  ? await Promise.all(
    ([[28, "28.0.2"], [29, "29.0.1"]] as const).map(
      async ([protocol, version]) => {
        const stem = `${artifactRoot}/artifacts-p${protocol}/host-${
          version.replaceAll(".", "-")
        }`;
        const manifest = JSON.parse(
          await Deno.readTextFile(`${stem}.json`),
        ) as EngineManifest;
        assertEquals(manifest.protocol, protocol);
        const compressed = await Deno.readFile(`${stem}.wasm.gz`);
        return createEngineProfile(manifest, () =>
          Promise.resolve(b64(compressed)));
      },
    ),
  )
  : [host28Engine, currentEngine];

async function options(protocolVersion: number): Promise<CoreEnvOptions> {
  const binary = Deno.env.get("COLIBRI_CORE_BINARY");
  const path = Deno.env.get("COLIBRI_CORE_MANIFEST");
  assert(
    binary && path,
    "Explicit qualified Core binary and manifest required",
  );
  const manifest = JSON.parse(await Deno.readTextFile(path));
  assert(
    manifest.testRuntime === "colibri-standalone-v1" ||
      manifest.testRuntime === "colibri-overlay-v1",
    "Canonical configuration/entry queries require the qualified test runtime",
  );
  assert(
    manifest.protocols.includes(28) && manifest.protocols.includes(29),
    "Both supported protocols must be qualified; missing profiles cannot be skipped",
  );
  return { binary, manifest, protocolVersion, testingHighLimits: true };
}

async function loadConfiguration(core: CoreEnv, env: Env): Promise<void> {
  const ids = [
    xdr.ConfigSettingId.configSettingContractMaxSizeBytes,
    xdr.ConfigSettingId.configSettingContractComputeV0,
    xdr.ConfigSettingId.configSettingContractLedgerCostV0,
    xdr.ConfigSettingId.configSettingContractLedgerCostExtV0,
    xdr.ConfigSettingId.configSettingContractHistoricalDataV0,
    xdr.ConfigSettingId.configSettingContractEventsV0,
    xdr.ConfigSettingId.configSettingContractBandwidthV0,
    xdr.ConfigSettingId.configSettingStateArchival,
    xdr.ConfigSettingId.configSettingContractCostParamsCpuInstructions,
    xdr.ConfigSettingId.configSettingContractCostParamsMemoryBytes,
    xdr.ConfigSettingId.configSettingLiveSorobanStateSizeWindow,
    xdr.ConfigSettingId.configSettingContractDataKeySizeBytes,
    xdr.ConfigSettingId.configSettingContractDataEntrySizeBytes,
  ];
  const captured = await core.readLedgerEntries(
    ids.map((configSettingId) =>
      xdr.LedgerKey.configSetting(
        new xdr.LedgerKeyConfigSetting({ configSettingId }),
      )
    ),
  );
  const records = captured.entries.map((entry) => {
    assert(entry?.data.type === "configSetting");
    return entry;
  });
  await env.testing.network.loadConfiguration({
    configSettingEntries: records.map((entry) => {
      assert(entry.data.type === "configSetting");
      return entry.data.value;
    }),
    ledgerEntries: records,
    provenance: {
      label: "Actual Core payer comparison",
      ledger: captured.ledger.sequence,
    },
  });
}

// The initializer now matches Core defaults. Compare the complete native account
// data, including unchanged flags, thresholds, signers and all extensions.
function payerState(account: xdr.AccountEntry) {
  return account.toXDR("base64");
}

describe("Canonical Core and portable payer transaction behavior", () => {
  for (const profile of profiles) {
    it(`matches P${profile.protocol} self-paid trust, later use, transfer, refund and failure`, async () => {
      const opts = await options(profile.protocol);
      const env = await Env.create({
        profile,
        networkPassphrase:
          "Colibri isolated payer comparison ; never a public network",
      });
      let owned: CoreEnv | undefined;
      try {
        const core = owned = await CoreEnv.create({
          ...opts,
          networkPassphrase: env.networkPassphrase,
        });
        assertEquals(core.latest().protocolVersion, profile.protocol);
        // Match Env's documented fixed host ledger reserve. Core's private
        // genesis defaults to 10 XLM; comparing reserve failures with different
        // ledger inputs would produce misleading agreement on error codes.
        await core.upgrade({ baseReserve: 5_000_000 });
        await core.close(BigInt(core.latest().closeTime) + 1n);
        for (const owner of [issuer, john, bob]) {
          const entry = await core.createAccount(owner, "1000");
          await env.accounts.register({
            address: owner.publicKey(),
            balanceStroops: entry.balance,
            sequence: entry.seqNum,
          });
        }
        await loadConfiguration(core, env);
        const state = async (owner: Keypair) => {
          const entry = await env.accounts.get(owner.publicKey());
          assert(entry?.data.type === "account");
          return entry.data.value;
        };
        let compared = 0;
        const compare = async (
          label: string,
          payer: Keypair,
          operation: xdr.Operation,
          success = true,
        ) => {
          const time = BigInt(core.latest().closeTime) + 1n;
          await env.testing.ledger.set({
            sequence: core.latest().sequence + 1,
            timestamp: time,
          });
          const before = await state(payer);
          const make = (op: xdr.Operation) =>
            new TransactionBuilder(
              new Account(payer.publicKey(), before.seqNum.toString()),
              {
                networkPassphrase: env.networkPassphrase,
                fee: "100",
              },
            ).addOperation(op).setTimeout(0);
          const simulation = await env.transactions.simulate(
            make(operation).build().toEnvelope(),
          );
          assert(operation.body.type === "invokeHostFunction");
          const authorized = Operation.invokeHostFunction({
            func: operation.body.value.hostFunction,
            auth: [...simulation.auth],
          });
          const tx = make(authorized).setSorobanData(
            new SorobanDataBuilder(simulation.transactionData).setResourceFee(
              (simulation.resourceFee + 100_000n).toString(),
            ).build(),
          ).build();
          tx.sign(payer);
          const submitted = await core.submit(tx);
          assertEquals(submitted.status, "PENDING", label);
          // Apply exactly the same signed bytes under the same ledger/time/costs.
          const portable = await env.transactions.apply(tx.toEnvelope());
          assert(portable.phase === "applied");
          const closed = await core.close(time);
          assertEquals(closed.protocolVersion, profile.protocol);
          const actual = core.transaction(submitted.hash);
          assert(actual.status !== "NOT_FOUND");
          assertEquals(portable.success, success, label);
          assertEquals(actual.status, success ? "SUCCESS" : "FAILED", label);
          assertEquals(
            portable.transactionResult.toXDR("base64"),
            actual.resultXdr,
            `${label}: canonical result and charged fee`,
          );
          for (const owner of [issuer, john, bob]) {
            assertEquals(
              payerState(await state(owner)),
              payerState(core.account(owner.publicKey())),
              `${label}: payer state`,
            );
          }
          assert(
            portable.fees.refunded > 0n,
            `${label}: exercise an actual refund`,
          );
          const meta = xdr.LedgerCloseMeta.fromXDR(
            closed.metadataXdr,
            "base64",
          );
          assert(meta.type === "v2");
          // P28/P29 Core settles refunds after the whole transaction set. Each
          // comparison closes exactly one transaction; batching is not implied.
          const refund = meta.value.txProcessing[0].postTxApplyFeeProcessing
            .filter((change) =>
              change.type !== "ledgerEntryRemoved" &&
              change.value.data.type === "account" &&
              change.value.data.value.accountId.toXDR("base64") ===
                payer.xdrAccountId().toXDR("base64")
            );
          assertEquals(refund.length, 2);
          assert(
            refund[0].type === "ledgerEntryState" &&
              refund[0].value.data.type === "account",
          );
          assert(
            portable.txChangesAfter[0].type === "ledgerEntryState" &&
              portable.txChangesAfter[0].value.data.type === "account",
          );
          assertEquals(
            payerState(portable.txChangesAfter[0].value.data.value),
            payerState(refund[0].value.data.value),
            `${label}: current pre-refund account`,
          );
          const snapshot = await env.snapshots.capture();
          await env.snapshots.restore(snapshot);
          assertEquals((await env.snapshots.capture()).bytes, snapshot.bytes);
          const evidencePath = Deno.env.get("COLIBRI_PAYER_REFERENCE_RESULTS");
          if (evidencePath) {
            await Deno.writeTextFile(
              evidencePath,
              JSON.stringify({
                protocol: profile.protocol,
                label,
                testingHighLimits: opts.testingHighLimits,
                coreSha256: opts.manifest.sha256,
                envelopeXdr: tx.toEnvelope().toXDR("base64"),
                resultXdr: actual.resultXdr,
                success,
                charged: portable.fees.charged.toString(),
                refunded: portable.fees.refunded.toString(),
                accounts: await Promise.all(
                  [issuer, john, bob].map(async (owner) => ({
                    address: owner.publicKey(),
                    accountXdr: payerState(await state(owner)),
                  })),
                ),
                fullAccountBytesAndRefundPhaseCompared: true,
                snapshotRoundtrip: true,
                originalSignedEnvelopePreserved: true,
              }) + "\n",
              { append: true },
            );
          }
          compared += 1;
          return portable;
        };
        const asset = new Asset("FIFO", issuer.publicKey());
        const issued = new Contract(asset.contractId(env.networkPassphrase));
        const address = (owner: Keypair) =>
          Address.fromString(owner.publicKey()).toScVal();
        const amount = (value: bigint) =>
          nativeToScVal(value, { type: "i128" });
        await compare(
          "issued deployment",
          issuer,
          Operation.createStellarAssetContract({ asset }),
        );
        await compare(
          "John pays for his trustline",
          john,
          issued.call("trust", address(john)),
        );
        assertEquals((await state(john)).numSubEntries, 1);
        await compare(
          "issuer mints",
          issuer,
          issued.call("mint", address(john), amount(100n)),
        );
        await compare(
          "John with subentries remains payer",
          john,
          issued.call("transfer", address(john), address(issuer), amount(25n)),
        );
        await compare(
          "native deployment",
          issuer,
          Operation.createStellarAssetContract({ asset: Asset.native() }),
        );
        const native = new Contract(
          Asset.native().contractId(env.networkPassphrase),
        );
        const transfer = (value: bigint) =>
          native.call("transfer", address(john), address(bob), amount(value));
        await compare(
          "native operation changes its own payer",
          john,
          transfer(123n),
        );
        const before = await state(john), recipient = await state(bob);
        const header = xdr.LedgerHeader.fromXDR(
          core.latest().headerXdr,
          "base64",
        );
        assertEquals(
          header.baseReserve,
          5_000_000,
          "Host ledger reserve must match the comparison",
        );
        const minimum = BigInt(header.baseReserve) *
          BigInt(2 + before.numSubEntries);
        const failed = await compare(
          "pre-operation fee causes included reserve failure",
          john,
          transfer(before.balance - minimum),
          false,
        );
        assertEquals(
          (await state(john)).balance,
          before.balance - failed.fees.charged,
        );
        assertEquals((await state(bob)).balance, recipient.balance);
        assertEquals(failed.changes, []);
        assertEquals(failed.events, []);
        const trustline = xdr.LedgerKey.trustline(
          new xdr.LedgerKeyTrustLine({
            accountId: john.xdrAccountId(),
            asset: asset.toTrustLineXDRObject(),
          }),
        );
        const canonical =
          (await core.readLedgerEntries([trustline])).entries[0];
        const [portable] = await env.storage.inspect([trustline]);
        assert(canonical && portable.state === "live");
        assertEquals(
          portable.entry.toXDR(),
          canonical.toXDR(),
          "Complete final trustline state",
        );
        assertEquals(
          compared,
          7,
          "All cases must execute; none may be skipped or classified as unsupported",
        );
      } finally {
        try {
          await owned?.dispose();
        } finally {
          await env.dispose();
        }
      }
    });
  }
});
