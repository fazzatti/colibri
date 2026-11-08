/** Test-only actual Core configuration governance, using the official cached guest. */
import { assert, assertEquals } from "@std/assert";
import { CoreEnv } from "@colibri/test-tooling/env/core";
import { Address, hash, Keypair, Operation, xdr } from "stellar-sdk";

export const upgradeWriterSha256 =
  "4b9316721487281d8201e1c6044544400f120253487971e339eb23a465516935";
export const key = (n: number) =>
  Keypair.fromRawEd25519Seed(new Uint8Array(32).fill(n));
export const source = key(137),
  payer = key(138),
  operationSource = key(139),
  destination = key(140),
  admin = key(141);
export const hex = (bytes: Uint8Array) =>
  Array.from(bytes, (n) => n.toString(16).padStart(2, "0")).join("");
export const accountKey = (who: Keypair) =>
  xdr.LedgerKey.account(
    new xdr.LedgerKeyAccount({ accountId: who.xdrAccountId() }),
  );
export const contents = (
  core: CoreEnv,
  taggedTransaction: xdr.TransactionSignaturePayloadTaggedTransaction,
) =>
  hash(
    new xdr.TransactionSignaturePayload({
      networkId: hash(core.networkPassphrase),
      taggedTransaction,
    }).toXDR(),
  );
export const signature = (who: Keypair, message: Uint8Array) =>
  new xdr.DecoratedSignature({
    hint: who.signatureHint(),
    signature: who.sign(message),
  });
