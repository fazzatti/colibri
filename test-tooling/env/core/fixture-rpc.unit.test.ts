import {assertEquals,assertRejects} from "@std/assert";
import { DatabaseSync } from "node:sqlite";
import {mkdtemp,rm} from "node:fs/promises";
import {join} from "node:path";
import {tmpdir} from "node:os";
import {xdr} from "stellar-sdk";
import fixture from "colibri-tools/env-core/fixtures/producer-input.json" with {type:"json"};
import {seedFixtureRpc} from "@/env/core/fixture-rpc.ts";
import {digest} from "@/env/core/validation.ts";
import {recordColibriTests} from "colibri-internal/tests/recorder/suite.ts";
const {describe,it}=recordColibriTests(import.meta.url);
describe("Native fixture stopped RPC storage",()=>{
  it("preserves the pinned schema while removing old history and writing the exact checkpoint",async()=>{
    const root=await mkdtemp(join(tmpdir(),"fixture-rpc-")), corePath=join(root,"core.db"),dbPath=join(root,"rpc.sqlite");
    try{
      const meta=xdr.LedgerCloseMeta.fromXDR(fixture.envelope,"base64");
      const header=new xdr.LedgerHeader({...meta.value.ledgerHeader.header,baseFee:101});
      const core=new DatabaseSync(corePath);core.exec("CREATE TABLE storestate(statename TEXT PRIMARY KEY,state TEXT)");core.prepare("INSERT INTO storestate VALUES (?,?)").run("lastclosedledgerheader",header.toXDR("base64"));core.close();
      const db=new DatabaseSync(dbPath);
      for(const row of fixture.rpcSchema.filter(row=>row[0]==="table"))db.exec(row[3]!);
      for(const row of fixture.rpcSchema.filter(row=>row[0]!=="table"))db.exec(row[3]!);
      db.prepare("INSERT INTO metadata VALUES (?,?)").run("old","old-history");
      db.prepare("INSERT INTO ledger_close_meta VALUES (?,?)").run(header.ledgerSeq,meta.toXDR());db.close();
      await assertRejects(()=>seedFixtureRpc(dbPath,corePath,meta,"a".repeat(64)),Error,"mismatched");
      const history=await seedFixtureRpc(dbPath,corePath,meta,digest(header.toXDR()));
      assertEquals(xdr.LedgerHeaderHistoryEntry.fromXDR(history,"base64").header.toXDR("base64"),header.toXDR("base64"));
      const check=new DatabaseSync(dbPath);
      const encoded=check.prepare("SELECT meta FROM ledger_close_meta").get()!.meta as Uint8Array;
      const seeded=xdr.LedgerCloseMeta.fromXDR(encoded);
      assertEquals(seeded.value.ledgerHeader.toXDR("base64"),history);assertEquals(seeded.value.txProcessing.length,0);
      assertEquals(check.prepare("SELECT count(*) AS n FROM metadata").get()!.n,1);
      check.exec("CREATE TABLE future_schema(value TEXT)");check.close();
      await assertRejects(()=>seedFixtureRpc(dbPath,corePath,meta,digest(header.toXDR())),Error,"schema");
    }finally{await rm(root,{recursive:true,force:true});}
  });
});
