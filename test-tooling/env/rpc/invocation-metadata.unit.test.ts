import { assert, assertEquals, assertThrows } from "@std/assert";
import { recordColibriTests } from "colibri-internal/tests/recorder/suite.ts";
import { xdr } from "stellar-sdk";
import { unb64 } from "@/env/engine/codec.ts";
import { unpack } from "@/env/engine/wire.ts";
import { decodeTransactionApply } from "@/env/transactions/receipt.ts";
import { operationChanges } from "@/env/rpc/operation-metadata.ts";
import { nativeInvocationFixtures } from "@/env/rpc/invocation-native-fixtures.test.ts";
import { BridgeFailure } from "@/env/error.ts";

const { describe, it } = recordColibriTests(import.meta.url);
type Native = typeof nativeInvocationFixtures[number];
function context(native: Native) {
  return {
    engineId: "captured-host-29-0-1-abi5",
    protocol: 29,
    sequence: native.ledger,
  };
}
function fixture(native: Native) {
  const receipt = decodeTransactionApply(
    unpack(unb64(native.packetBase64)),
    context(native),
  );
  assert(receipt.phase === "applied");
  return receipt;
}

/** Preserve the sequence of changes for each key; Core's cross-key order varies. */
function byKey(changes: xdr.LedgerEntryChange[]) {
  const groups = new Map<string, string[]>();
  for (const change of changes) {
    let key: xdr.LedgerKey;
    if (change.type === "ledgerEntryRemoved") key = change.value;
    else {
      const data = change.value.data;
      switch (data.type) {
        case "contractCode":
          key = xdr.LedgerKey.contractCode(
            new xdr.LedgerKeyContractCode({ hash: data.value.hash }),
          );
          break;
        case "contractData":
          key = xdr.LedgerKey.contractData(
            new xdr.LedgerKeyContractData({
              contract: data.value.contract,
              key: data.value.key,
              durability: data.value.durability,
            }),
          );
          break;
        case "ttl":
          key = xdr.LedgerKey.ttl(
            new xdr.LedgerKeyTtl({ keyHash: data.value.keyHash }),
          );
          break;
        default:
          throw new Error("Unexpected native operation key: " + data.type);
      }
    }
    const encoded = key.toXdr("base64");
    const rows = groups.get(encoded) ?? [];
    rows.push(change.toXdr("base64"));
    groups.set(encoded, rows);
  }
  return [...groups.entries()].sort(([a], [b]) => a.localeCompare(b));
}

describe("RPC invocation operation history", () => {
  for (const native of nativeInvocationFixtures) {
    it(`preserves exact native records and per-key phases: ${native.label}`, () => {
      const meta = xdr.TransactionMeta.fromXdr(
        native.nativeResultMetaXdr,
        "base64",
      );
      assert(meta.type === "v4");
      const receipt = fixture(native);
      const actual = operationChanges(receipt);
      const expected = meta.v4.operations[0]?.changes ?? [];
      assertEquals(actual.length, expected.length);
      assertEquals(byKey(actual), byKey(expected));
      assertEquals(
        actual.map((c) => c.toXdr()),
        receipt.changes.map((c) => c.toXdr()),
      );
    });
  }

  it("forwards native nonexpiring records without reconstructing storage effects", () => {
    const receipt = fixture(nativeInvocationFixtures[0]);
    const change = receipt.txChangesBefore[1];
    assert(
      change.type === "ledgerEntryUpdated" &&
        change.value.data.type === "account",
    );
    const changes = [xdr.LedgerEntryChange.ledgerEntryCreated(change.value)];
    assertEquals(
      operationChanges({ ...receipt, changes, effects: [] }),
      changes,
    );
  });

  it("requires valid native operation-change XDR at the bridge boundary", () => {
    const native = nativeInvocationFixtures[0];
    for (const value of [undefined, null, {}, ["0"], [-1], [999999]]) {
      const packet = unpack(unb64(native.packetBase64));
      packet.meta.operationChanges = value;
      assertThrows(
        () => decodeTransactionApply(packet, context(native)),
        BridgeFailure,
      );
    }
    const packet = unpack(unb64(native.packetBase64));
    packet.meta.operationChanges = [packet.blobs.length];
    packet.blobs.push(new Uint8Array([255, 255, 255, 255]));
    assertThrows(
      () => decodeTransactionApply(packet, context(native)),
      BridgeFailure,
    );
  });

  it("rejects operation history leaked from a failed invocation", () => {
    const native = nativeInvocationFixtures.find((row) =>
      row.label === "invocation-extend-rollback"
    )!;
    const packet = unpack(unb64(native.packetBase64));
    const changed = fixture(nativeInvocationFixtures[0]).changes[0];
    packet.meta.operationChanges = [packet.blobs.length];
    packet.blobs.push(changed.toXDR());
    assertThrows(
      () => decodeTransactionApply(packet, context(native)),
      BridgeFailure,
    );
  });
});
