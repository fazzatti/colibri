/** Exact saved Core settings are fixture input; this does not execute Core. */
import {
  assert,
  assertEquals,
  assertNotEquals,
  assertRejects,
} from "@std/assert";
import { host28Engine } from "@colibri/test-ledger-engines";
import { LedgerEntries } from "@colibri/core";
import { recordColibriTests } from "colibri-internal/tests/recorder/suite.ts";
import { xdr } from "stellar-sdk";
import { currentEngine, Env } from "@/env/index.ts";
import { b64, unb64 } from "@/env/engine/codec.ts";
import * as ERROR from "@/env/error.ts";

const { describe, it } = recordColibriTests(import.meta.url);
const fixture: {
  provenance: { label: string; source: string; ledger: number };
  entries: string[];
} = JSON.parse(
  await Deno.readTextFile(
    new URL(
      import.meta.resolve(
        "colibri-internal/env-engine/fixtures/core-29-p29-configuration.json",
      ),
    ),
  ),
);
const entries = () =>
  fixture.entries.map((value) => xdr.ConfigSettingEntry.fromXDR(unb64(value)));
const encoded = (values: readonly xdr.ConfigSettingEntry[]) =>
  values.map((value) => b64(value.toXDR())).sort();

for (const profile of [currentEngine, host28Engine]) {
  describe(`Env captured configuration fixture on protocol ${profile.protocol}`, () => {
    it("loads exact native settings with detached inputs and preserves configuration through snapshots/forks/reset", async () => {
      const env = await Env.create({ profile, seed: "captured-configuration" });
      let fork: Env | undefined;
      try {
        const initial = await env.snapshots.capture();
        const storage = env.storage.digest();
        const synthetic = await env.testing.network.getConfiguration();
        assertEquals(synthetic.kind, "synthetic");
        assertEquals(synthetic.configSettingEntries, []);
        assertEquals(synthetic.configSettingLedgerEntries, []);
        assertEquals(synthetic.ledgerMetadata, "none");
        assertEquals((await env.snapshots.capture()).bytes, initial.bytes);
        const options = {
          configSettingEntries: entries().reverse(),
          provenance: { ...fixture.provenance },
        };
        const loading = env.testing.network.loadConfiguration(options);
        options.configSettingEntries.length = 0;
        options.provenance.label = "caller mutation";
        const captured = await loading;
        assertEquals(captured.kind, "captured");
        assertEquals(captured.ledgerMetadata, "fixture");
        assertEquals(
          captured.configSettingLedgerEntries.map((entry) => ({
            ledger: entry.lastModifiedLedgerSeq,
            ext: entry.ext.type,
          })),
          entries().map(() => ({
            ledger: env.ledger.info().sequence,
            ext: "v0",
          })),
        );
        assertEquals(captured.provenance, fixture.provenance);
        assertEquals(
          encoded(captured.configSettingEntries),
          fixture.entries.toSorted(),
        );
        assert(captured.parameters.cpuCostParams.length > 0);
        assert(captured.parameters.memoryCostParams.length > 0);
        assert(captured.parameters.txMaxInstructions > 0n);
        assertNotEquals(captured.fingerprint, synthetic.fingerprint);
        assertEquals(env.storage.digest(), storage);
        const snapshot = await env.snapshots.capture();
        const view = await env.testing.network.getConfiguration();
        assertEquals(view, captured);
        const exportedBytes = view.configSettingEntries[0].toXDR();
        exportedBytes.fill(0);
        assertEquals(await env.testing.network.getConfiguration(), captured);
        assertEquals((await env.snapshots.capture()).bytes, snapshot.bytes);
        const imported = await env.snapshots.import(snapshot.bytes);
        fork = await env.snapshots.fork(imported);
        assertEquals(await fork.testing.network.getConfiguration(), captured);
        await env.reset();
        assertEquals((await env.snapshots.capture()).bytes, initial.bytes);
        await env.snapshots.restore(imported);
        assertEquals((await env.snapshots.capture()).bytes, snapshot.bytes);
        assertEquals(await env.testing.network.getConfiguration(), captured);
      } finally {
        await fork?.dispose();
        await env.dispose();
      }
    });

    it("retains complete supplied configuration ledger records through ordinary SDK/Colibri queries and independent forks", async () => {
      const env = await Env.create({
        profile,
        seed: "configuration-full-records",
      });
      let fork: Env | undefined;
      try {
        const settings = entries();
        const records = settings.map((setting) =>
          new xdr.LedgerEntry({
            lastModifiedLedgerSeq: 17,
            data: xdr.LedgerEntryData.configSetting(setting),
            ext: xdr.LedgerEntryExt.v0(),
          })
        );
        const key = xdr.LedgerKey.configSetting(
          new xdr.LedgerKeyConfigSetting({
            configSettingId:
              xdr.ConfigSettingId.configSettingContractMaxSizeBytes,
          }),
        );
        assertEquals((await env.rpc.server.getLedgerEntries(key)).entries, []);
        const options = {
          configSettingEntries: [...settings],
          ledgerEntries: [...records].reverse(),
          provenance: { ...fixture.provenance },
        };
        const pending = env.testing.network.loadConfiguration(options);
        options.ledgerEntries.length = 0;
        const captured = await pending;
        assertEquals(captured.ledgerMetadata, "captured");
        assertEquals(
          captured.configSettingLedgerEntries.map((entry) => b64(entry.toXDR()))
            .sort(),
          records.map((entry) => b64(entry.toXDR())).sort(),
        );
        const expected = records.find((entry) =>
          entry.data.type === "configSetting" &&
          entry.data.value.type === "configSettingContractMaxSizeBytes"
        )!;
        const before = await env.snapshots.capture();
        const raw = await env.rpc.call("getLedgerEntries", {
          keys: [b64(key.toXDR())],
        });
        const expectedRaw = {
          latestLedger: env.ledger.info().sequence,
          entries: [{
            key: b64(key.toXDR()),
            xdr: b64(expected.data.toXDR()),
            extXdr: b64(expected.ext.toXDR()),
            lastModifiedLedgerSeq: 17,
          }],
        };
        assertEquals(raw, expectedRaw);
        const sdk = await env.rpc.server.getLedgerEntries(key);
        assertEquals(sdk.entries[0].val.toXDR(), expected.data.toXDR());
        assertEquals(sdk.entries[0].lastModifiedLedgerSeq, 17);
        assertEquals("liveUntilLedgerSeq" in sdk.entries[0], false);
        const reader = new LedgerEntries({ networkConfig: env.networkConfig });
        const config = await reader.configSetting({
          configSettingId: "configSettingContractMaxSizeBytes",
        });
        assertEquals(config.xdr.val.toXDR(), expected.data.toXDR());
        assertEquals(config.lastModifiedLedgerSeq, 17);
        assertEquals((await env.snapshots.capture()).bytes, before.bytes);
        fork = await env.snapshots.fork(
          await env.snapshots.import(before.bytes),
        );
        assertEquals(await fork.testing.network.getConfiguration(), captured);
        assertEquals(
          await fork.rpc.call("getLedgerEntries", { keys: [b64(key.toXDR())] }),
          raw,
        );
        for (
          const ledgerEntries of [[], records.slice(1), [
            ...records,
            records[0],
          ], {} as never]
        ) {
          await assertRejects(() =>
            env.testing.network.loadConfiguration({
              configSettingEntries: settings,
              ledgerEntries,
              provenance: fixture.provenance,
            })
          );
          assertEquals((await env.snapshots.capture()).bytes, before.bytes);
        }
        const mismatch = records.map((record) =>
          record.data.type === "configSetting" &&
            record.data.value.type === "configSettingContractMaxSizeBytes"
            ? new xdr.LedgerEntry({
              lastModifiedLedgerSeq: 17,
              ext: record.ext,
              data: xdr.LedgerEntryData.configSetting(
                xdr.ConfigSettingEntry.configSettingContractMaxSizeBytes(123),
              ),
            })
            : record
        );
        await assertRejects(() =>
          env.testing.network.loadConfiguration({
            configSettingEntries: settings,
            ledgerEntries: mismatch,
            provenance: fixture.provenance,
          })
        );
        assertEquals((await env.snapshots.capture()).bytes, before.bytes);
        const fixtureView = await env.testing.network.loadConfiguration({
          configSettingEntries: settings,
          provenance: fixture.provenance,
        });
        assertEquals(fixtureView.ledgerMetadata, "fixture");
        assertEquals(fixtureView.fingerprint, captured.fingerprint);
        assertEquals(
          (await env.rpc.server.getLedgerEntries(key)).entries[0]
            .lastModifiedLedgerSeq,
          env.ledger.info().sequence,
        );
        assertEquals(
          (await fork.rpc.server.getLedgerEntries(key)).entries[0]
            .lastModifiedLedgerSeq,
          17,
        );
      } finally {
        await fork?.dispose();
        await env.dispose();
      }
    });

    it("rejects missing/duplicate configuration entries atomically and prevents synthetic aliases from silently changing captured costs", async () => {
      const env = await Env.create({
        profile,
        seed: "captured-configuration-invalid",
      });
      try {
        const original = await env.snapshots.capture();
        const all = entries();
        for (
          const configSettingEntries of [[], all.slice(1), [...all, all[0]]]
        ) {
          const failure = await assertRejects(() =>
            env.testing.network.loadConfiguration({
              configSettingEntries,
              provenance: { ...fixture.provenance },
            })
          );
          assert(failure instanceof ERROR.EnvError);
          assertEquals((await env.snapshots.capture()).bytes, original.bytes);
        }
        const loaded = await env.testing.network.loadConfiguration({
          configSettingEntries: all,
          provenance: { ...fixture.provenance },
        });
        const stable = await env.snapshots.capture();
        await assertRejects(() =>
          env.testing.network.configure({ rent_price: 99 })
        );
        assertEquals((await env.snapshots.capture()).bytes, stable.bytes);
        const digest = env.storage.digest();
        await env.testing.network.configure({ base_fee: loaded.baseFee + 1n });
        const changed = await env.testing.network.getConfiguration();
        assertEquals(changed.kind, "captured");
        assertEquals(changed.parameters, loaded.parameters);
        assertEquals(
          encoded(changed.configSettingEntries),
          encoded(loaded.configSettingEntries),
        );
        assertNotEquals(changed.fingerprint, loaded.fingerprint);
        assertEquals(env.storage.digest(), digest);
        await env.testing.ledger.set({
          sequence: env.ledger.info().sequence + 1,
        });
        assertEquals(
          (await env.testing.network.getConfiguration()).fingerprint,
          changed.fingerprint,
        );
      } finally {
        await env.dispose();
      }
    });
  });
}
