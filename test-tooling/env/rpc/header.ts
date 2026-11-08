import { type rpc, xdr } from "stellar-sdk";
import { b64, hex, sha } from "@/env/engine/codec.ts";

/**
 * Representational SDK compatibility header. Only sequence/time/protocol/capacity
 * carry model values. Every consensus/state/fee field is a zero placeholder;
 * close-meta is deliberately empty, and id is not a canonical ledger hash.
 */
export function modelHeader(
  sequence: number,
  timestamp: string,
  protocol: number,
  capacity: number,
  network: string,
): rpc.Api.RawGetLatestLedgerResponse & { fidelity: "synthetic-model-header" } {
  const zero = new Uint8Array(32);
  const identity = sha(
    new TextEncoder().encode(
      JSON.stringify([
        "colibri-model-ledger-v1",
        network,
        sequence,
        timestamp,
        protocol,
      ]),
    ),
  );
  const header = new xdr.LedgerHeader({
    ledgerVersion: protocol,
    previousLedgerHash: zero,
    scpValue: new xdr.StellarValue({
      txSetHash: zero,
      closeTime: BigInt(timestamp),
      upgrades: [],
      ext: xdr.StellarValueExt.stellarValueBasic(),
    }),
    txSetResultHash: zero,
    bucketListHash: zero,
    ledgerSeq: sequence,
    totalCoins: 0n,
    feePool: 0n,
    inflationSeq: 0,
    idPool: 0n,
    baseFee: 0,
    baseReserve: 0,
    maxTxSetSize: capacity,
    skipList: [zero, zero, zero, zero],
    ext: xdr.LedgerHeaderExt.v0(),
  });
  const metadata = xdr.LedgerCloseMeta.v0(
    new xdr.LedgerCloseMetaV0({
      ledgerHeader: new xdr.LedgerHeaderHistoryEntry({
        hash: identity,
        header,
        ext: xdr.LedgerHeaderHistoryEntryExt.v0(),
      }),
      txSet: new xdr.TransactionSet({ previousLedgerHash: zero, txs: [] }),
      txProcessing: [],
      upgradesProcessing: [],
      scpInfo: [],
    }),
  );
  return {
    id: hex(identity),
    sequence,
    protocolVersion: String(protocol),
    closeTime: timestamp,
    headerXdr: b64(header.toXDR()),
    metadataXdr: b64(metadata.toXDR()),
    fidelity: "synthetic-model-header",
  };
}