export const ids = Array.from({ length: 21 }, (_, id) => id).filter((id) =>
  id !== 18 && id !== 20
);
export async function configuration(core: CoreEnv) {
  const values = await core.readLedgerEntries(
    ids.map((id) =>
      xdr.LedgerKey.configSetting(
        new xdr.LedgerKeyConfigSetting({
          configSettingId: xdr.ConfigSettingId.fromValue(id),
        }),
      )
    ),
  );
  return values.entries.map((entry, index) => {
    assert(entry?.data.type === "configSetting");
    assertEquals(entry.data.value.toXdrObject().configSettingID, ids[index]);
    return entry;
  });
}
async function close(core: CoreEnv) {
  await core.close(BigInt(core.latest().closeTime) + 1n);
}
export async function applySetup(
  core: CoreEnv,
  op: xdr.Operation,
  ro: xdr.LedgerKey[],
  rw: xdr.LedgerKey[],
  writeBytes = 3200,
) {
  const tx = new xdr.Transaction({
    sourceAccount: xdr.MuxedAccount.keyTypeEd25519(admin.rawPublicKey()),
    seqNum: core.account(admin.publicKey()).seqNum + 1n,
    fee: 10_000_100,
    cond: xdr.Preconditions.precondNone(),
    memo: xdr.Memo.memoNone(),
    operations: [op],
    ext: xdr.TransactionExt.sorobanData(
      new xdr.SorobanTransactionData({
        ext: xdr.SorobanTransactionDataExt.v0(),
        resources: new xdr.SorobanResources({
          instructions: 2_500_000,
          diskReadBytes: 3200,
          writeBytes,
          footprint: new xdr.LedgerFootprint({ readOnly: ro, readWrite: rw }),
        }),
        resourceFee: 10_000_000n,
      }),
    ),
  });
  const envelope = xdr.TransactionEnvelope.envelopeTypeTx(
    new xdr.TransactionV1Envelope({
      tx,
      signatures: [
        signature(
          admin,
          contents(
            core,
            xdr.TransactionSignaturePayloadTaggedTransaction.envelopeTypeTx(tx),
          ),
        ),
      ],
    }),
  );
  const submitted = await core.submit(envelope.toXDR("base64"));
  assertEquals(
    submitted.status,
    "PENDING",
    "official governance fixture setup must be accepted: " +
      JSON.stringify(submitted),
  );
  await close(core);
  const result = core.transaction(submitted.hash);
  assertEquals(
    result.status,
    "SUCCESS",
    "official governance setup must execute: " +
      JSON.stringify(
        result,
        (_, value) => typeof value === "bigint" ? value.toString() : value,
      ),
  );
}
export interface FreezeFixture {
  core: CoreEnv;
  /** Store an authenticated upgrade set before a queued case, without scheduling or applying it. */
  prepareUpgrade: (
    entries: readonly xdr.ConfigSettingEntry[],
  ) => Promise<xdr.ConfigUpgradeSetKey>;
  upgrade: (entries: readonly xdr.ConfigSettingEntry[]) => Promise<{
    accepted: boolean;
    adminError: string | null;
    reference: xdr.ConfigUpgradeSetKey;
  }>;
  set: (
    keys: readonly xdr.LedgerKey[],
    bypass: readonly Uint8Array[],
  ) => Promise<void>;
}
export async function createFixture(
  binary: string,
  manifest: Parameters<typeof CoreEnv.create>[0]["manifest"],
  protocol: number,
  options: {
    missingSource?: boolean;
    missingOperationSource?: boolean;
    createDestination?: boolean;
    parentDirectory?: string;
    emitClassicEvents?: boolean;
    /** Optional real governance preparation before the single tested upgrade. */
    initialConfiguration?: (
      entries: readonly xdr.ConfigSettingEntry[],
    ) => readonly xdr.ConfigSettingEntry[];
  } = {},
): Promise<FreezeFixture> {
  const core = await CoreEnv.create({
    binary,
    manifest,
    protocolVersion: protocol,
    testingHighLimits: false,
    ...(options.parentDirectory === undefined
      ? {}
      : { parentDirectory: options.parentDirectory }),
    ...(options.emitClassicEvents === undefined
      ? {}
      : { emitClassicEvents: options.emitClassicEvents }),
    networkPassphrase:
      "Colibri CAP77 actual Core; isolated synthetic ledger only",
  });
  try {
    await core.upgrade({ baseReserve: 5_000_000 });
    await close(core);
    for (const who of [source, payer, operationSource, destination, admin]) {
      if (who === source && options.missingSource) continue;
      if (who === operationSource && options.missingOperationSource) continue;
      if (who === destination && !options.createDestination) continue;
      await core.createAccount(who, "1000");
    }
    const wasm = await Deno.readFile(
      new URL("../fixtures/core-upgrade-writer.wasm", import.meta.url),
    );
    assertEquals(wasm.length, 460);
    assertEquals(hex(hash(wasm)), upgradeWriterSha256);
    const codeHash = hash(wasm),
      code = xdr.LedgerKey.contractCode(
        new xdr.LedgerKeyContractCode({ hash: codeHash }),
      );
    await applySetup(core, Operation.uploadContractWasm({ wasm }), [], [code]);
    const preimage = xdr.ContractIdPreimage.contractIdPreimageFromAddress(
      new xdr.ContractIdPreimageFromAddress({
        address: new Address(admin.publicKey()).toScAddress(),
        salt: new Uint8Array(32).fill(91),
      }),
    );
    const id = hash(
      xdr.HashIdPreimage.envelopeTypeContractId(
        new xdr.HashIdPreimageContractId({
          networkId: hash(core.networkPassphrase),
          contractIdPreimage: preimage,
        }),
      ).toXDR(),
    );
    const address = Address.contract(id),
      instance = xdr.LedgerKey.contractData(
        new xdr.LedgerKeyContractData({
          contract: address.toScAddress(),
          key: xdr.ScVal.scvLedgerKeyContractInstance(),
          durability: xdr.ContractDataDurability.persistent,
        }),
      );
    const args = new xdr.CreateContractArgsV2({
      contractIdPreimage: preimage,
      executable: xdr.ContractExecutable.contractExecutableWasm(codeHash),
      constructorArgs: [],
    });
    const auth = new xdr.SorobanAuthorizationEntry({
      credentials: xdr.SorobanCredentials.sorobanCredentialsSourceAccount(),
      rootInvocation: new xdr.SorobanAuthorizedInvocation({
        function: xdr.SorobanAuthorizedFunction
          .sorobanAuthorizedFunctionTypeCreateContractV2HostFn(args),
        subInvocations: [],
      }),
    });
    await applySetup(
      core,
      Operation.invokeHostFunction({
        func: xdr.HostFunction.hostFunctionTypeCreateContractV2(args),
        auth: [auth],
      }),
      [code],
      [instance],
    );
    const stageUpgrade: FreezeFixture["prepareUpgrade"] = async (entries) => {
      const set = new xdr.ConfigUpgradeSet({
        updatedEntry: [...entries],
      });
      const bytes = set.toXDR(), contentHash = hash(bytes);
      const stored = xdr.LedgerKey.contractData(
        new xdr.LedgerKeyContractData({
          contract: address.toScAddress(),
          key: xdr.ScVal.scvBytes(contentHash),
          durability: xdr.ContractDataDurability.temporary,
        }),
      );
      await applySetup(
        core,
        Operation.invokeContractFunction({
          contract: address.toString(),
          function: "write",
          args: [xdr.ScVal.scvBytes(bytes)],
        }),
        [code],
        [instance, stored],
        // The serialized upgrade is itself stored by this setup transaction.
        // Full CPU and memory tables can exceed the small default declaration.
        Math.max(3200, bytes.length + 1024),
      );
      const reference = xdr.ConfigUpgradeSetKey.fromXdrObject({
        contractId: id,
        contentHash,
      });
      return reference;
    };
    const applyUpgrade: FreezeFixture["upgrade"] = async (entries) => {
      const reference = await stageUpgrade(entries);
      let accepted = true;
      let adminError: string | null = null;
      try {
        await core.upgrade({ configUpgradeSetKey: reference.toXDR("base64") });
      } catch (error) {
        assert(
          error instanceof Error &&
            error.message.includes(
              "Core rejected the upgrade: Error setting configUpgradeSet",
            ),
          "only an explicit actual Core config rejection is a negative witness",
        );
        accepted = false;
        adminError = error.message;
      }
      await close(core);
      return { accepted, adminError, reference };
    };
    if (options.initialConfiguration) {
      const current = (await configuration(core)).map((entry) => {
        assert(entry.data.type === "configSetting");
        return entry.data.value;
      });
      const prepared = await applyUpgrade(
        options.initialConfiguration(current),
      );
      assert(
        prepared.accepted,
        "initial real governance preparation must succeed",
      );
    }
    let installed = false;
    const upgrade: FreezeFixture["upgrade"] = async (entries) => {
      assert(
        !installed,
        "fresh configuration fixture is single-use; do not mix pending cases",
      );
      const result = await applyUpgrade(entries);
      installed = true;
      return result;
    };
    return {
      core,
      prepareUpgrade: async (entries) => {
        assert(!installed, "fresh configuration fixture is single-use");
        const reference = await stageUpgrade(entries);
        installed = true;
        return reference;
      },
      upgrade,
      set: async (keys, bypass) => {
        const result = await upgrade([
          xdr.ConfigSettingEntry.configSettingFrozenLedgerKeysDelta(
            new xdr.FrozenLedgerKeysDelta({
              keysToFreeze: keys.map((key) =>
                xdr.EncodedLedgerKey.fromXdrObject(key.toXDR())
              ),
              keysToUnfreeze: [],
            }),
          ),
          xdr.ConfigSettingEntry.configSettingFreezeBypassTxsDelta(
            new xdr.FreezeBypassTxsDelta({
              addTxs: bypass.map((value) => xdr.Hash.fromXdrObject(value)),
              removeTxs: [],
            }),
          ),
        ]);
        assert(
          result.accepted,
          "canonical frozen-key fixture governance must be accepted",
        );
        const actual = (await configuration(core)).map((entry) => {
          assert(entry.data.type === "configSetting");
          return entry.data.value;
        });
        const frozen = actual.find((value) =>
          value.type === "configSettingFrozenLedgerKeys"
        );
        const bypassed = actual.find((value) =>
          value.type === "configSettingFreezeBypassTxs"
        );
        assert(
          frozen?.type === "configSettingFrozenLedgerKeys" &&
            bypassed?.type === "configSettingFreezeBypassTxs",
        );
        assertEquals(
          frozen.value.keys.map((key) => hex(key.toXdrObject())).sort(),
          [...new Set(keys.map((key) => hex(key.toXDR())))].sort(),
          "real upgraded frozen keys",
        );
        assertEquals(
          bypassed.value.txHashes.map((value) => hex(value.toXdrObject()))
            .sort(),
          [...new Set(bypass.map(hex))].sort(),
          "real upgraded protocol bypass hashes",
        );
      },
    };
  } catch (error) {
    await core.dispose();
    throw error;
  }
}
