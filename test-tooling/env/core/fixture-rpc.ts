import { Buffer } from "node:buffer";
import { xdr } from "stellar-sdk";
import * as ERROR from "@/env/core/error.ts";
import { digest } from "@/env/core/validation.ts";

/** Seed a stopped, disposable copy of the pinned RPC database. @internal */
export async function seedFixtureRpc(
  databasePath: string,
  corePath: string,
  envelope: xdr.LedgerCloseMeta,
  expectedHash: string,
): Promise<string> {
  const { DatabaseSync } = await import("node:sqlite");
  const core = new DatabaseSync(corePath, { readOnly: true });
  let header: xdr.LedgerHeader;
  try {
    const row = core.prepare(
      "SELECT state FROM storestate WHERE statename = ?",
    ).get("lastclosedledgerheader");
    header = xdr.LedgerHeader.fromXDR(String(row?.state), "base64");
  } finally {
    core.close();
  }
  if (
    digest(header.toXDR()) !== expectedHash || envelope.type !== "v2" ||
    header.ledgerVersion !== 29 ||
    header.ledgerSeq !== envelope.value.ledgerHeader.header.ledgerSeq
  ) {
    throw new ERROR.INVALID_CHECKPOINT(
      "Unsupported or mismatched RPC fixture checkpoint.",
    );
  }
  const history = new xdr.LedgerHeaderHistoryEntry({
    hash: xdr.Hash.fromXDR(Buffer.from(expectedHash, "hex")),
    header,
    ext: envelope.value.ledgerHeader.ext,
  });
  // Same storage envelope as upstream's ledger writer. It is internal adapter
  // state; CoreFixtureEnv suppresses it from all canonical history surfaces.
  const meta = xdr.LedgerCloseMeta.v2(
    new xdr.LedgerCloseMetaV2({
      ...envelope.value,
      ledgerHeader: history,
      txProcessing: [],
      upgradesProcessing: [],
      scpInfo: [],
      evictedKeys: [],
      txSet: xdr.GeneralizedTransactionSet.v1TxSet(
        new xdr.TransactionSetV1({
          previousLedgerHash: header.previousLedgerHash,
          phases: [],
        }),
      ),
    }),
  );
  const db = new DatabaseSync(databasePath);
  try {
    // Exact schema produced by the pinned RPC migrations, also compared with
    // its actual Go writer. Unknown schema revisions fail before any deletion.
    const schema = db.prepare(
      "SELECT type,name,tbl_name,sql FROM sqlite_master WHERE sql IS NOT NULL ORDER BY type,name",
    ).all().map((row) => [row.type, row.name, row.tbl_name, row.sql]);
    if (
      digest(JSON.stringify(schema)) !==
        "4759f33f1e6043bafd3e16b25484e04d6e2ea3a6eaf6154855ee1dab87e39781"
    ) {
      throw new ERROR.INVALID_CHECKPOINT(
        "Unsupported RPC database schema for fixture seeding.",
      );
    }
    const marker = JSON.stringify({
      kind: "synthetic-fixture-checkpoint",
      sequence: header.ledgerSeq,
      hash: expectedHash,
      historyStartsAfter: header.ledgerSeq,
      networkLedgerClose: false,
      seedEnvelopePublic: false,
    });
    db.exec("BEGIN IMMEDIATE");
    for (
      const table of ["events", "transactions", "ledger_close_meta", "metadata"]
    ) db.exec(`DELETE FROM ${table}`);
    db.prepare("INSERT INTO ledger_close_meta(sequence,meta) VALUES (?,?)").run(
      header.ledgerSeq,
      meta.toXDR(),
    );
    db.prepare("INSERT INTO metadata(key,value) VALUES (?,?)").run(
      "ColibriFixtureCheckpoint",
      marker,
    );
    db.exec("COMMIT");
    db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    // Discard inherited free pages containing the previous revision's history.
    db.exec("VACUUM");
    db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  } finally {
    db.close();
  }
  return history.toXDR("base64");
}
