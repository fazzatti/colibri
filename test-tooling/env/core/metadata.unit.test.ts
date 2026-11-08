import { assertEquals, assertThrows } from "@std/assert";
import { Buffer } from "node:buffer";
import { recordColibriTests } from "colibri-internal/tests/recorder/suite.ts";
import {
  Account,
  Address,
  Keypair,
  Operation,
  TransactionBuilder,
  xdr,
} from "stellar-sdk";
import fixture from "colibri-tools/env-core/fixtures/metadata.json" with {
  type: "json",
};
import * as ERROR from "@/env/core/error.ts";
import {
  accounts,
  base64,
  hex,
  ledger,
  parseMetadata,
  transactionResult,
} from "@/env/core/metadata.ts";
const { describe, it } = recordColibriTests(import.meta.url);

const empty = xdr.LedgerCloseMeta.fromXDR(fixture.empty, "base64");
const funded = xdr.LedgerCloseMeta.fromXDR(fixture.funded, "base64");
function frame(bytes: Uint8Array, final = true): Uint8Array {
  const result = new Uint8Array(4 + bytes.length);
  new DataView(result.buffer).setUint32(
    0,
    bytes.length | (final ? 0x80000000 : 0),
  );
  result.set(bytes, 4);
  return result;
}
function combined(...chunks: Uint8Array[]): Uint8Array {
  return Buffer.concat(chunks);
}
function withTransactions(
  transactions: xdr.TransactionResultMeta[],
  upgrades: xdr.UpgradeEntryMeta[] = [],
): xdr.LedgerCloseMeta {
  if (funded.type !== "v1") throw new Error("fixture must be v1");
  return xdr.LedgerCloseMeta.v1(
    new xdr.LedgerCloseMetaV1({
      ...funded.value,
      txProcessing: transactions,
      upgradesProcessing: upgrades,
    }),
  );
}

