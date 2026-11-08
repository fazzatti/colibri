import { assert, assertEquals, assertRejects } from "@std/assert";
import {
  buildTrustlineLedgerKey,
  ERRORS_LDE,
  LedgerEntries,
} from "@colibri/core";
import { host28Engine } from "@colibri/test-ledger-engines";
import { Address, Asset, type Keypair, nativeToScVal, xdr } from "stellar-sdk";
import { recordColibriTests } from "colibri-internal/tests/recorder/suite.ts";
import {
  type Call,
  currentEngine,
  type EngineProfile,
  Env,
} from "@/env/index.ts";
import { b64, sha } from "@/env/engine/codec.ts";
import * as ERROR from "@/env/rpc/error.ts";

const { describe, it } = recordColibriTests(import.meta.url);
const guest = await Deno.readFile(
  new URL(
    import.meta.resolve("colibri-internal/env-engine/fixtures/contract.wasm"),
  ),
);

type ExpectedEntry = {
  key: xdr.LedgerKey;
  entry: xdr.LedgerEntry;
  ttl?: number;
};

function dataKey(address: string, name: string, temporary = false) {
  return xdr.LedgerKey.contractData(
    new xdr.LedgerKeyContractData({
      contract: Address.fromString(address).toScAddress(),
      key: xdr.ScVal.scvSymbol(name),
      durability: temporary
        ? xdr.ContractDataDurability.temporary
        : xdr.ContractDataDurability.persistent,
    }),
  );
}

async function retained(env: Env, key: xdr.LedgerKey): Promise<ExpectedEntry> {
  const [view] = await env.storage.inspect([key]);
  assert(view.state === "live");
  return { key, entry: view.entry, ttl: view.liveUntilLedger };
}

/** Assert wire bytes and ordinary SDK/Colibri decoding, including omission order and query purity. */
async function expectEntries(
  env: Env,
  keys: xdr.LedgerKey[],
  expected: ExpectedEntry[],
) {
  const model = env.rpc;
  const reader = new LedgerEntries({ networkConfig: env.networkConfig });
  const before = await env.snapshots.capture();
  const raw = await model.call("getLedgerEntries", {
    keys: keys.map((key) => b64(key.toXDR())),
  });
  assert("entries" in raw);
  assertEquals(raw, {
    latestLedger: env.ledger.info().sequence,
    entries: expected.map(({ key, entry, ttl }) => ({
      key: b64(key.toXDR()),
      xdr: b64(entry.data.toXDR()),
      extXdr: b64(entry.ext.toXDR()),
      lastModifiedLedgerSeq: entry.lastModifiedLedgerSeq,
      ...(ttl === undefined ? {} : { liveUntilLedgerSeq: ttl }),
    })),
  });
  const parsed = await model.server.getLedgerEntries(...keys);
  assertEquals(parsed.latestLedger, env.ledger.info().sequence);
  assertEquals(parsed.entries.length, expected.length);
  for (const [index, row] of expected.entries()) {
    const actual = parsed.entries[index];
    assertEquals(actual.key.toXDR(), row.key.toXDR());
    assertEquals(actual.val.toXDR(), row.entry.data.toXDR());
    assertEquals(actual.lastModifiedLedgerSeq, row.entry.lastModifiedLedgerSeq);
    assertEquals(actual.liveUntilLedgerSeq, row.ttl);
    assertEquals("liveUntilLedgerSeq" in actual, row.ttl !== undefined);
  }
  const decoded = await reader.getMany(keys);
  assertEquals(decoded.length, keys.length);
  for (const [index, key] of keys.entries()) {
    const row = expected.find((item) =>
      b64(item.key.toXDR()) === b64(key.toXDR())
    );
    const actual = decoded[index];
    if (!row) assertEquals(actual, null);
    else {
      assert(actual);
      assertEquals(actual.xdr.key.toXDR(), row.key.toXDR());
      assertEquals(actual.xdr.val.toXDR(), row.entry.data.toXDR());
      assertEquals(
        actual.lastModifiedLedgerSeq,
        row.entry.lastModifiedLedgerSeq,
      );
      assertEquals(actual.liveUntilLedgerSeq, row.ttl);
    }
  }
  assertEquals((await env.snapshots.capture()).bytes, before.bytes);
}

async function closeTo(env: Env, sequence: number) {
  while (env.ledger.info().sequence < sequence) await env.rpc.close();
}

