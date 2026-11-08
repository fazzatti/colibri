import {
  assert,
  assertEquals,
  assertRejects,
  assertStrictEquals,
  assertThrows,
} from "@std/assert";
import { recordColibriTests } from "colibri-internal/tests/recorder/suite.ts";
import { stub } from "@std/testing/mock";
import {
  Account,
  Address,
  Asset,
  Contract,
  Operation,
  SorobanDataBuilder,
  TransactionBuilder,
  xdr,
} from "stellar-sdk";
import evidence from "colibri-internal/env-engine/fixtures/complete-local-settings.json" with {
  type: "json",
};
import * as ERROR from "@/env/error.ts";
import { currentEngine } from "@/env/engine/profiles.ts";
import { WasmHost } from "@/env/engine/wire.ts";
import { NetworkSettings } from "@/env/network/settings/index.ts";
import { decodeConfiguration } from "@/env/network/settings/configuration.ts";
import { networkSettingsAccess } from "@/env/network/settings/port.ts";
import { HostEnv } from "@/env/world/host-env.ts";
import {
  decodeSnapshot,
  encodeSnapshot,
  encodeState,
} from "@/env/world/snapshot.ts";

const { describe, it } = recordColibriTests(import.meta.url);

describe("Initial world snapshot ownership", () => {
  it("detaches initial bytes from callers and later worlds and rejects access after disposal", async () => {
    const env = await HostEnv.create();
    try {
      const initial = await env.snapshots.capture();
      const exposed = env.initialSnapshot();
      assertEquals(exposed, initial);
      assert(exposed.bytes !== initial.bytes);
      exposed.bytes.fill(0);
      assertEquals(env.initialSnapshot(), initial);
      const created = await env.accounts.create({
        balanceStroops: 100_000_000n,
      });
      assert(await env.accounts.get(created.address));
      assertEquals(env.initialSnapshot(), initial);
      const fork = await env.snapshots.fork(env.initialSnapshot());
      try {
        assertEquals(await fork.accounts.get(created.address), undefined);
        assertEquals(await fork.snapshots.capture(), initial);
      } finally {
        await fork.dispose();
      }
      await env.reset();
      assertEquals(await env.accounts.get(created.address), undefined);
      assertEquals(await env.snapshots.capture(), initial);
      assertEquals(env.initialSnapshot(), initial);
    } finally {
      await env.dispose();
    }
    assertThrows(() => env.initialSnapshot(), ERROR.Disposed);
  });
});

