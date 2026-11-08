/** Actual signed resource applications in pinned Core and public private-engine Env. */
import { assert, assertEquals } from "@std/assert";
import { createEngineProfile, Env } from "@colibri/test-tooling/env";
import { CoreEnv, type CoreEnvOptions } from "@colibri/test-tooling/env/core";
import { Address, hash, type Keypair, nativeToScVal, xdr } from "stellar-sdk";
import { b64, hex } from "colibri-env-internal/engine/codec.ts";
import { recordColibriTests } from "colibri-internal/tests/recorder/suite.ts";
import {
  accountKey,
  admin,
  configuration,
  createFixture,
  signature,
  source,
} from "colibri-internal/env-engine/scripts/core-freeze-fixture.ts";

interface Input {
  options: CoreEnvOptions;
  artifactRoot: string;
  guestPath: string;
  guestSha256: string;
  outputPath: string;
  caseNames?: string[];
  excludeCaseNames?: string[];
  originalInputHashes?: Record<string, string>;
}
interface StateStep {
  name: string;
  method: string;
  args: xdr.ScVal[];
  ro: xdr.LedgerKey[];
  rw: xdr.LedgerKey[];
  keys: xdr.LedgerKey[];
  declarations?: { diskReadBytes?: number; writeBytes?: number };
  expected?: "SUCCESS" | "FAILED";
  expectedEntryBytes?: number;
  sizeKey?: xdr.LedgerKey;
}
interface StateCase extends StateStep {
  preparation?: StateStep[];
}
const input = JSON.parse(await Deno.readTextFile(Deno.args[0])) as Input;
assert(input.options.binary && input.options.parentDirectory);
assertEquals(
  input.options.manifest.sha256,
  "380ab48642bd5ad59f6c3e9fce51413ebc03981c4c4b37917d68104121333e14",
);
const guest = await Deno.readFile(input.guestPath);
assertEquals(hex(hash(guest)), input.guestSha256);
assert(WebAssembly.validate(guest));
const code = xdr.LedgerKey.contractCode(
  new xdr.LedgerKeyContractCode({ hash: hash(guest) }),
);

