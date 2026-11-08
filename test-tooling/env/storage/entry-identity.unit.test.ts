import { assertThrows } from "@std/assert";
import { recordColibriTests } from "colibri-internal/tests/recorder/suite.ts";
import { Address, Keypair, xdr } from "stellar-sdk";
import { assertEntryIdentity } from "@/env/storage/entry-identity.ts";
import * as ERROR from "@/env/error.ts";

const { describe, it } = recordColibriTests(import.meta.url);
const signer = Keypair.fromRawEd25519Seed(new Uint8Array(32).fill(43));
const other = Keypair.fromRawEd25519Seed(new Uint8Array(32).fill(44));
const wrap = (data: xdr.LedgerEntryData) =>
  new xdr.LedgerEntry({
    lastModifiedLedgerSeq: 90,
    data,
    ext: xdr.LedgerEntryExt.v0(),
  });
const nativePair = (key: xdr.LedgerKey, entry: xdr.LedgerEntry) =>
  assertEntryIdentity(
    xdr.LedgerKey.fromXDR(key.toXDR()),
    xdr.LedgerEntry.fromXDR(entry.toXDR()),
  );

describe("Env native ledger key and entry identity", () => {
  it("matches account identities independently of account balance and sequence", () => {
    const entry = wrap(xdr.LedgerEntryData.account(
      new xdr.AccountEntry({
        accountId: signer.xdrPublicKey(),
        balance: 9007199254740993n,
        seqNum: 9007199254740994n,
        numSubEntries: 0,
        inflationDest: null,
        flags: 0,
        homeDomain: "",
        thresholds: new Uint8Array([1, 1, 1, 1]),
        signers: [],
        ext: xdr.AccountEntryExt.v0(),
      }),
    ));
    const key = (identity: Keypair) =>
      xdr.LedgerKey.account(
        new xdr.LedgerKeyAccount({ accountId: identity.xdrPublicKey() }),
      );
    nativePair(key(signer), entry);
    assertThrows(() => nativePair(key(other), entry), ERROR.BridgeFailure);
  });

  it("matches TTL key hashes and rejects a different hash or ledger kind", () => {
    const hash = new Uint8Array(32).fill(71);
    const key = xdr.LedgerKey.ttl(new xdr.LedgerKeyTtl({ keyHash: hash }));
    const entry = wrap(xdr.LedgerEntryData.ttl(
      new xdr.TtlEntry({
        keyHash: hash,
        liveUntilLedgerSeq: 150,
      }),
    ));
    nativePair(key, entry);
    const wrong = xdr.LedgerKey.ttl(
      new xdr.LedgerKeyTtl({
        keyHash: new Uint8Array(32).fill(72),
      }),
    );
    assertThrows(() => nativePair(wrong, entry), ERROR.BridgeFailure);
    assertThrows(() =>
      nativePair(
        xdr.LedgerKey.account(
          new xdr.LedgerKeyAccount({ accountId: signer.xdrPublicKey() }),
        ),
        entry,
      ), ERROR.BridgeFailure);
  });

  it("checks every contract storage identity field while allowing a changed value", () => {
    const address = Address.contract(new Uint8Array(32).fill(73)).toScAddress();
    const data = {
      contract: address,
      key: xdr.ScVal.scvSymbol("value"),
      durability: xdr.ContractDataDurability.persistent,
    };
    const key = (fields = data) =>
      xdr.LedgerKey.contractData(
        new xdr.LedgerKeyContractData(fields),
      );
    const entry = wrap(xdr.LedgerEntryData.contractData(
      new xdr.ContractDataEntry({
        ...data,
        ext: xdr.ExtensionPoint.v0(),
        val: xdr.ScVal.scvU64(9007199254740993n),
      }),
    ));
    nativePair(key(), entry);
    for (
      const fields of [
        { ...data, key: xdr.ScVal.scvSymbol("different") },
        { ...data, durability: xdr.ContractDataDurability.temporary },
        {
          ...data,
          contract: Address.contract(new Uint8Array(32).fill(74)).toScAddress(),
        },
      ]
    ) {
      assertThrows(() => nativePair(key(fields), entry), ERROR.BridgeFailure);
    }
  });

  it("matches native configuration discriminators despite their generated field-name casing", () => {
    const key = xdr.LedgerKey.configSetting(
      new xdr.LedgerKeyConfigSetting({
        configSettingId: xdr.ConfigSettingId.configSettingContractMaxSizeBytes,
      }),
    );
    nativePair(
      key,
      wrap(xdr.LedgerEntryData.configSetting(
        xdr.ConfigSettingEntry.configSettingContractMaxSizeBytes(65536),
      )),
    );
    nativePair(
      key,
      wrap(xdr.LedgerEntryData.configSetting(
        xdr.ConfigSettingEntry.configSettingContractMaxSizeBytes(131072),
      )),
    );
    assertThrows(() =>
      nativePair(
        key,
        wrap(xdr.LedgerEntryData.configSetting(
          xdr.ConfigSettingEntry.configSettingContractDataKeySizeBytes(200),
        )),
      ), ERROR.BridgeFailure);
  });
});