async function fixture(profile: EngineProfile) {
  const env = await Env.create({ profile, seed: "rpc-entry-lifecycle" });
  try {
    // Keep every required native resource input. This lifecycle fixture uses an
    // explicit short archival setting, not the immutable Mainnet default.
    const baseline = await env.testing.network.getConfiguration();
    await env.testing.network.loadConfiguration({
      configSettingEntries: baseline.configSettingEntries.map((entry) =>
        entry.type === "configSettingStateArchival"
          ? xdr.ConfigSettingEntry.configSettingStateArchival(
            new xdr.StateArchivalSettings({
              ...entry.value.toXdrObject(),
              minPersistentTtl: 10,
              minTemporaryTtl: 4,
              maxEntryTtl: 256,
            }),
          )
          : entry
      ),
      provenance: { label: "Explicit short-TTL RPC projection fixture" },
    });
    const owner = await env.accounts.create({
      name: "owner",
      balanceStroops: 1_000_000_000n,
    });
    const codeHash = await env.contracts.install(guest);
    const { address } = await env.contracts.deploy({
      code: codeHash,
      source: owner.address,
    });
    await env.contracts.invoke({
      contract: address,
      method: "put",
      args: [nativeToScVal(7, { type: "u32" })],
    });
    await env.contracts.invoke({
      contract: address,
      method: "temp_put",
      args: [nativeToScVal(9, { type: "u32" })],
    });
    const account = xdr.LedgerKey.account(
      new xdr.LedgerKeyAccount({ accountId: owner.keypair.xdrPublicKey() }),
    );
    const code = xdr.LedgerKey.contractCode(
      new xdr.LedgerKeyContractCode({ hash: codeHash }),
    );
    const instance = xdr.LedgerKey.contractData(
      new xdr.LedgerKeyContractData({
        contract: Address.fromString(address).toScAddress(),
        key: xdr.ScVal.scvLedgerKeyContractInstance(),
        durability: xdr.ContractDataDurability.persistent,
      }),
    );
    await env.storage.extendTtl({ keys: [code, instance], extendTo: 200 });
    const persistent = dataKey(address, "n");
    const temporary = dataKey(address, "temp", true);
    const missing = dataKey(address, "missing");
    return { env, account, code, instance, persistent, temporary, missing };
  } catch (error) {
    await env.dispose();
    throw error;
  }
}

async function signed(env: Env, call: Call, signer: Keypair) {
  const simulation = await env.contracts.simulate(call);
  const auth = await Promise.all(
    simulation.auth.map((entry) =>
      env.testing.auth.sign(entry, signer, env.ledger.info().sequence + 50)
    ),
  );
  return await env.contracts.invoke({ ...call, auth });
}

