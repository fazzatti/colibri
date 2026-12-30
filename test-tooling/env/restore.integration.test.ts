import { recordColibriTests } from "colibri-internal/tests/recorder/suite.ts";
import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import { startStellarTestLedger } from "@/env/server/index.ts";
import { StellarTestLedger } from "@/env/index.ts";
import {
  Keypair,
  Operation,
  rpc,
  SorobanDataBuilder,
  TransactionBuilder,
  xdr,
} from "stellar-sdk";

const { describe, it } = recordColibriTests(import.meta.url);
describe("Archived contract code", () => {
  for (const preset of ["mainnet", "testnet"] as const) {
    it(
      preset +
        " host restores archived contract code through a signed RPC transaction",
      async () => {
        const owner = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 11));
        const key = owner.publicKey();
        await using source = await startStellarTestLedger({
          preset,
          sequence: 40,
        });
        source.ledger.fund(key);
        const networkPassphrase = source.networkConfig.networkPassphrase;
        const node = new rpc.Server(source.networkConfig.rpcUrl, {
          allowHttp: true,
        });
        const wasm = await Deno.readFile(
          new URL(
            "../../_internal/tests/compiled-contracts/testkit-counter.wasm",
            import.meta.url,
          ),
        );
        const draft = new TransactionBuilder(await node.getAccount(key), {
          fee: "100",
          networkPassphrase,
        })
          .addOperation(Operation.uploadContractWasm({ wasm })).setTimeout(0)
          .build();
        const entryKey =
          source.ledger.simulate(draft.toXDR()).stateChanges![0].key;
        const tx = await node.prepareTransaction(draft);
        tx.sign(owner);
        const submitted = await node.sendTransaction(tx);
        const result = await node.getTransaction(submitted.hash);
        assert.equal(result.status, "SUCCESS");
        const stored = source.ledger.entry(entryKey)!;
        assert.ok(stored);
        using expired = await StellarTestLedger.create({
          preset,
          sequence: 45,
        });
        expired.fund(key);
        expired.putArchivedEntry(stored, 44);
        assert.equal(expired.entry(entryKey), undefined);
        assert.equal(expired.archivedEntry(entryKey), stored);
        const checkpoint = expired.snapshot();
        await using active = await startStellarTestLedger({
          snapshot: checkpoint,
        });
        const client = new rpc.Server(active.networkConfig.rpcUrl, {
          allowHttp: true,
        });
        const target = xdr.LedgerKey.fromXdr(entryKey, "base64");
        assert.equal((await client.getLedgerEntries(target)).entries.length, 0);
        const footprint = new SorobanDataBuilder().setReadWrite([target])
          .build();
        const restore = new TransactionBuilder(await client.getAccount(key), {
          fee: "100",
          networkPassphrase,
        })
          .setSorobanData(footprint).addOperation(
            Operation.restoreFootprint({}),
          ).setTimeout(0).build();
        const prepared = await client.prepareTransaction(restore);
        prepared.sign(owner);
        const ack = await client.sendTransaction(prepared);
        assert.equal(ack.status, "PENDING");
        const receipt = await client.getTransaction(ack.hash);
        assert.equal(receipt.status, "SUCCESS");
        const found = (await client.getLedgerEntries(target)).entries;
        assert.equal(found.length, 1);
        assert(found[0].liveUntilLedgerSeq! > receipt.ledger);
        assert.equal(active.ledger.archivedEntry(entryKey), undefined);
        const restored = xdr.LedgerEntry.fromXdr(
          active.ledger.entry(entryKey)!,
          "base64",
        );
        const original = xdr.LedgerEntry.fromXdr(stored, "base64");
        assert.deepEqual(restored.data, original.data);
        assert.equal(expired.snapshot(), checkpoint);
      },
    );
  }
});