function stateCases(
  address: xdr.ScAddress,
  settings: readonly xdr.ConfigSettingEntry[],
): StateCase[] {
  const cost = settings.find((s) =>
    s.type === "configSettingContractLedgerCostV0"
  );
  assert(cost?.type === "configSettingContractLedgerCostV0");
  const entryLimit = settings.find((s) =>
    s.type === "configSettingContractDataEntrySizeBytes"
  );
  assert(entryLimit?.type === "configSettingContractDataEntrySizeBytes");
  const footprint = settings.find((s) =>
    s.type === "configSettingContractLedgerCostExtV0"
  );
  assert(footprint?.type === "configSettingContractLedgerCostExtV0");
  const keyLimit = settings.find((s) =>
    s.type === "configSettingContractDataKeySizeBytes"
  );
  assert(keyLimit?.type === "configSettingContractDataKeySizeBytes");
  const instance = xdr.LedgerKey.contractData(
    new xdr.LedgerKeyContractData({
      contract: address,
      key: xdr.ScVal.scvLedgerKeyContractInstance(),
      durability: xdr.ContractDataDurability.persistent,
    }),
  );
  const marker = dataKey(address, "marker");
  const data = xdr.ScVal.scvSymbol("data");
  const u32 = (n: number) => nativeToScVal(n, { type: "u32" });
  const key = (value: xdr.ScVal, mode: number) =>
    xdr.LedgerKey.contractData(
      new xdr.LedgerKeyContractData({
        contract: address,
        key: value,
        durability: mode === 1
          ? xdr.ContractDataDurability.temporary
          : xdr.ContractDataDurability.persistent,
      }),
    );
  const entrySize = (k: xdr.ScVal, value: xdr.ScVal, mode: number) =>
    new xdr.LedgerEntry({
      lastModifiedLedgerSeq: 0,
      ext: xdr.LedgerEntryExt.v0(),
      data: xdr.LedgerEntryData.contractData(
        new xdr.ContractDataEntry({
          ext: xdr.ExtensionPoint.v0(),
          contract: address,
          key: mode === 2 ? xdr.ScVal.scvLedgerKeyContractInstance() : k,
          durability: mode === 1
            ? xdr.ContractDataDurability.temporary
            : xdr.ContractDataDurability.persistent,
          val: mode === 2
            ? xdr.ScVal.scvContractInstance(
              new xdr.ScContractInstance({
                executable: xdr.ContractExecutable.contractExecutableWasm(
                  hash(guest),
                ),
                storage: [new xdr.ScMapEntry({ key: k, val: value })],
              }),
            )
            : value,
        }),
      ),
    }).toXDR().length;
  const step = (
    name: string,
    method: string,
    args: xdr.ScVal[],
    mode: number,
    values: xdr.ScVal[],
  ): StateStep => {
    const storage = mode === 2 ? [] : values.map((k) => key(k, mode));
    const reading = method === "read_many";
    return {
      name,
      method,
      args,
      ro: [
        code,
        ...(mode === 2 && !reading ? [] : [instance]),
        ...(reading ? storage : []),
      ],
      rw: [
        ...(mode === 2 && !reading ? [instance] : []),
        marker,
        ...(reading ? [] : storage),
      ],
      keys: [code, instance, marker, ...storage],
    };
  };
  const rows: StateCase[] = [];
  for (const mode of [0, 1, 2]) {
    const label = ["persistent", "temporary", "instance"][mode];
    for (
      const [shape, value] of [
        ["u32", u32(7)],
        ["bytes-empty", xdr.ScVal.scvBytes(new Uint8Array())],
        ["string-empty", xdr.ScVal.scvString("")],
        ["vector-empty", xdr.ScVal.scvVec([])],
        ["map-empty", xdr.ScVal.scvMap([])],
      ] as const
    ) {
      rows.push({
        ...step(
          `write-${label}-${shape}`,
          "write",
          [data, value, u32(mode)],
          mode,
          [data],
        ),
        expected: "SUCCESS",
        expectedEntryBytes: entrySize(data, value, mode),
        sizeKey: mode === 2 ? instance : key(data, mode),
      });
    }
    for (const shape of ["bytes", "string", "vector", "map"]) {
      const make = (n: number) =>
        shape === "bytes"
          ? xdr.ScVal.scvBytes(new Uint8Array(n).fill(7))
          : shape === "string"
          ? xdr.ScVal.scvString("z".repeat(n))
          : shape === "vector"
          ? xdr.ScVal.scvVec(Array.from({ length: n }, () => u32(7)))
          : xdr.ScVal.scvMap(Array.from({ length: n }, (_, j) =>
            new xdr.ScMapEntry({ key: u32(j), val: u32(7) })));
      const unit = shape === "vector" ? 8 : shape === "map" ? 16 : 4;
      const payloadUnit = shape === "vector" || shape === "map" ? 1 : 4;
      const n =
        Math.floor((entryLimit.value - entrySize(data, make(0), mode)) / unit) *
        payloadUnit;
      for (
        const [bound, length] of [["below", n - payloadUnit], ["at", n], [
          "above",
          n + payloadUnit,
        ]] as const
      ) {
        const value = make(length);
        const bytes = entrySize(data, value, mode);
        rows.push({
          ...step(
            `entry-${label}-${shape}-${bound}`,
            "write",
            [data, value, u32(mode)],
            mode,
            [data],
          ),
          expected: bytes <= entryLimit.value ? "SUCCESS" : "FAILED",
          expectedEntryBytes: bytes,
          sizeKey: mode === 2 ? instance : key(data, mode),
        });
        if (shape !== "bytes") {
          rows.push({
            ...step(
              `update-entry-${label}-${shape}-${bound}`,
              "write",
              [data, value, u32(mode)],
              mode,
              [data],
            ),
            preparation: [
              step(
                `prepare-update-${label}-${shape}`,
                "write",
                [data, make(1), u32(mode)],
                mode,
                [data],
              ),
            ],
            expected: bytes <= entryLimit.value ? "SUCCESS" : "FAILED",
            expectedEntryBytes: bytes,
            sizeKey: mode === 2 ? instance : key(data, mode),
          });
        }
      }
      if (shape !== "bytes") {
        const value = make(0);
        rows.push({
          ...step(
            `shrink-entry-${label}-${shape}`,
            "write",
            [data, value, u32(mode)],
            mode,
            [data],
          ),
          preparation: [
            step(
              `prepare-shrink-${label}-${shape}`,
              "write",
              [data, make(n), u32(mode)],
              mode,
              [data],
            ),
          ],
          expected: "SUCCESS",
          expectedEntryBytes: entrySize(data, value, mode),
          sizeKey: mode === 2 ? instance : key(data, mode),
        });
      }
    }
    if (mode !== 0) {
      const base = step(
        `access-${label}`,
        "write",
        [data, u32(7), u32(mode)],
        mode,
        [data],
      );
      rows.push({
        ...base,
        name: `missing-write-access-${label}`,
        ro: mode === 2 ? [code] : base.ro,
        rw: [marker],
        expected: "FAILED",
      });
      rows.push({
        ...base,
        name: `readonly-write-access-${label}`,
        ro: mode === 2 ? [code, instance] : [...base.ro, key(data, mode)],
        rw: [marker],
        expected: "FAILED",
      });
    }
    const initial = step(
      `prepare-${label}-data`,
      "write",
      [data, u32(9), u32(mode)],
      mode,
      [data],
    );
    for (const method of ["read_many", "erase"]) {
      const args = method === "read_many"
        ? [xdr.ScVal.scvVec([data]), u32(mode)]
        : [data, u32(mode)];
      rows.push({
        ...step(`${method}-${label}-existing`, method, args, mode, [data]),
        preparation: [initial],
        expected: "SUCCESS",
        ...(method === "read_many"
          ? { declarations: { diskReadBytes: 0 } }
          : {}),
      });
    }
    const write = step(
      `write-${label}-declaration`,
      "write",
      [data, u32(7), u32(mode)],
      mode,
      [data],
    );
    const total = entrySize(xdr.ScVal.scvSymbol("marker"), u32(mode), 0) +
      entrySize(data, u32(7), mode);
    for (
      const [bound, declared] of [["zero", 0], ["below", total - 1], [
        "at",
        total,
      ], ["above", total + 1]] as const
    ) {
      rows.push({
        ...write,
        name: `actual-write-${label}-${bound}`,
        declarations: { writeBytes: declared },
        expected: declared >= total ? "SUCCESS" : "FAILED",
      });
    }
  }
  for (
    const n of [
      0,
      Math.floor((keyLimit.value - 52) / 4) * 4 - 4,
      Math.floor((keyLimit.value - 52) / 4) * 4,
    ]
  ) {
    const k = xdr.ScVal.scvBytes(new Uint8Array(n).fill(3));
    assert(key(k, 0).toXDR().length <= keyLimit.value);
    rows.push({
      ...step(`actual-key-bytes-${n}`, "write", [k, u32(7), u32(0)], 0, [k]),
      expected: "SUCCESS",
    });
  }
  const missing = step(
    "missing-write-access",
    "write",
    [data, u32(7), u32(0)],
    0,
    [data],
  );
  rows.push({ ...missing, rw: [key(data, 0)], expected: "FAILED" });
  const readonly = step(
    "readonly-write-access",
    "write",
    [data, u32(7), u32(0)],
    0,
    [data],
  );
  rows.push({
    ...readonly,
    ro: [...readonly.ro, key(data, 0)],
    rw: [marker],
    expected: "FAILED",
  });
  const count = Math.min(
    cost.value.txMaxWriteLedgerEntries,
    footprint.value.txMaxFootprintEntries,
  ) - 3;
  const manyKeys = Array.from(
    { length: count },
    (_, j) => xdr.ScVal.scvSymbol(`k${j}`),
  );
  const maximum = step(
    "write-count-at-maximum",
    "write_many",
    [xdr.ScVal.scvVec(manyKeys), u32(7), u32(0)],
    0,
    manyKeys,
  );
  rows.push({
    ...maximum,
    ro: [],
    rw: [...maximum.ro, ...maximum.rw],
    expected: "SUCCESS",
  });
  const names = [
    xdr.ScVal.scvSymbol("k0"),
    xdr.ScVal.scvSymbol("k1"),
    xdr.ScVal.scvSymbol("long2"),
  ];
  let exact = -1;
  for (
    let n = Math.floor(cost.value.txMaxWriteBytes / 3);
    n >= Math.floor(cost.value.txMaxWriteBytes / 3) - 128;
    n--
  ) {
    if (n % 4 !== 0) continue;
    const v = xdr.ScVal.scvBytes(new Uint8Array(n));
    const total = names.reduce(
      (sum, k) => sum + entrySize(k, v, 0),
      entrySize(xdr.ScVal.scvSymbol("marker"), u32(3), 0),
    );
    if (total === cost.value.txMaxWriteBytes) {
      exact = n;
      break;
    }
  }
  assert(exact >= 4, "construct exact maximum-write-byte fixture before Core");
  for (
    const [bound, n] of [["below", exact - 4], ["at", exact], [
      "above",
      exact + 4,
    ]] as const
  ) {
    rows.push({
      ...step(
        `combined-write-bytes-${bound}`,
        "write_many",
        [
          xdr.ScVal.scvVec(names),
          xdr.ScVal.scvBytes(new Uint8Array(n).fill(5)),
          u32(0),
        ],
        0,
        names,
      ),
      expected: bound === "above" ? "FAILED" : "SUCCESS",
    });
  }
  assertEquals(new Set(rows.map((r) => r.name)).size, rows.length);
  return rows;
}
const resourceIds = new Set([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 15]);
const id = (setting: xdr.ConfigSettingEntry) =>
  setting.toXdrObject().configSettingID;