// Controlled bridge replies qualify transport validation, not Native authority.
describe("Native cleanup proof transport boundaries", () => {
  it("preserves exact role/phase/clock bytes and rejects malformed proof packets without state changes", async () => {
    await HostEnv.use({}, async (env) => {
      const source = await env.accounts.create({
        balanceStroops: 100_000_000n,
      });
      const actor = await env.accounts.create({ balanceStroops: 100_000_000n });
      const sourceEntry = await env.accounts.get(source.address);
      const actorEntry = await env.accounts.get(actor.address);
      assert(sourceEntry && actorEntry);
      const tx = new TransactionBuilder(new Account(source.address, "0"), {
        networkPassphrase: env.networkPassphrase,
        fee: "100",
      }).addOperation(Operation.restoreFootprint({})).setSorobanData(
        new SorobanDataBuilder().setResourceFee(1000n).build(),
      ).setTimeout(0).build();
      tx.sign(source.keypair);
      const changes = [
        xdr.LedgerEntryChange.ledgerEntryState(sourceEntry),
        xdr.LedgerEntryChange.ledgerEntryUpdated(sourceEntry),
      ];
      const before = await env.snapshots.capture();
      const original = WasmHost.prototype.request;
      let mode = "true";
      const cause = new TypeError("controlled cleanup bridge failure");
      const seen: { meta: Record<string, unknown>; blobs: Uint8Array[] }[] = [];
      using _reply = stub(
        WasmHost.prototype,
        "request",
        function (this: WasmHost, meta, blobs) {
          if (meta.op !== "verify_signer_cleanup") {
            return original.call(this, meta, blobs);
          }
          seen.push({
            meta: structuredClone(meta),
            blobs: (blobs ?? []).map((blob) => blob.slice()),
          });
          if (mode === "throw") throw cause;
          return {
            meta: {
              ok: true,
              proof: mode === "proof" ? "foreign" : "preapply-accounts-v1",
              verified: mode === "boolean" ? "true" : mode !== "false",
            },
            blobs: mode === "blob" ? [new Uint8Array([1])] : [],
          };
        },
      );
      for (const actorState of [null, actorEntry]) {
        const context: Parameters<HostEnv["verifySignerCleanup"]>[2] = {
          ledger: 101,
          timestamp: 9007199254740993n,
          source: sourceEntry,
          payer: sourceEntry,
          actor: actorState,
        };
        for (const value of [true, false]) {
          mode = String(value);
          assertEquals(
            await env.verifySignerCleanup(tx.toEnvelope(), changes, context),
            value,
          );
          assertEquals(seen.at(-1), {
            meta: {
              op: "verify_signer_cleanup",
              version: 1,
              ledger: 101,
              timestamp: "9007199254740993",
            },
            blobs: [
              tx.toEnvelope().toXDR(),
              xdr.encodeArray(xdr.LedgerEntryChange, changes),
              sourceEntry.toXDR(),
              sourceEntry.toXDR(),
              actorState === null ? new Uint8Array() : actorState.toXDR(),
            ],
          });
        }
        for (mode of ["proof", "boolean", "blob"]) {
          await assertRejects(
            () => env.verifySignerCleanup(tx.toEnvelope(), changes, context),
            ERROR.BridgeFailure,
            "Invalid native signer cleanup response",
          );
          assertEquals(await env.snapshots.capture(), before);
        }
        mode = "throw";
        const error: InstanceType<typeof ERROR.InvalidArgument> =
          await assertRejects(
            () => env.verifySignerCleanup(tx.toEnvelope(), changes, context),
            ERROR.InvalidArgument,
            "Invalid HostEnv request",
          );
        assertStrictEquals(error.cause, cause);
        assertEquals(await env.snapshots.capture(), before);
      }
    });
  });

  it("selects v3 for extended role-only histories and rejects mismatched native response tags", async () => {
    await HostEnv.use({}, async (env) => {
      const source = await env.accounts.create({
        balanceStroops: 100_000_000n,
      });
      const entry = await env.accounts.get(source.address);
      assert(entry);
      const tx = new TransactionBuilder(new Account(source.address, "0"), {
        networkPassphrase: env.networkPassphrase,
        fee: "100",
      })
        .addOperation(Operation.restoreFootprint({})).setSorobanData(
          new SorobanDataBuilder().setResourceFee(1000n).build(),
        ).setTimeout(0).build();
      tx.sign(source.keypair);
      // Controlled wire-only data; real eligibility/transition proof is Native/Core tested.
      const changes = Array.from(
        { length: 5 },
        () => [
          xdr.LedgerEntryChange.ledgerEntryState(entry),
          xdr.LedgerEntryChange.ledgerEntryUpdated(entry),
        ],
      ).flat();
      const context = {
        ledger: 101,
        timestamp: 9007199254740993n,
        source: entry,
        payer: entry,
        actor: entry,
      };
      const before = await env.snapshots.capture(),
        original = WasmHost.prototype.request;
      let tag = "preapply-accounts-v3", verified = true;
      const seen: { meta: Record<string, unknown>; blobs: Uint8Array[] }[] = [];
      using _reply = stub(
        WasmHost.prototype,
        "request",
        function (this: WasmHost, meta, blobs) {
          if (meta.op !== "verify_signer_cleanup") {
            return original.call(this, meta, blobs);
          }
          seen.push({
            meta: structuredClone(meta),
            blobs: (blobs ?? []).map((b) => b.slice()),
          });
          return { meta: { ok: true, proof: tag, verified }, blobs: [] };
        },
      );
      assertEquals(
        await env.verifySignerCleanup(tx.toEnvelope(), changes, context),
        true,
      );
      assertEquals(seen[0], {
        meta: {
          op: "verify_signer_cleanup",
          version: 3,
          ledger: 101,
          timestamp: "9007199254740993",
        },
        blobs: [
          tx.toEnvelope().toXDR(),
          xdr.encodeArray(xdr.LedgerEntryChange, changes),
          entry.toXDR(),
          entry.toXDR(),
          entry.toXDR(),
        ],
      });
      verified = false;
      assertEquals(
        await env.verifySignerCleanup(tx.toEnvelope(), changes, context),
        false,
      );
      for (tag of ["preapply-accounts-v1", "preapply-accounts-v2", "foreign"]) {
        await assertRejects(
          () => env.verifySignerCleanup(tx.toEnvelope(), changes, context),
          ERROR.BridgeFailure,
          "Invalid native signer cleanup response",
        );
        assertEquals(await env.snapshots.capture(), before);
      }
      assertEquals(await env.snapshots.capture(), before);
    });
  });

  it("transports external sponsor contexts once and requires the matching v2 proof response", async () => {
    await HostEnv.use({}, async (env) => {
      const source = await env.accounts.create({
        balanceStroops: 100_000_000n,
      });
      const sponsor = await env.accounts.create({
        balanceStroops: 100_000_000n,
      });
      const sourceEntry = await env.accounts.get(source.address),
        sponsorEntry = await env.accounts.get(sponsor.address);
      assert(sourceEntry && sponsorEntry);
      const tx = new TransactionBuilder(new Account(source.address, "0"), {
        networkPassphrase: env.networkPassphrase,
        fee: "100",
      })
        .addOperation(Operation.restoreFootprint({})).setSorobanData(
          new SorobanDataBuilder().setResourceFee(1000n).build(),
        ).setTimeout(0).build();
      tx.sign(source.keypair);
      const nonAccount = new xdr.LedgerEntry({
        lastModifiedLedgerSeq: 0,
        data: xdr.LedgerEntryData.configSetting(
          xdr.ConfigSettingEntry.configSettingContractMaxSizeBytes(1024),
        ),
        ext: xdr.LedgerEntryExt.v0(),
      });
      // Deliberate transport-only packets cover filtering and byte preservation;
      // actual canonical account chains are proved by native/Core comparisons.
      const changes = [
        sourceEntry,
        nonAccount,
        sponsorEntry,
        sourceEntry,
        sponsorEntry,
      ].flatMap((entry) => [
        xdr.LedgerEntryChange.ledgerEntryState(entry),
        xdr.LedgerEntryChange.ledgerEntryUpdated(entry),
      ]);
      const before = await env.snapshots.capture(),
        original = WasmHost.prototype.request;
      const seen: { meta: Record<string, unknown>; blobs: Uint8Array[] }[] = [];
      let stale = false;
      using _reply = stub(
        WasmHost.prototype,
        "request",
        function (this: WasmHost, meta, blobs) {
          if (meta.op !== "verify_signer_cleanup") {
            return original.call(this, meta, blobs);
          }
          seen.push({
            meta: structuredClone(meta),
            blobs: (blobs ?? []).map((b) => b.slice()),
          });
          return {
            meta: {
              ok: true,
              proof: stale ? "preapply-accounts-v1" : "preapply-accounts-v2",
              verified: true,
            },
            blobs: [],
          };
        },
      );
      const context = {
        ledger: 101,
        timestamp: 9007199254740993n,
        source: sourceEntry,
        payer: sourceEntry,
        actor: null,
      };
      assertEquals(
        await env.verifySignerCleanup(tx.toEnvelope(), changes, context),
        true,
      );
      assertEquals(seen.at(-1), {
        meta: {
          op: "verify_signer_cleanup",
          version: 2,
          ledger: 101,
          timestamp: "9007199254740993",
        },
        blobs: [
          tx.toEnvelope().toXDR(),
          xdr.encodeArray(xdr.LedgerEntryChange, changes),
          sourceEntry.toXDR(),
          sourceEntry.toXDR(),
          new Uint8Array(),
          sponsorEntry.toXDR(),
        ],
      });
      assertEquals(await env.snapshots.capture(), before);
      stale = true;
      await assertRejects(
        () => env.verifySignerCleanup(tx.toEnvelope(), changes, context),
        ERROR.BridgeFailure,
        "Invalid native signer cleanup response",
      );
      assertEquals(await env.snapshots.capture(), before);
    });
  });

  it("rejects a contract address as a coarse execution source and remains usable", async () => {
    await HostEnv.use({}, async (env) => {
      const before = await env.snapshots.capture();
      const fn = xdr.HostFunction.hostFunctionTypeCreateContract(
        new xdr.CreateContractArgs({
          contractIdPreimage: xdr.ContractIdPreimage
            .contractIdPreimageFromAsset(
              xdr.Asset.assetTypeNative(),
            ),
          executable: xdr.ContractExecutable.contractExecutableStellarAsset(),
        }),
      );
      assertThrows(
        () =>
          env.execute(fn, {
            source: Address.contract(new Uint8Array(32).fill(96)).toString(),
          }),
        ERROR.InvalidArgument,
        "Source must be a Classic G-address",
      );
      env.assertAvailable();
      assertEquals(await env.snapshots.capture(), before);
    });
  });
});