for (const profile of [currentEngine, host28Engine]) {
  describe(`Pinned RPC entry projection on protocol ${profile.protocol}`, () => {
    it("preserves exact bytes and metadata across live, resident-expired, archived and restored states", async () => {
      const f = await fixture(profile);
      try {
        const account = await retained(f.env, f.account);
        const code = await retained(f.env, f.code);
        const instance = await retained(f.env, f.instance);
        const persistent = await retained(f.env, f.persistent);
        const temporary = await retained(f.env, f.temporary);
        assert(persistent.ttl !== undefined && temporary.ttl !== undefined);
        const keys = [
          f.temporary,
          f.missing,
          f.code,
          f.account,
          f.persistent,
          f.instance,
        ];
        const live = [temporary, code, account, persistent, instance];
        await expectEntries(f.env, keys, live);
        await closeTo(f.env, temporary.ttl);
        await expectEntries(f.env, keys, live);
        await f.env.rpc.close();
        await expectEntries(f.env, keys, [code, account, persistent, instance]);
        await closeTo(f.env, persistent.ttl);
        await expectEntries(f.env, keys, [code, account, persistent, instance]);
        await f.env.rpc.close();
        assertEquals(
          (await f.env.storage.inspect([f.persistent, f.temporary])).map((
            entry,
          ) => entry.state),
          ["expired", "expired"],
        );
        const archivedProjection = [
          code,
          account,
          { ...persistent, ttl: 0 },
          instance,
        ];
        await expectEntries(f.env, keys, archivedProjection);
        // Direct live-only storage access is deliberately a different contract.
        assertEquals(
          (await f.env.storage.entries([f.persistent, f.temporary])).meta
            .entries,
          [],
        );
        await f.env.testing.storage.sweepExpired({
          keys: [f.persistent, f.temporary],
        });
        assertEquals(
          (await f.env.storage.inspect([f.persistent, f.temporary])).map((
            entry,
          ) => entry.state),
          ["archived", "missing"],
        );
        await expectEntries(f.env, keys, archivedProjection);
        const child = await f.env.snapshots.fork(
          await f.env.snapshots.capture(),
        );
        try {
          await expectEntries(child, keys, archivedProjection);
        } finally {
          await child.dispose();
        }
        await f.env.storage.restore({ keys: [f.persistent] });
        const restored = await retained(f.env, f.persistent);
        assertEquals(restored.ttl, f.env.ledger.info().sequence + 9);
        assertEquals(
          restored.entry.data.toXDR(),
          persistent.entry.data.toXDR(),
        );
        assertEquals(restored.entry.ext.toXDR(), persistent.entry.ext.toXDR());
        await expectEntries(f.env, keys, [code, account, restored, instance]);
        await expectEntries(f.env, [f.missing, f.temporary], []);
        await expectEntries(f.env, [], []);
      } finally {
        await f.env.dispose();
      }
    });

    it("returns the pinned TTL invalid-params error and exact fresh configuration records", async () => {
      const f = await fixture(profile);
      try {
        const ttl = xdr.LedgerKey.ttl(
          new xdr.LedgerKeyTtl({ keyHash: sha(f.persistent.toXDR()) }),
        );
        const setting = xdr.LedgerKey.configSetting(
          new xdr.LedgerKeyConfigSetting({
            configSettingId:
              xdr.ConfigSettingId.configSettingContractMaxSizeBytes,
          }),
        );
        const reader = new LedgerEntries({
          networkConfig: f.env.networkConfig,
        });
        const before = await f.env.snapshots.capture();
        for (const keys of [[ttl], [f.account, ttl], [setting, ttl]]) {
          const response = await f.env.rpc.dispatch({
            id: 1,
            method: "getLedgerEntries",
            params: { keys: keys.map((key) => b64(key.toXDR())) },
          });
          assertEquals(response, {
            jsonrpc: "2.0",
            id: 1,
            error: {
              code: -32602,
              message: "ledger ttl entries cannot be queried directly",
              data: { code: ERROR.Code.INVALID_PARAMS },
            },
          });
          let failure: unknown;
          try {
            await f.env.rpc.server.getLedgerEntries(...keys);
          } catch (cause) {
            failure = cause;
          }
          assertEquals(failure, response?.error);
        }
        const error = await assertRejects(
          () => reader.get(ttl),
          ERRORS_LDE.UNSUPPORTED_RPC_LEDGER_KEY,
        );
        assertEquals(error.code, "LDE_012");
        const configuration = await f.env.testing.network.getConfiguration();
        assertEquals(configuration.kind, "captured");
        const record = configuration.configSettingLedgerEntries.find((entry) =>
          entry.data.type === "configSetting" &&
          entry.data.value.type === "configSettingContractMaxSizeBytes"
        );
        assert(record);
        await expectEntries(f.env, [f.account, setting], [
          await retained(f.env, f.account),
          { key: setting, entry: record },
        ]);
        assertEquals((await f.env.snapshots.capture()).bytes, before.bytes);
        await expectEntries(f.env, [f.account], [
          await retained(f.env, f.account),
        ]);
      } finally {
        await f.env.dispose();
      }
    });

    it("projects actual SAC instance and issued trustline state without synthesizing Classic operations", async () => {
      await Env.use({ profile, seed: "rpc-entry-assets" }, async (env) => {
        const issuer = await env.accounts.create({
          balanceStroops: 1_000_000_000n,
        });
        const holder = await env.accounts.create({
          balanceStroops: 1_000_000_000n,
        });
        const asset = new Asset("USD", issuer.address);
        const native = await env.assets.deploySAC(Asset.native());
        const issued = await env.assets.deploySAC(asset);
        await signed(env, {
          contract: issued.address,
          method: "trust",
          args: [Address.fromString(holder.address).toScVal()],
        }, holder.keypair);
        await signed(env, {
          contract: issued.address,
          method: "mint",
          args: [
            Address.fromString(holder.address).toScVal(),
            nativeToScVal(71n, { type: "i128" }),
          ],
        }, issuer.keypair);
        const trustline = buildTrustlineLedgerKey({
          accountId: holder.account.address(),
          asset,
        });
        const account = xdr.LedgerKey.account(
          new xdr.LedgerKeyAccount({
            accountId: holder.keypair.xdrPublicKey(),
          }),
        );
        const instances = [native.address, issued.address].map((address) =>
          xdr.LedgerKey.contractData(
            new xdr.LedgerKeyContractData({
              contract: Address.fromString(address).toScAddress(),
              key: xdr.ScVal.scvLedgerKeyContractInstance(),
              durability: xdr.ContractDataDurability.persistent,
            }),
          )
        );
        const keys = [instances[0], account, trustline, instances[1]];
        const expected = await Promise.all(
          keys.map((key) => retained(env, key)),
        );
        await expectEntries(env, keys, expected);
        const reader = new LedgerEntries({ networkConfig: env.networkConfig });
        const observed = await reader.get(trustline);
        assert(observed);
        assertEquals(observed.balance, 71n);
      });
    });
  });
}