async function record(value: unknown) {
  await Deno.writeTextFile(input.outputPath, JSON.stringify(value) + "\n", {
    append: true,
  });
}
function ttl(key: xdr.LedgerKey) {
  return xdr.LedgerKey.ttl(
    new xdr.LedgerKeyTtl({ keyHash: hash(key.toXDR()) }),
  );
}
function dataKey(address: xdr.ScAddress, name: string, temporary = false) {
  return xdr.LedgerKey.contractData(
    new xdr.LedgerKeyContractData({
      contract: address,
      key: xdr.ScVal.scvSymbol(name),
      durability: temporary
        ? xdr.ContractDataDurability.temporary
        : xdr.ContractDataDurability.persistent,
    }),
  );
}
function envelope(
  network: string,
  sequence: bigint,
  who: Keypair,
  fn: xdr.HostFunction,
  ro: xdr.LedgerKey[],
  rw: xdr.LedgerKey[],
  auth: xdr.SorobanAuthorizationEntry[] = [],
  declarations: { diskReadBytes?: number; writeBytes?: number } = {},
) {
  const tx = new xdr.Transaction({
    sourceAccount: xdr.MuxedAccount.keyTypeEd25519(who.rawPublicKey()),
    fee: 1_000_000_100,
    seqNum: sequence,
    cond: xdr.Preconditions.precondNone(),
    memo: xdr.Memo.memoNone(),
    operations: [
      new xdr.Operation({
        sourceAccount: null,
        body: xdr.OperationBody.invokeHostFunction(
          new xdr.InvokeHostFunctionOp({ hostFunction: fn, auth }),
        ),
      }),
    ],
    ext: xdr.TransactionExt.sorobanData(
      new xdr.SorobanTransactionData({
        ext: xdr.SorobanTransactionDataExt.v0(),
        resourceFee: 1_000_000_000n,
        resources: new xdr.SorobanResources({
          instructions: 400_000_000,
          diskReadBytes: declarations.diskReadBytes ?? 200_000,
          writeBytes: declarations.writeBytes ?? 132_096,
          footprint: new xdr.LedgerFootprint({ readOnly: ro, readWrite: rw }),
        }),
      }),
    ),
  });
  return xdr.TransactionEnvelope.envelopeTypeTx(
    new xdr.TransactionV1Envelope({
      tx,
      signatures: [
        signature(
          who,
          hash(
            new xdr.TransactionSignaturePayload({
              networkId: hash(network),
              taggedTransaction: xdr
                .TransactionSignaturePayloadTaggedTransaction.envelopeTypeTx(
                  tx,
                ),
            }).toXDR(),
          ),
        ),
      ],
    }),
  );
}
async function sync(core: CoreEnv, env: Env) {
  const header = xdr.LedgerHeader.fromXDR(core.latest().headerXdr, "base64");
  await env.testing.ledger.set({
    sequence: header.ledgerSeq,
    timestamp: header.scpValue.closeTime,
  });
  await env.testing.network.configure({
    base_fee: BigInt(header.baseFee),
    base_reserve: BigInt(header.baseReserve),
  });
  const entries = await configuration(core);
  await env.testing.network.loadConfiguration({
    configSettingEntries: entries.map((entry) => {
      assert(entry.data.type === "configSetting");
      return entry.data.value;
    }),
    ledgerEntries: entries,
    provenance: {
      label: "Actual Core Mainnet resources and dynamic state window",
      ledger: header.ledgerSeq,
    },
  });
  return entries;
}
async function readCoreEntries(core: CoreEnv, keys: readonly xdr.LedgerKey[]) {
  const header = core.latest().headerXdr;
  const entries: (xdr.LedgerEntry | null)[] = [];
  for (let offset = 0; offset < keys.length; offset += 100) {
    entries.push(
      ...(await core.readLedgerEntries(keys.slice(offset, offset + 100)))
        .entries,
    );
    assertEquals(
      core.latest().headerXdr,
      header,
      "bounded reads preserve the closed-ledger snapshot",
    );
  }
  return entries;
}
async function compareStorage(core: CoreEnv, env: Env, keys: xdr.LedgerKey[]) {
  const entries = await readCoreEntries(core, [...keys, ...keys.map(ttl)]);
  for (let offset = 0; offset < keys.length; offset += 100) {
    const views = await env.storage.inspect(keys.slice(offset, offset + 100));
    for (let local = 0; local < views.length; local++) {
      const index = offset + local;
      const view = views[local];
      assertEquals(view.state, entries[index] ? "live" : "missing");
      if (view.state === "live") {
        assertEquals(view.entry.toXDR(), entries[index]?.toXDR());
        assertEquals(
          view.ttlEntry?.toXDR(),
          entries[index + keys.length]?.toXDR(),
        );
      }
    }
  }
  return entries.map((entry) => entry?.toXDR("base64") ?? null);
}
async function apply(
  core: CoreEnv,
  env: Env,
  who: Keypair,
  tx: xdr.TransactionEnvelope,
  name: string,
  keys: xdr.LedgerKey[],
  stage: "application" | "preparation" = "application",
) {
  const original = tx.toXDR();
  const protocol =
    xdr.LedgerHeader.fromXDR(core.latest().headerXdr, "base64").ledgerVersion;
  const expectedHash = input.originalInputHashes?.[`${protocol}:${name}`];
  if (expectedHash) {
    assertEquals(
      hex(hash(original)),
      expectedHash,
      "original failed or retained signed wire must remain byte-identical",
    );
  }
  const before = (await core.readLedgerEntries([accountKey(who)])).entries[0];
  assert(before?.data.type === "account");
  assertEquals(
    (await env.accounts.get(who.publicKey()))?.toXDR(),
    before.toXDR(),
  );
  const submitted = await core.submit(tx.toXDR("base64"));
  assertEquals(
    submitted.status,
    "PENDING",
    name + ": actual Core must admit the original input",
  );
  const closed = await core.close(BigInt(core.latest().closeTime) + 1n);
  const native = core.transaction(submitted.hash);
  assert(
    native.status === "SUCCESS" || native.status === "FAILED",
    "included Core result required",
  );
  const header = xdr.LedgerHeader.fromXDR(closed.headerXdr, "base64");
  await env.testing.ledger.set({
    sequence: header.ledgerSeq,
    timestamp: header.scpValue.closeTime,
  });
  const portable = await env.transactions.apply(tx);
  const after = (await core.readLedgerEntries([accountKey(who)])).entries[0];
  const actualEntries = await readCoreEntries(core, [
    ...keys,
    ...keys.map(ttl),
  ]);
  await record({
    stage,
    name,
    protocol: header.ledgerVersion,
    envelopeXdr: tx.toXDR("base64"),
    envelopeSha256: hex(hash(original)),
    sourceBefore: before.toXDR("base64"),
    sourceAfter: after?.toXDR("base64"),
    closedHeaderXdr: closed.headerXdr,
    coreStatus: native.status,
    coreResultXdr: native.resultXdr,
    coreMetaXdr: native.resultMetaXdr,
    portablePhase: portable.phase,
    portableResultXdr: portable.transactionResult.toXDR("base64"),
    storageKeys: keys.map((key) => key.toXDR("base64")),
    storageAfter: actualEntries.map((entry) => entry?.toXDR("base64") ?? null),
    configurationMode: "explicit-exact-Core-state-and-Mainnet-resource-costs",
  });
  assertEquals(portable.phase, "applied");
  assertEquals(portable.success, native.status === "SUCCESS");
  assertEquals(portable.transactionResult.toXDR("base64"), native.resultXdr);
  assertEquals(
    (await env.accounts.get(who.publicKey()))?.toXDR(),
    after?.toXDR(),
  );
  await compareStorage(core, env, keys);
  assertEquals(tx.toXDR(), original);
  assertEquals(env.inspect().config.envelope_auth, "enforce");
  assertEquals(env.inspect().config.contract_auth, "enforce");
  return native.status;
}
function bootstrap(entries: readonly xdr.ConfigSettingEntry[]) {
  const cost = entries.find((e) =>
    e.type === "configSettingContractLedgerCostV0"
  );
  assert(cost?.type === "configSettingContractLedgerCostV0");
  return [
    xdr.ConfigSettingEntry.configSettingContractLedgerCostV0(
      xdr.ConfigSettingContractLedgerCostV0.fromXdrObject({
        ...cost.value.toXdrObject(),
        ledgerMaxWriteBytes: Math.max(8192, cost.value.ledgerMaxWriteBytes),
        txMaxWriteBytes: Math.max(8192, cost.value.txMaxWriteBytes),
      }),
    ),
    xdr.ConfigSettingEntry.configSettingContractDataEntrySizeBytes(8192),
  ];
}
const plans = await Promise.all([28, 29].map(async (protocol) => {
  const stem = `${input.artifactRoot}/artifacts-p${protocol}/host-${
    protocol === 28 ? "28-0-2" : "29-0-1"
  }`;
  const profile = createEngineProfile(
    JSON.parse(await Deno.readTextFile(stem + ".json")),
    () => Deno.readFile(stem + ".wasm.gz").then(b64),
  );
  const env = await Env.create({ profile });
  try {
    const view = await env.testing.network.getConfiguration();
    const target = view.configSettingEntries.filter((e) =>
      resourceIds.has(id(e))
    );
    assertEquals(target.length, 12);
    assert(
      new xdr.ConfigUpgradeSet({ updatedEntry: target }).toXDR().length +
          1024 <= 8192,
    );
    assertEquals(view.parameters.txMaxInstructions, 400_000_000n);
    return { protocol, profile, target };
  } finally {
    await env.dispose();
  }
}));

