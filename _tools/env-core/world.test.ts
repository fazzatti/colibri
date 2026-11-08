import {
  assert,
  assertEquals,
  assertNotEquals,
  assertRejects,
} from "@std/assert";
import { stub } from "@std/testing/mock";
import { LedgerEntries, LocalSigner } from "@colibri/core";
import { currentEngine, Env } from "@colibri/test-tooling/env";
import { host28Engine } from "@colibri/test-ledger-engines";
import {
  CoreEnv,
  type CoreEnvOptions,
  ERROR_TTO_COR,
} from "@colibri/test-tooling/env/core";
import {
  Account,
  Asset,
  hash,
  Keypair,
  Operation,
  SorobanDataBuilder,
  TransactionBuilder,
  xdr,
} from "stellar-sdk";
import { CoreFacadeWorldBackend } from "colibri-internal/tests/env-scenarios/core-world.ts";
import { NativeFixtureWorld } from "colibri-internal/tests/env-scenarios/native-world.ts";
import { createFixtureControls } from "colibri-internal/tests/env-scenarios/controls.ts";
import type { FixtureWorld } from "colibri-internal/tests/env-scenarios/types.ts";
import { recordColibriTests } from "colibri-internal/tests/recorder/suite.ts";

const { describe, it } = recordColibriTests(import.meta.url);
const key = Keypair.fromRawEd25519Seed(new Uint8Array(32).fill(194));
const address = LocalSigner.fromKeypair(key, true).publicKey();
const initial = 1_000_000_000n;
const changed = initial - 10_000_000n - 100n;

async function options(protocolVersion: number): Promise<CoreEnvOptions> {
  const binary = Deno.env.get("COLIBRI_CORE_BINARY");
  const manifestPath = Deno.env.get("COLIBRI_CORE_MANIFEST");
  assert(
    binary && manifestPath,
    "Explicit controlled binary and manifest are required",
  );
  const manifest = JSON.parse(await Deno.readTextFile(manifestPath));
  assert(
    manifest.testRuntime === "colibri-standalone-v1" ||
      manifest.testRuntime === "colibri-overlay-v1",
  );
  return { binary, manifest, protocolVersion };
}

/** Same actual Colibri client/lifecycle assertions; setup mutation is provider-specific. */
async function lifecycle(
  world: FixtureWorld,
  changeParent: () => Promise<void>,
) {
  const connection = world.networkConfig.rpcConnection;
  assert(connection);
  const reader = new LedgerEntries({ networkConfig: world.networkConfig });
  const balance = async () =>
    (await reader.account({ accountId: address })).balance;
  assertEquals(await balance(), initial);
  const saved = await world.capture();
  const before = saved.slice();
  const child = await world.fork(saved);
  try {
    const childReader = new LedgerEntries({
      networkConfig: child.networkConfig,
    });
    assertNotEquals(
      child.networkConfig.rpcConnection?.identity,
      connection.identity,
    );
    assertEquals(
      (await childReader.account({ accountId: address })).balance,
      initial,
    );
    await changeParent();
    assertEquals(await balance(), changed);
    assertEquals(
      (await childReader.account({ accountId: address })).balance,
      initial,
    );
    await world.restore(saved);
    assertEquals(world.networkConfig.rpcConnection, connection);
    assertEquals(await balance(), initial);
    assertEquals(
      (await childReader.account({ accountId: address })).balance,
      initial,
    );
    await assertRejects(() => world.restore(Uint8Array.of(1, 2, 3)));
    assertEquals(await balance(), initial);
    assertEquals(saved, before);
  } finally {
    await child.dispose();
  }
}