describe("Canonical Core metadata observation", () => {
  it("decodes complete and fragmented records without accepting partial or malformed XDR", () => {
    const bytes = empty.toXDR();
    assertEquals(parseMetadata(frame(bytes)).map(ledger), [ledger(empty)]);
    assertEquals(
      parseMetadata(
        combined(
          frame(bytes.subarray(0, 13), false),
          frame(bytes.subarray(13)),
        ),
      ).map(ledger),
      [ledger(empty)],
    );
    const prefix = frame(bytes);
    for (
      const partial of [
        new Uint8Array([1]),
        frame(funded.toXDR()).subarray(0, 9),
      ]
    ) assertEquals(parseMetadata(combined(prefix, partial)).length, 1);
    assertEquals(parseMetadata(new Uint8Array()), []);
    assertThrows(
      () => parseMetadata(new Uint8Array([0x84, 0, 0, 1])),
      ERROR.INVALID_METADATA,
      "64 MiB",
    );
    assertThrows(
      () => parseMetadata(frame(new Uint8Array([0, 0, 0, 99]))),
      ERROR.INVALID_METADATA,
      "Malformed",
    );
  });

  it("preserves canonical header, exact stroop amounts and account state", () => {
    const result = ledger(funded);
    assertEquals(result.sequence, 3);
    assertEquals(result.protocolVersion, 20);
    assertEquals(result.closeTime, "1700001000");
    assertEquals(
      base64(xdr.LedgerHeader.fromXDR(result.headerXdr, "base64").toXDR()),
      result.headerXdr,
    );
    assertEquals(
      ledger(xdr.LedgerCloseMeta.fromXDR(result.metadataXdr, "base64")),
      result,
    );
    const observed = accounts([empty, funded]);
    assertEquals(observed.size, 2);
    assertEquals(
      [...observed.values()].filter((e) =>
        e.data.type === "account" && e.data.value.balance === 1000000000n
      ).length,
      1,
    );
    assertEquals(hex(new Uint8Array([0, 1, 255])), "0001ff");
  });

  it("observes all transaction-meta generations, restoration, removal and post-apply refunds", () => {
    const source = funded.value.txProcessing[0];
    const original = source.txApplyProcessing;
    if (original.type !== "v3") throw new Error("fixture must contain meta v3");
    const changes = original.value.operations.flatMap((operation) =>
      operation.changes
    );
    const metas: xdr.TransactionMeta[] = [
      xdr.TransactionMeta.operations([new xdr.OperationMeta({ changes })]),
      xdr.TransactionMeta.v1(
        new xdr.TransactionMetaV1({
          txChanges: [],
          operations: [new xdr.OperationMeta({ changes })],
        }),
      ),
      xdr.TransactionMeta.v2(
        new xdr.TransactionMetaV2({
          txChangesBefore: [],
          operations: [new xdr.OperationMeta({ changes })],
          txChangesAfter: [],
        }),
      ),
      original,
      xdr.TransactionMeta.v4(
        new xdr.TransactionMetaV4({
          ext: xdr.ExtensionPoint.v0(),
          txChangesBefore: [],
          operations: [
            new xdr.OperationMetaV2({
              ext: xdr.ExtensionPoint.v0(),
              changes,
              events: [],
            }),
          ],
          txChangesAfter: [],
          sorobanMeta: null,
          events: [],
          diagnosticEvents: [],
        }),
      ),
    ];
    for (const meta of metas) {
      const indexed = accounts([
        withTransactions([
          new xdr.TransactionResultMeta({ ...source, txApplyProcessing: meta }),
        ]),
      ]);
      assertEquals(indexed.size, 2);
    }
    const entries = [...accounts([funded]).values()];
    const account = entries.find((entry) =>
      entry.data.type === "account" && entry.data.value.balance === 1000000000n
    )!;
    if (account.data.type !== "account") throw new Error("account expected");
    const address = Address.fromScAddress(
      xdr.ScAddress.scAddressTypeAccount(account.data.value.accountId),
    ).toString();
    const remove = xdr.LedgerEntryChange.ledgerEntryRemoved(
      xdr.LedgerKey.account(
        new xdr.LedgerKeyAccount({ accountId: account.data.value.accountId }),
      ),
    );
    const restored = xdr.LedgerEntryChange.ledgerEntryRestored(account);
    const removed = withTransactions([
      new xdr.TransactionResultMeta({
        ...source,
        feeProcessing: [],
        txApplyProcessing: xdr.TransactionMeta.operations([
          new xdr.OperationMeta({ changes: [restored, remove] }),
        ]),
      }),
    ]);
    assertEquals(accounts([removed]).has(address), false);
    if (funded.type !== "v1") throw new Error("fixture must be v1");
    const refund = xdr.LedgerCloseMeta.v2(
      new xdr.LedgerCloseMetaV2({
        ...funded.value,
        txProcessing: [
          new xdr.TransactionResultMetaV1({
            ...source,
            ext: xdr.ExtensionPoint.v0(),
            postTxApplyFeeProcessing: [remove, restored],
          }),
        ],
      }),
    );
    assertEquals(
      accounts([refund]).get(address)?.data.toXDR(),
      account.data.toXDR(),
    );
    const upgrade = new xdr.UpgradeEntryMeta({
      upgrade: xdr.LedgerUpgrade.ledgerUpgradeBaseFee(200),
      changes: [remove],
    });
    assertEquals(
      accounts([funded, withTransactions([], [upgrade])]).has(address),
      false,
    );
  });

  it("returns no speculative results and rejects included envelopes absent from its receipt index", () => {
    assertEquals(transactionResult([funded], "0".repeat(64), new Map()), {
      status: "NOT_FOUND",
    });
    const hash = hex(
      funded.value.txProcessing[0].result.transactionHash.toXdrObject(),
    );
    assertThrows(
      () => transactionResult([funded], hash, new Map()),
      ERROR.INVALID_METADATA,
    );
    const source = funded.value.txProcessing[0];
    const failed = new xdr.TransactionResultMeta({
      ...source,
      result: new xdr.TransactionResultPair({
        ...source.result,
        result: new xdr.TransactionResult({
          ...source.result.result,
          result: xdr.TransactionResultResult.txFailed([]),
        }),
      }),
    });
    const key = Keypair.fromRawEd25519Seed(new Uint8Array(32).fill(71));
    const envelope = new TransactionBuilder(new Account(key.publicKey(), "0"), {
      fee: "100",
      networkPassphrase: "Canned metadata parser test",
    }).setTimeout(0).addOperation(Operation.bumpSequence({ bumpTo: "0" }))
      .build().toXDR();
    const result = transactionResult(
      [withTransactions([failed])],
      hash,
      new Map([[hash, envelope]]),
    );
    assertEquals(result.status, "FAILED");
  });
});