const expectedNetwork =
  "Colibri CAP77 actual Core; isolated synthetic ledger only";
const preimage = xdr.ContractIdPreimage.contractIdPreimageFromAddress(
  new xdr.ContractIdPreimageFromAddress({
    address: Address.fromString(admin.publicKey()).toScAddress(),
    salt: new Uint8Array(32).fill(73),
  }),
);
const plannedAddress = Address.contract(
  hash(
    xdr.HashIdPreimage.envelopeTypeContractId(
      new xdr.HashIdPreimageContractId({
        networkId: hash(expectedNetwork),
        contractIdPreimage: preimage,
      }),
    ).toXDR(),
  ),
).toScAddress();
if (Deno.args[1] === "--preflight-only") {
  const manifest = [];
  for (const plan of plans) {
    const rows = stateCases(plannedAddress, plan.target);
    const cost = plan.target.find((s) =>
      s.type === "configSettingContractLedgerCostV0"
    );
    assert(cost?.type === "configSettingContractLedgerCostV0");
    const fp = plan.target.find((s) =>
      s.type === "configSettingContractLedgerCostExtV0"
    );
    assert(fp?.type === "configSettingContractLedgerCostExtV0");
    const keyMax = plan.target.find((s) =>
      s.type === "configSettingContractDataKeySizeBytes"
    );
    assert(keyMax?.type === "configSettingContractDataKeySizeBytes");
    for (const row of rows) {
      for (const action of [...(row.preparation ?? []), row]) {
        assert(action.rw.length <= cost.value.txMaxWriteLedgerEntries);
        assert(
          action.ro.length + action.rw.length <= fp.value.txMaxFootprintEntries,
        );
        assertEquals(
          new Set([...action.ro, ...action.rw].map((k) => k.toXDR("base64")))
            .size,
          action.ro.length + action.rw.length,
        );
        assert(
          [...action.ro, ...action.rw].every((k) =>
            k.toXDR().length <= keyMax.value
          ),
        );
        const fn = xdr.HostFunction.hostFunctionTypeInvokeContract(
          new xdr.InvokeContractArgs({
            contractAddress: plannedAddress,
            functionName: action.method,
            args: action.args,
          }),
        );
        const tx = envelope(
          expectedNetwork,
          1n,
          source,
          fn,
          action.ro,
          action.rw,
          [],
          action.declarations,
        );
        assertEquals(
          xdr.TransactionEnvelope.fromXDR(tx.toXDR()).toXDR(),
          tx.toXDR(),
        );
        assert(tx.type === "envelopeTypeTx");
        assert(
          source.verify(
            hash(
              new xdr.TransactionSignaturePayload({
                networkId: hash(expectedNetwork),
                taggedTransaction: xdr
                  .TransactionSignaturePayloadTaggedTransaction.envelopeTypeTx(
                    tx.value.tx,
                  ),
              }).toXDR(),
            ),
            tx.value.signatures[0].signature.toBytes(),
          ),
        );
      }
    }
    manifest.push({
      protocol: plan.protocol,
      names: rows.map((r) => r.name),
      cases: rows.length,
      preparationApplications: rows.reduce(
        (n, r) => n + (r.preparation?.length ?? 0),
        0,
      ),
    });
  }
  await Deno.writeTextFile(
    input.outputPath,
    JSON.stringify({
      status: "ALL_STATE_FIXTURE_INPUTS_VERIFIED_OFFLINE",
      manifest,
    }) + "\n",
  );
  console.log(JSON.stringify({ manifest, noCoreProcessStarted: true }));
} else {
  const { describe, it, beforeAll } = recordColibriTests(import.meta.url);
  for (const plan of plans) {
    const rows = stateCases(plannedAddress, plan.target);
    const cases = rows.filter((r) =>
      (!input.caseNames || input.caseNames.includes(r.name)) &&
      !input.excludeCaseNames?.includes(r.name)
    );
    if (input.caseNames) assertEquals(cases.length, input.caseNames.length);
    describe(`Mainnet resource actual application P${plan.protocol}`, () => {
      let saved: Awaited<ReturnType<CoreEnv["captureState"]>>;
      let snapshot: Awaited<ReturnType<Env["snapshots"]["capture"]>>;
      let address: xdr.ScAddress;
      beforeAll(async () => {
        const fixture = await createFixture(
          input.options.binary!,
          input.options.manifest,
          plan.protocol,
          {
            parentDirectory: input.options.parentDirectory,
            emitClassicEvents: true,
            initialConfiguration: bootstrap,
          },
        );
        const core = fixture.core;
        const env = await Env.create({
          profile: plan.profile,
          networkPassphrase: core.networkPassphrase,
        });
        try {
          const upgraded = await fixture.upgrade(plan.target);
          assert(upgraded.accepted);
          await sync(core, env);
          for (const who of [source, admin]) {
            const account =
              (await core.readLedgerEntries([accountKey(who)])).entries[0];
            assert(account?.data.type === "account");
            await env.accounts.import(account);
          }
          assertEquals(
            await apply(
              core,
              env,
              admin,
              envelope(
                core.networkPassphrase,
                core.account(admin.publicKey()).seqNum + 1n,
                admin,
                xdr.HostFunction.hostFunctionTypeUploadContractWasm(guest),
                [],
                [code],
              ),
              "setup-upload",
              [code],
            ),
            "SUCCESS",
          );
          const preimage = xdr.ContractIdPreimage.contractIdPreimageFromAddress(
            new xdr.ContractIdPreimageFromAddress({
              address: Address.fromString(admin.publicKey()).toScAddress(),
              salt: new Uint8Array(32).fill(73),
            }),
          );
          address = Address.contract(
            hash(
              xdr.HashIdPreimage.envelopeTypeContractId(
                new xdr.HashIdPreimageContractId({
                  networkId: hash(core.networkPassphrase),
                  contractIdPreimage: preimage,
                }),
              ).toXDR(),
            ),
          ).toScAddress();
          const instance = xdr.LedgerKey.contractData(
            new xdr.LedgerKeyContractData({
              contract: address,
              key: xdr.ScVal.scvLedgerKeyContractInstance(),
              durability: xdr.ContractDataDurability.persistent,
            }),
          );
          const create = new xdr.CreateContractArgsV2({
            contractIdPreimage: preimage,
            executable: xdr.ContractExecutable.contractExecutableWasm(
              hash(guest),
            ),
            constructorArgs: [],
          });
          const auth = new xdr.SorobanAuthorizationEntry({
            credentials: xdr.SorobanCredentials
              .sorobanCredentialsSourceAccount(),
            rootInvocation: new xdr.SorobanAuthorizedInvocation({
              function: xdr.SorobanAuthorizedFunction
                .sorobanAuthorizedFunctionTypeCreateContractV2HostFn(create),
              subInvocations: [],
            }),
          });
          assertEquals(
            await apply(
              core,
              env,
              admin,
              envelope(
                core.networkPassphrase,
                core.account(admin.publicKey()).seqNum + 1n,
                admin,
                xdr.HostFunction.hostFunctionTypeCreateContractV2(create),
                [code],
                [instance],
                [auth],
              ),
              "setup-create",
              [code, instance],
            ),
            "SUCCESS",
          );
          const config = await sync(core, env);
          await record({
            stage: "context",
            protocol: plan.protocol,
            headerXdr: core.latest().headerXdr,
            configuration: config.map((entry) => entry.toXDR("base64")),
            guestSha256: input.guestSha256,
            guestAddress: Address.fromScAddress(address).toString(),
          });
          snapshot = await env.snapshots.capture();
          saved = await core.captureState();
        } finally {
          await env.dispose();
          await core.dispose();
        }
      });
      for (const row of cases) {
        it(row.name, async () => {
          const core = await CoreEnv.fromState(saved, {
            ...input.options,
            rpc: undefined,
          });
          const env = await Env.create({
            profile: plan.profile,
            networkPassphrase: core.networkPassphrase,
          });
          try {
            await env.snapshots.restore(snapshot);
            assertEquals(address.toXDR(), plannedAddress.toXDR());
            for (const preparation of row.preparation ?? []) {
              const fn = xdr.HostFunction.hostFunctionTypeInvokeContract(
                new xdr.InvokeContractArgs({
                  contractAddress: address,
                  functionName: preparation.method,
                  args: preparation.args,
                }),
              );
              assertEquals(
                await apply(
                  core,
                  env,
                  source,
                  envelope(
                    core.networkPassphrase,
                    core.account(source.publicKey()).seqNum + 1n,
                    source,
                    fn,
                    preparation.ro,
                    preparation.rw,
                    [],
                    preparation.declarations,
                  ),
                  `${row.name}/preparation`,
                  preparation.keys,
                  "preparation",
                ),
                "SUCCESS",
              );
            }
            const fn = xdr.HostFunction.hostFunctionTypeInvokeContract(
              new xdr.InvokeContractArgs({
                contractAddress: address,
                functionName: row.method,
                args: row.args,
              }),
            );
            const status = await apply(
              core,
              env,
              source,
              envelope(
                core.networkPassphrase,
                core.account(source.publicKey()).seqNum + 1n,
                source,
                fn,
                row.ro,
                row.rw,
                [],
                row.declarations,
              ),
              row.name,
              row.keys,
            );
            if (row.expected) {
              assertEquals(
                status,
                row.expected,
                row.name + ": actual Core boundary outcome",
              );
            }
            if (
              status === "SUCCESS" && row.expectedEntryBytes !== undefined &&
              row.sizeKey
            ) {
              const stored =
                (await core.readLedgerEntries([row.sizeKey])).entries[0];
              assert(stored);
              assertEquals(
                stored.toXDR().length,
                row.expectedEntryBytes,
                row.name + ": exact serialized entry size",
              );
            }
          } finally {
            await env.dispose();
            await core.dispose();
          }
        });
      }
    });
  }
}