describe("Controlled Core and portable world client integration", () => {
  for (const profile of [host28Engine, currentEngine]) {
    it(`P${profile.protocol} native lifecycle uses real Core and bounded RPC`, async () => {
      const opts = await options(profile.protocol);
      await assertRejects(
        () =>
          CoreFacadeWorldBackend.create({
            ...opts,
            manifest: { ...opts.manifest, testRuntime: undefined },
          }),
        Error,
        "requires the qualified",
      );
      const backend = await CoreFacadeWorldBackend.create(opts);
      const world = new NativeFixtureWorld(backend);
      try {
        await backend.core.createAccount(key, "100");
        const encode = (value: unknown) =>
          new TextEncoder().encode(JSON.stringify(value));
        // The SDK encodes no-argument calls with null parameters.
        const latest = await backend.forward(
          encode({
            jsonrpc: "2.0",
            id: 1,
            method: "getLatestLedger",
            params: null,
          }),
        );
        assertEquals(
          JSON.parse(new TextDecoder().decode(latest.body)).result.sequence,
          backend.core.latest().sequence,
        );
        const unsupported = await backend.forward(
          encode({
            jsonrpc: "2.0",
            id: 1,
            method: "simulateTransaction",
            params: {},
          }),
        );
        assertEquals(
          JSON.parse(new TextDecoder().decode(unsupported.body)).error.code,
          -32601,
        );
        const malformed = await backend.forward(encode({ method: 7 }));
        assertEquals(
          JSON.parse(new TextDecoder().decode(malformed.body)).error.code,
          -32602,
        );
        {
          using _request = stub(
            backend.core,
            "request",
            () => Promise.reject("controlled non-Error transport rejection"),
          );
          const rejected = await backend.forward(encode({
            jsonrpc: "2.0",
            id: "transport-rejection",
            method: "getLatestLedger",
          }));
          assertEquals(JSON.parse(new TextDecoder().decode(rejected.body)), {
            jsonrpc: "2.0",
            id: "transport-rejection",
            error: {
              code: -32602,
              message: "controlled non-Error transport rejection",
            },
          });
        }
        {
          const upstream = {
            code: -32603,
            message: "controlled upstream rejection",
            data: { diagnostic: 7 },
          };
          using _request = stub(
            backend.core,
            "request",
            () => Promise.reject(new ERROR_TTO_COR.RPC_FAILURE(upstream)),
          );
          const rejected = await backend.forward(encode({
            jsonrpc: "2.0",
            id: "upstream-rejection",
            method: "getLatestLedger",
          }));
          assertEquals(JSON.parse(new TextDecoder().decode(rejected.body)), {
            jsonrpc: "2.0",
            id: "upstream-rejection",
            error: upstream,
          });
        }
        const controller = new AbortController();
        controller.abort();
        await assertRejects(() =>
          backend.forward(encode({}), controller.signal)
        );
        await lifecycle(world, async () => {
          const tx = backend.core.build(key, [Operation.payment({
            destination: backend.core.root.publicKey(),
            asset: Asset.native(),
            amount: "1",
          })]);
          const pending = await backend.core.submit(tx);
          assertEquals(pending.status, "PENDING");
          const exact = BigInt(backend.core.latest().closeTime) + 1n;
          await new Promise((resolve) => setTimeout(resolve, 200));
          await backend.core.close(exact);
          assertEquals(
            backend.core.transaction(pending.hash).status,
            "SUCCESS",
          );
        });
      } finally {
        await world.dispose();
      }
      await world.dispose();
    });

    it(`P${profile.protocol} native resident data and TTL survive exact world cloning`, async () => {
      const opts = await options(profile.protocol);
      const core = await CoreEnv.create(opts);
      try {
        await core.createAccount(key, "100");
        const preimage = xdr.ContractIdPreimage.contractIdPreimageFromAsset(
          Asset.native().toXdrObject(),
        );
        const id = hash(
          xdr.HashIdPreimage.envelopeTypeContractId(
            new xdr.HashIdPreimageContractId({
              networkId: hash(new TextEncoder().encode(core.networkPassphrase)),
              contractIdPreimage: preimage,
            }),
          ).toXDR(),
        );
        const instance = xdr.LedgerKey.contractData(
          new xdr.LedgerKeyContractData({
            contract: xdr.ScAddress.scAddressTypeContract(
              new xdr.ContractId(id),
            ),
            key: xdr.ScVal.scvLedgerKeyContractInstance(),
            durability: xdr.ContractDataDurability.persistent,
          }),
        );
        const ttl = xdr.LedgerKey.ttl(
          new xdr.LedgerKeyTtl({ keyHash: hash(instance.toXDR()) }),
        );
        const missing = xdr.LedgerKey.contractCode(
          new xdr.LedgerKeyContractCode({ hash: new Uint8Array(32) }),
        );
        const resources = new SorobanDataBuilder().setReadWrite([instance])
          .setResources(2500000, 2000, 2000).setResourceFee(1000000n).build();
        const transaction = new TransactionBuilder(
          new Account(
            key.publicKey(),
            String(core.account(key.publicKey()).seqNum),
          ),
          {
            networkPassphrase: core.networkPassphrase,
            fee: "1000100",
          },
        ).addOperation(Operation.invokeHostFunction({
          func: xdr.HostFunction.hostFunctionTypeCreateContractV2(
            new xdr.CreateContractArgsV2({
              contractIdPreimage: preimage,
              executable: xdr.ContractExecutable
                .contractExecutableStellarAsset(),
              constructorArgs: [],
            }),
          ),
          auth: [],
        })).setSorobanData(resources).setTimeout(0).build();
        transaction.sign(key);
        const submitted = await core.submit(transaction);
        assertEquals(submitted.status, "PENDING");
        await core.close();
        assertEquals(core.transaction(submitted.hash).status, "SUCCESS");
        const keys = [instance, ttl, missing, instance];
        const before = core.latest();
        const read = await core.readLedgerEntries(keys);
        assertEquals(read.ledger, before);
        assertEquals(core.latest(), before);
        assert(read.entries[0]?.data.type === "contractData");
        assert(read.entries[1]?.data.type === "ttl");
        assertEquals(
          read.entries[1].data.value.keyHash.toBytes(),
          hash(instance.toXDR()),
        );
        assertEquals(read.entries[2], null);
        const bytes = read.entries.map((e) => e?.toXdr("base64") ?? null);
        assertEquals(bytes[0], bytes[3]);
        assert(read.entries[0] !== read.entries[3]);
        const inspected = await core.inspectStorage([instance, missing]);
        assertEquals(inspected.ledger, before);
        assertEquals(inspected.entries.map((entry) => entry.state), [
          "live",
          "missing",
        ]);
        const live = inspected.entries[0];
        assert(live.state === "live");
        assertEquals(live.entry.toXdr("base64"), bytes[0]);
        assertEquals(live.ttlEntry?.toXdr("base64"), bytes[1]);
        const reader = new LedgerEntries({ rpc: core.server });
        const observed = await reader.get(instance);
        assert(observed);
        const rpcRead = await core.server.getLedgerEntries(instance, missing);
        assertEquals(rpcRead.entries.length, 1);
        assertEquals(
          rpcRead.entries[0].val.toXdr("base64"),
          read.entries[0].data.toXdr("base64"),
        );
        assertEquals(
          rpcRead.entries[0].liveUntilLedgerSeq,
          live.liveUntilLedger,
        );
        await assertRejects(() => core.inspectStorage([ttl]));
        await assertRejects(() => core.server.getLedgerEntries(ttl));
        assertEquals(core.latest(), before);
        const snapshot = await core.captureState();
        const frozen = JSON.stringify(snapshot);
        const child = await CoreEnv.fromState(snapshot, opts);
        try {
          const childRead = await child.server.getLedgerEntries(instance);
          assertEquals(childRead.entries, rpcRead.entries);
          assertEquals(
            (await child.readLedgerEntries(keys)).entries.map((e) =>
              e?.toXdr("base64") ?? null
            ),
            bytes,
          );
          assertEquals(
            (await core.readLedgerEntries(keys)).entries.map((e) =>
              e?.toXdr("base64") ?? null
            ),
            bytes,
          );
          await core.close(BigInt(before.closeTime) + 1n);
          assertEquals(child.latest(), before);
          assertEquals(JSON.stringify(snapshot), frozen);
        } finally {
          await child.dispose();
        }
        await assertRejects(() => core.readLedgerEntries(Array(201).fill(ttl)));
      } finally {
        await core.dispose();
      }
    });

    it(`P${profile.protocol} portable lifecycle uses the same Colibri assertions`, async () => {
      const env = await Env.create({ profile, seed: "world-comparison" });
      try {
        await env.accounts.register({ address, balanceStroops: initial });
        const world = createFixtureControls(env).world!;
        await lifecycle(world, async () => {
          // Explicit fixture change, not a claim of portable Classic apply.
          await env.accounts.register({
            address,
            balanceStroops: changed,
            onExists: "replace",
          });
        });
      } finally {
        await env.dispose();
      }
    });
  }
});