describe("Raw host lifecycle beneath the public facade", () => {
  it("keeps fixed capability and canonical-close boundaries explicit without changing native state", async () => {
    await HostEnv.use({}, async (env) => {
      const before = await env.snapshots.capture();
      assertEquals(env.capabilities.has("host-wasm"), true);
      assertEquals(env.capabilities.has("consensus"), false);
      env.capabilities.require(["host-wasm", "host-auth"]);
      assertThrows(
        () => env.capabilities.require(["consensus"]),
        ERROR.Unsupported,
      );
      await assertRejects(
        () => env.ledger.close(),
        ERROR.Unsupported,
        "Canonical ledger close requires Core",
      );
      await assertRejects(
        () => env.ledger.upgrade(30),
        ERROR.Unsupported,
        "fixed protocol",
      );
      await assertRejects(
        () => env.storage.inspect(null as unknown as readonly xdr.LedgerKey[]),
        ERROR.InvalidArgument,
        "Storage keys must be an array",
      );
      await env.testing.budget.withLimits({}, async () => {
        await assertRejects(() => env.dispose(), ERROR.Busy);
      });
      assertEquals(await env.snapshots.capture(), before);
    });
  });

  it("rejects journal binding without authority and rolls back invalid bindings without changing the native snapshot", async () => {
    await HostEnv.use({}, async (env) => {
      const initial = await env.snapshots.capture();
      env.accountHistory.trim(1);
      assertThrows(
        () => env.accountHistory.bind(1, "soroban"),
        ERROR.Unsupported,
        "not enabled",
      );
      assertEquals(await env.snapshots.capture(), initial);
      env.accountHistory.enable();
      await env.accounts.create({ balanceStroops: 100n });
      const before = await env.snapshots.capture(),
        journal = env.accountHistory.read();
      assert(journal);
      assertThrows(() => env.accountHistory.bind(journal.head + 1, "soroban"));
      assertEquals(env.accountHistory.read(), journal);
      assertEquals(await env.snapshots.capture(), before);
    });
  });

  it("disposes a child after its actual native restore fails and leaves its parent usable", async () => {
    await HostEnv.use({}, async (env) => {
      const before = await env.snapshots.capture();
      const original = WasmHost.prototype.request;
      let child: WasmHost | undefined;
      {
        using _import = stub(
          WasmHost.prototype,
          "request",
          function (this: WasmHost, meta, blobs) {
            if (meta.op === "import") {
              child = this;
              throw new ERROR.BridgeFailure("controlled child import failure");
            }
            return original.call(this, meta, blobs);
          },
        );
        await assertRejects(
          () => env.snapshots.fork(before),
          ERROR.BridgeFailure,
          "controlled child import failure",
        );
      }
      assert(child);
      assertThrows(
        () => child!.request({ op: "metadata" }),
        ERROR.Disposed,
        "disposed",
      );
      assertEquals(await env.snapshots.capture(), before);
    });
  });

  it("deploys the real native SAC directly without a payer debit or ledger close and preserves duplicate failure", async () => {
    await HostEnv.use({ seed: "raw-native-sac" }, async (env) => {
      const holder = await env.accounts.create({
        balanceStroops: 100_000_000n,
      });
      const accountBefore = (await env.accounts.get(holder.address))?.toXDR();
      assert(accountBefore);
      const ledgerBefore = env.ledger.info();
      const asset = Asset.native();
      const deployed = await env.assets.deploySAC(asset);
      assertEquals(deployed.address, asset.contractId(env.networkPassphrase));
      assertEquals(env.ledger.info(), ledgerBefore);
      assertEquals(
        (await env.accounts.get(holder.address))?.toXDR(),
        accountBefore,
      );
      const balance = await env.contracts.invoke({
        contract: deployed.address,
        method: "balance",
        args: [Address.fromString(holder.address).toScVal()],
      });
      assertEquals(balance.value, 100_000_000n);
      assertEquals(balance.settlement, { kind: "none" });
      const beforeDuplicate = await env.snapshots.capture();
      await assertRejects(
        () => env.assets.deploySAC(asset),
        ERROR.HostExecutionError,
      );
      assertEquals(await env.snapshots.capture(), beforeDuplicate);
      assertEquals(
        (await env.accounts.get(holder.address))?.toXDR(),
        accountBefore,
      );
    });
  });

  it("retains strict legacy capability behavior and refuses an unadvertised bypass without leaking a host", async () => {
    for (const envelope of ["enforce", "bypass"] as const) {
      const original = WasmHost.prototype.request;
      let owned: WasmHost | undefined;
      const requests: string[] = [];
      const patches: Record<string, unknown>[] = [];
      using _reply = stub(
        WasmHost.prototype,
        "request",
        function (this: WasmHost, meta, blobs) {
          owned = this;
          requests.push(String(meta.op));
          if (meta.op === "configure") {
            patches.push(meta.patch as Record<string, unknown>);
          }
          const reply = original.call(this, meta, blobs);
          if (meta.op === "metadata") delete reply.meta.envelopeAuthPolicy;
          return reply;
        },
      );
      if (envelope === "bypass") {
        await assertRejects(
          () => HostEnv.create({ auth: { envelope } }),
          ERROR.Unsupported,
          "Selected engine lacks explicit envelope authorization policy",
        );
        assertEquals(requests, ["metadata"]);
      } else {
        await HostEnv.use({ auth: { envelope } }, (env) => {
          assertEquals(env.auth.envelope, "enforce");
          assertEquals(env.inspect().config.envelope_auth, "enforce");
        });
        assertEquals(patches.length, 1);
        assertEquals(Object.hasOwn(patches[0], "envelope_auth"), false);
      }
      assert(owned);
      assertEquals(owned.memoryBytes, 0);
    }
  });

  it("rejects a contract bypass when the selected engine lacks its explicit capability", async () => {
    const original = WasmHost.prototype.request;
    let owned: WasmHost | undefined;
    const requests: string[] = [];
    using _reply = stub(
      WasmHost.prototype,
      "request",
      function (this: WasmHost, meta, blobs) {
        owned = this;
        requests.push(String(meta.op));
        const reply = original.call(this, meta, blobs);
        if (meta.op === "metadata") delete reply.meta.contractAuthPolicy;
        return reply;
      },
    );
    await assertRejects(
      () => HostEnv.create({ auth: { contract: "bypass" } }),
      ERROR.Unsupported,
      "Selected engine lacks explicit contract authorization policy",
    );
    assertEquals(requests, ["metadata"]);
    assert(owned);
    assertEquals(owned.memoryBytes, 0);
  });

  it("keeps strict contract authorization for a legacy engine with no explicit policy capability", async () => {
    const original = WasmHost.prototype.request;
    let owned: WasmHost | undefined;
    const patches: Record<string, unknown>[] = [];
    using _legacy = stub(
      WasmHost.prototype,
      "request",
      function (this: WasmHost, meta, blobs) {
        owned = this;
        if (meta.op === "configure") {
          patches.push(
            meta.patch as Record<string, unknown>,
          );
        }
        const reply = original.call(this, meta, blobs);
        if (meta.op === "metadata") delete reply.meta.contractAuthPolicy;
        return reply;
      },
    );
    await HostEnv.use({}, (env) => {
      assertEquals(env.auth.contract, "enforce");
      assertEquals(env.inspect().config.contract_auth, "enforce");
    });
    assertEquals(patches.length, 1);
    assertEquals(Object.hasOwn(patches[0], "contract_auth"), false);
    assert(owned);
    assertEquals(owned.memoryBytes, 0);
  });

  it("treats omitted legacy snapshot contract authority as strict and rejects adoption into a bypass world", async () => {
    for (const contract of ["enforce", "bypass"] as const) {
      await HostEnv.use({ auth: { contract } }, async (env) => {
        const before = await env.snapshots.capture();
        const decoded = decodeSnapshot(
          before.bytes,
          env.networkPassphrase,
          currentEngine,
        );
        delete (decoded.state.meta.config as Record<string, unknown>)
          .contract_auth;
        const legacy = encodeSnapshot({
          ...decoded.payload,
          engine: encodeState(decoded.state),
        });
        if (contract === "bypass") {
          await assertRejects(
            () => env.snapshots.restore(legacy),
            ERROR.SnapshotError,
            "Snapshot contract authorization policy differs from this instance",
          );
        } else {
          await env.snapshots.restore(legacy);
          assertEquals(env.inspect().config.contract_auth, "enforce");
        }
        assertEquals(env.auth.contract, contract);
        assertEquals(await env.snapshots.capture(), before);
      });
    }
  });

  it("rejects an advertised contract policy that the engine fails to install", async () => {
    for (const contract of ["enforce", "bypass"] as const) {
      for (const failure of ["opposite", "missing"] as const) {
        const original = WasmHost.prototype.request;
        let owned: WasmHost | undefined;
        let inspected = false;
        using _reply = stub(
          WasmHost.prototype,
          "request",
          function (this: WasmHost, meta, blobs) {
            owned = this;
            const request = meta.op === "configure"
              ? { ...meta, patch: { ...meta.patch as Record<string, unknown> } }
              : meta;
            if (request.op === "configure" && failure === "opposite") {
              // Omission alone can legitimately preserve the native enforce
              // default. Install the opposite policy to create a real fault.
              (request.patch as Record<string, unknown>).contract_auth =
                contract === "enforce" ? "bypass" : "enforce";
            }
            const reply = original.call(this, request, blobs);
            if (meta.op === "metadata") {
              reply.meta.contractAuthPolicy = "explicit-policy-v1";
            }
            if (meta.op === "export") {
              inspected = true;
              if (failure === "missing") {
                reply.meta.config = {
                  ...reply.meta.config as Record<string, unknown>,
                };
                delete (reply.meta.config as Record<string, unknown>)
                  .contract_auth;
              }
            }
            return reply;
          },
        );
        await assertRejects(
          () => HostEnv.create({ auth: { contract } }),
          ERROR.EngineError,
          "Selected engine did not install the contract authorization policy",
        );
        assert(inspected, "The installed policy must actually be inspected");
        assert(owned);
        assertEquals(owned.memoryBytes, 0);
      }
    }
  });

  it("rejects a snapshot that attempts to add contract bypass authority to a strict world", async () => {
    await HostEnv.use({}, async (env) => {
      const before = await env.snapshots.capture();
      const decoded = decodeSnapshot(
        before.bytes,
        env.networkPassphrase,
        currentEngine,
      );
      (decoded.state.meta.config as Record<string, unknown>).contract_auth =
        "bypass";
      const changed = encodeSnapshot({
        ...decoded.payload,
        engine: encodeState(decoded.state),
      });
      for (
        const perform of [
          () => env.snapshots.import(changed.bytes),
          () => env.snapshots.restore(changed),
          () => env.snapshots.fork(changed),
        ]
      ) {
        await assertRejects(perform, ERROR.SnapshotError);
        assertEquals(await env.snapshots.capture(), before);
      }
    });
  });

  it("requires advertised settings installation and an exact real-engine installation reply", async () => {
    const row = evidence.profiles.find((value) => value.protocol === 29);
    assert(row);
    const bytes = (hex: string) =>
      Uint8Array.from(hex.match(/../g)!, (pair) => Number.parseInt(pair, 16));
    const settings = await NetworkSettings.fromValues({
      protocol: 29,
      networkPassphrase: "host installation boundary fixture",
      baseFee: 100n,
      baseReserve: 5_000_000n,
      configuration: decodeConfiguration(
        row.records.map((record) =>
          xdr.ConfigSettingEntry.fromXDR(bytes(record.settingHex))
        ),
      ),
      provenance: { label: "pinned complete local fixture" },
    }, { profile: currentEngine });
    const before = settings.toBytes();
    const install =
      settings[networkSettingsAccess](currentEngine).request.meta.op;
    for (const mode of ["capability", "response"] as const) {
      const original = WasmHost.prototype.request;
      let owned: WasmHost | undefined;
      const requests: unknown[] = [];
      using _reply = stub(
        WasmHost.prototype,
        "request",
        function (this: WasmHost, meta, blobs) {
          owned = this;
          requests.push(meta.op);
          const reply = original.call(this, meta, blobs);
          if (mode === "capability" && meta.op === "metadata") {
            delete reply.meta.networkSettingsInstallation;
          }
          if (mode === "response" && meta.op === install) {
            reply.meta
              .corruptInstallationReply = true;
          }
          return reply;
        },
      );
      await assertRejects(
        () => HostEnv.create({ settings }),
        mode === "capability" ? ERROR.Unsupported : ERROR.BridgeFailure,
        mode === "capability"
          ? "Selected engine lacks complete settings installation"
          : "Installed native settings differ from their prepared inputs",
      );
      assertEquals(requests.includes(install), mode === "response");
      assert(owned);
      assertEquals(owned.memoryBytes, 0);
      assertEquals(settings.toBytes(), before);
    }
    await HostEnv.use({ settings }, (env) => {
      assertEquals(env.inspect().config.base_fee, "100");
    });
  });

  it("rejects a snapshot with omitted authority before adopting it into an explicit bypass world", async () => {
    await HostEnv.use({ auth: { envelope: "bypass" } }, async (env) => {
      const before = await env.snapshots.capture();
      const decoded = decodeSnapshot(
        before.bytes,
        env.networkPassphrase,
        currentEngine,
      );
      delete (decoded.state.meta.config as Record<string, unknown>)
        .envelope_auth;
      const omitted = encodeSnapshot({
        ...decoded.payload,
        engine: encodeState(decoded.state),
      });
      const policyMessage =
        "Snapshot envelope authorization policy differs from this instance";
      for (
        const { perform, wrapped } of [
          { perform: () => env.snapshots.import(omitted.bytes), wrapped: true },
          { perform: () => env.snapshots.restore(omitted), wrapped: false },
          { perform: () => env.snapshots.fork(omitted), wrapped: true },
        ]
      ) {
        const message = wrapped
          ? "Invalid logical ledger snapshot"
          : policyMessage;
        const error = await assertRejects(
          perform,
          ERROR.SnapshotError,
          message,
        );
        assertEquals(error.code, ERROR.Code.SNAPSHOT);
        assertEquals(error.message, message);
        if (wrapped) {
          assert(error.cause instanceof ERROR.SnapshotError);
          assertEquals(error.cause.code, ERROR.Code.SNAPSHOT);
          assertEquals(error.cause.message, policyMessage);
          assertEquals(error.cause.cause, undefined);
        } else assertEquals(error.cause, undefined);
        assertEquals(await env.snapshots.capture(), before);
      }
      await env.snapshots.restore(before);
      assertEquals(await env.snapshots.capture(), before);
    });
  });

  it("rejects malformed native authorization replies without changing state or authority", async () => {
    const contract = new Contract(
      Address.contract(new Uint8Array(32).fill(93)).toString(),
    );
    for (const envelope of ["enforce", "bypass"] as const) {
      await HostEnv.use({ auth: { envelope } }, async (env) => {
        const source = await env.accounts.create({
          balanceStroops: 100_000_000n,
        });
        const prestate = await env.accounts.get(source.address);
        assert(prestate?.data.type === "account");
        const tx = new TransactionBuilder(
          new Account(source.address, String(prestate.data.value.seqNum)),
          {
            networkPassphrase: env.networkPassphrase,
            fee: "100",
          },
        ).addOperation(contract.call("get")).setTimeout(0).build();
        tx.sign(source.keypair);
        const before = await env.snapshots.capture();
        for (const state of [undefined, prestate]) {
          assertEquals(
            await env.verifyAuthorizationProof(tx.toEnvelope(), state),
            true,
          );
          for (const mode of ["context", "proof", "policy"] as const) {
            const original = WasmHost.prototype.request;
            using _reply = stub(
              WasmHost.prototype,
              "request",
              function (this: WasmHost, meta, blobs) {
                const reply = original.call(this, meta, blobs);
                if (meta.op === "verify_authorization") {
                  if (mode === "context") {
                    reply.meta.context = "unrecognized-context";
                  }
                  if (mode === "proof") reply.meta.proof = "unrecognized-proof";
                  if (mode === "policy") {
                    reply.meta.proof = envelope === "enforce"
                      ? "bypassed"
                      : "verified";
                  }
                }
                return reply;
              },
            );
            await assertRejects(
              () => env.verifyAuthorizationProof(tx.toEnvelope(), state),
              ERROR.BridgeFailure,
              "Invalid native authorization-context response",
            );
            assertEquals(await env.snapshots.capture(), before);
          }
          assertEquals(
            await env.verifyAuthorizationProof(tx.toEnvelope(), state),
            true,
          );
        }
        assertEquals(await env.snapshots.capture(), before);
      });
    }
  });

  it("passes both historical account contexts and rejects incomplete requests", async () => {
    await HostEnv.use({}, async (env) => {
      const payer = await env.accounts.create({ balanceStroops: 100_000_000n });
      const actor = await env.accounts.create({ balanceStroops: 100_000_000n });
      const payerEntry = await env.accounts.get(payer.address);
      const actorEntry = await env.accounts.get(actor.address);
      assert(payerEntry?.data.type === "account");
      assert(actorEntry?.data.type === "account");
      const contract = new Contract(
        Address.contract(new Uint8Array(32).fill(94)).toString(),
      );
      const tx = new TransactionBuilder(
        new Account(payer.address, String(payerEntry.data.value.seqNum)),
        { networkPassphrase: env.networkPassphrase, fee: "100" },
      ).addOperation(contract.call("get")).setTimeout(0).build();
      tx.sign(payer.keypair);
      const before = await env.snapshots.capture();
      const seen: Uint8Array[][] = [];
      let wrongContext = false;
      const original = WasmHost.prototype.request;
      using _reply = stub(
        WasmHost.prototype,
        "request",
        function (this: WasmHost, meta, blobs) {
          if (meta.op !== "verify_authorization") {
            return original.call(this, meta, blobs);
          }
          assert(blobs);
          seen.push(blobs.map((blob) => blob.slice()));
          return {
            meta: {
              ok: true,
              proof: "verified",
              context: wrongContext
                ? "provided-prestate"
                : "provided-prestates-v2",
            },
            blobs: [],
          };
        },
      );
      assertEquals(
        await env.verifyAuthorizationProof(
          tx.toEnvelope(),
          payerEntry,
          actorEntry,
        ),
        true,
      );
      assertEquals(seen[0], [
        tx.toEnvelope().toXDR(),
        payerEntry.toXDR(),
        actorEntry.toXDR(),
      ]);
      assertEquals(
        await env.verifyAuthorizationProof(tx.toEnvelope(), payerEntry, null),
        true,
      );
      assertEquals(seen[1][2], new Uint8Array());
      await assertRejects(
        () =>
          env.verifyAuthorizationProof(tx.toEnvelope(), undefined, actorEntry),
        ERROR.InvalidArgument,
      );
      assertEquals(seen.length, 2);
      wrongContext = true;
      await assertRejects(
        () =>
          env.verifyAuthorizationProof(tx.toEnvelope(), payerEntry, actorEntry),
        ERROR.BridgeFailure,
      );
      assertEquals(await env.snapshots.capture(), before);
    });
  });

  it("keeps wrapped proof roles complete and distinct from ordinary proof contexts", async () => {
    await HostEnv.use({}, async (env) => {
      const source = await env.accounts.create({
        balanceStroops: 100_000_000n,
      });
      const payer = await env.accounts.create({ balanceStroops: 100_000_000n });
      const actor = await env.accounts.create({ balanceStroops: 100_000_000n });
      const sourceEntry = await env.accounts.get(source.address);
      const payerEntry = await env.accounts.get(payer.address);
      const actorEntry = await env.accounts.get(actor.address);
      assert(sourceEntry && payerEntry && actorEntry);
      const inner = new TransactionBuilder(
        new Account(source.address, "0"),
        { networkPassphrase: env.networkPassphrase, fee: "100" },
      ).addOperation(
        new Contract(Address.contract(new Uint8Array(32).fill(95)).toString())
          .call("get"),
      )
        .setTimeout(0).build();
      inner.sign(source.keypair);
      const wrapper = TransactionBuilder.buildFeeBumpTransaction(
        payer.address,
        "100",
        inner,
        env.networkPassphrase,
      );
      wrapper.sign(payer.keypair);
      const before = await env.snapshots.capture();
      const seen: Uint8Array[][] = [];
      let context = "current-fee-bump-accounts";
      let proof = "verified";
      const original = WasmHost.prototype.request;
      using _reply = stub(
        WasmHost.prototype,
        "request",
        function (this: WasmHost, meta, blobs) {
          if (meta.op !== "verify_authorization") {
            return original.call(this, meta, blobs);
          }
          assert(blobs);
          seen.push(blobs.map((blob) => blob.slice()));
          return { meta: { ok: true, context, proof }, blobs: [] };
        },
      );
      assertEquals(
        await env.verifyAuthorizationProof(wrapper.toEnvelope()),
        true,
      );
      assertEquals(seen[0], [wrapper.toEnvelope().toXDR()]);
      context = "provided-fee-bump-prestates-v1";
      assertEquals(
        await env.verifyAuthorizationProof(
          wrapper.toEnvelope(),
          sourceEntry,
          actorEntry,
          payerEntry,
        ),
        true,
      );
      assertEquals(seen[1], [
        wrapper.toEnvelope().toXDR(),
        sourceEntry.toXDR(),
        payerEntry.toXDR(),
        actorEntry.toXDR(),
      ]);
      assertEquals(
        await env.verifyAuthorizationProof(
          wrapper.toEnvelope(),
          sourceEntry,
          null,
          payerEntry,
        ),
        true,
      );
      assertEquals(seen[2][3], new Uint8Array());
      for (
        const args of [
          [sourceEntry, undefined, payerEntry],
          [sourceEntry, actorEntry, undefined],
          [sourceEntry, undefined, undefined],
          [undefined, actorEntry, payerEntry],
          [undefined, undefined, payerEntry],
        ] as const
      ) {
        await assertRejects(
          () => env.verifyAuthorizationProof(wrapper.toEnvelope(), ...args),
          ERROR.InvalidArgument,
        );
      }
      await assertRejects(
        () =>
          env.verifyAuthorizationProof(
            inner.toEnvelope(),
            sourceEntry,
            actorEntry,
            payerEntry,
          ),
        ERROR.InvalidArgument,
      );
      assertEquals(seen.length, 3);
      context = "provided-prestates-v2";
      await assertRejects(
        () =>
          env.verifyAuthorizationProof(
            wrapper.toEnvelope(),
            sourceEntry,
            actorEntry,
            payerEntry,
          ),
        ERROR.BridgeFailure,
      );
      context = "provided-fee-bump-prestates-v1";
      proof = "rejected";
      assertEquals(
        await env.verifyAuthorizationProof(
          wrapper.toEnvelope(),
          sourceEntry,
          actorEntry,
          payerEntry,
        ),
        false,
      );
      proof = "bypassed";
      await assertRejects(
        () =>
          env.verifyAuthorizationProof(
            wrapper.toEnvelope(),
            sourceEntry,
            actorEntry,
            payerEntry,
          ),
        ERROR.BridgeFailure,
      );
      assertEquals(await env.snapshots.capture(), before);
    });
  });

  it("exports detached validated bytes, resets deterministic fixtures and disposes after callback failure", async () => {
    let world: HostEnv | undefined;
    const failure = new Error("raw owner callback");
    const thrown = await assertRejects(() =>
      HostEnv.use({ seed: "raw-controls" }, async (env) => {
        world = env;
        const initial = await env.snapshots.capture();
        const account = await env.accounts.create({ balanceStroops: 37n });
        const snapshot = await env.snapshots.capture();
        const bytes = await env.snapshots.export(snapshot);
        assertEquals(bytes, snapshot.bytes);
        bytes.fill(0);
        assertEquals((await env.snapshots.capture()).bytes, snapshot.bytes);
        await env.reset();
        assertEquals((await env.snapshots.capture()).bytes, initial.bytes);
        assertEquals(
          (await env.accounts.create({ balanceStroops: 37n })).address,
          account.address,
        );
        throw failure;
      })
    );
    assertStrictEquals(thrown, failure);
    assert(world);
    assertThrows(() => world!.inspect(), ERROR.Disposed);
    assertEquals(await HostEnv.use({}, () => 37), 37);
  });

  it("rejects a reentrant raw operation from a caller getter without partially configuring state", async () => {
    await HostEnv.use({}, async (env) => {
      const before = await env.snapshots.capture();
      await assertRejects(() =>
        env.testing.network.configure({
          get base_fee() {
            env.storage.digest();
            return 100n;
          },
        }), ERROR.Busy);
      assertEquals((await env.snapshots.capture()).bytes, before.bytes);
    });
  });
});
