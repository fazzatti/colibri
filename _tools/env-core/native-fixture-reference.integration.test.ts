/** Real-Core observer lifecycle checks using an explicit, isolated fixture configuration. */
import assert from "node:assert/strict";
import { readdir } from "node:fs/promises";
import { stub } from "@std/testing/mock";
import {
  Account,
  Keypair,
  Operation,
  TransactionBuilder,
  xdr,
} from "stellar-sdk";
import { recordColibriTests } from "colibri-internal/tests/recorder/suite.ts";
import { NativeFixtureReference } from "colibri-tools/env-core/native-fixture-reference.ts";
import { CoreProcess } from "colibri-native-core-internal/runtime.ts";
import { ledger } from "colibri-native-core-internal/metadata.ts";
import type {
  CoreEnvOptions,
  CoreStateSnapshot,
} from "colibri-native-core-internal/types.ts";

const configPath = Deno.args[0];
assert(
  configPath,
  "supply an explicit synthetic native observer configuration",
);
const config = JSON.parse(await Deno.readTextFile(configPath)) as {
  synthetic: boolean;
  statePath: string;
  sourceSeed: number;
  options: CoreEnvOptions;
  outputPath: string;
};
assert.equal(config.synthetic, true);
const previous = JSON.parse(
  await Deno.readTextFile(config.statePath),
) as CoreStateSnapshot;
const original = JSON.stringify(previous);
const { describe, it, afterAll } = recordColibriTests(import.meta.url);
let cleanup = false;
let delayedClose = false;
let nativeClose: Record<string, unknown> | undefined;

describe("Actual native observer cleanup and metadata polling", () => {
  afterAll(async () => {
    await Deno.writeTextFile(
      config.outputPath,
      JSON.stringify(
        {
          status: cleanup && delayedClose ? "PASS" : "INCOMPLETE",
          cleanup,
          delayedClose,
          nativeClose,
          parentUnchanged: JSON.stringify(previous) === original,
        },
        null,
        2,
      ) + "\n",
    );
  });

  it("removes its staged executable when the supplied ledger protocol is unsupported", async () => {
    const directories = await readdir(config.options.parentDirectory!);
    const record = xdr.LedgerCloseMeta.fromXDR(
      previous.recordsXdr.at(-1)!,
      "base64",
    );
    const object = record.toXdrObject();
    assert(object.v === 2, "the selected fixture uses V2 close metadata");
    object.v2.ledgerHeader.header.ledgerVersion = 27;
    const unsupported = xdr.LedgerCloseMeta.fromXdrObject(object);
    const rejected = {
      ...previous,
      recordsXdr: [
        ...previous.recordsXdr.slice(0, -1),
        unsupported.toXDR("base64"),
      ],
    };
    await assert.rejects(
      () => NativeFixtureReference.create(rejected, config.options),
      /the explicitly supplied fixture adapter must support the selected P28\/P29 ledger/,
    );
    assert.deepEqual(
      await readdir(config.options.parentDirectory!),
      directories,
    );
    assert.equal(JSON.stringify(previous), original);
    cleanup = true;
  });

  it("waits for delayed real close metadata without advancing or returning the wrong ledger", async () => {
    const reference = await NativeFixtureReference.create(
      previous,
      config.options,
    );
    const gate = Promise.withResolvers<void>();
    let heldClose = false;
    let waits = 0;
    let close:
      | Promise<{ ok: true } | { ok: false; error: unknown }>
      | undefined;
    try {
      const source = Keypair.fromRawEd25519Seed(
        new Uint8Array(32).fill(config.sourceSeed),
      );
      const destination = Keypair.fromRawEd25519Seed(
        new Uint8Array(32).fill(249),
      );
      const key = (identity: Keypair) =>
        xdr.LedgerKey.account(
          new xdr.LedgerKeyAccount({ accountId: identity.xdrAccountId() }),
        );
      const keys = [key(source), key(destination)];
      const before = await reference.entries(keys);
      const sourceBefore = before[0];
      assert(sourceBefore?.data.type === "account");
      assert.equal(before[1], null);
      const initial = xdr.LedgerCloseMeta.fromXDR(
        previous.recordsXdr.at(-1)!,
        "base64",
      );
      const head = ledger(initial);
      const fee = initial.value.ledgerHeader.header.baseFee;
      const startingBalanceStroops = 2n *
        BigInt(initial.value.ledgerHeader.header.baseReserve);
      assert(startingBalanceStroops > 0n);
      assert.equal(sourceBefore.data.value.numSubEntries, 0);
      assert(
        sourceBefore.data.value.balance >=
          2n * startingBalanceStroops + BigInt(fee),
        "the source must fund the destination and retain its own native reserve",
      );
      const startingBalance = `${startingBalanceStroops / 10_000_000n}.${
        (startingBalanceStroops % 10_000_000n).toString().padStart(7, "0")
      }`;
      const transaction = new TransactionBuilder(
        new Account(source.publicKey(), String(sourceBefore.data.value.seqNum)),
        {
          fee: String(fee),
          networkPassphrase: previous.checkpoint.networkPassphrase,
        },
      ).addOperation(Operation.createAccount({
        destination: destination.publicKey(),
        startingBalance,
      })).setTimeout(0).build();
      transaction.sign(source);

      const fetch = globalThis.fetch;
      const exited = CoreProcess.prototype.exited;
      using _fetch = stub(globalThis, "fetch", (input, init) => {
        const url = new URL(
          input instanceof Request ? input.url : String(input),
        );
        if (url.hostname === "127.0.0.1" && url.pathname === "/manualclose") {
          assert.equal(close, undefined);
          heldClose = true;
          // Hold only this local close until the observer reaches its actual
          // missing-metadata liveness check. The real request is then forwarded.
          close = gate.promise.then(async () => {
            const response = await fetch(input, init);
            assert.equal(response.ok, true);
            assert.equal(
              await response.text(),
              `Manually closed ledger with sequence number ${
                head.sequence + 1
              } and closeTime ${BigInt(head.closeTime) + 1n}`,
            );
            return { ok: true as const };
          }).catch((error: unknown) => ({ ok: false as const, error }));
          return Promise.resolve(
            new Response("{}", {
              headers: { "content-type": "application/json" },
            }),
          );
        }
        return fetch(input, init);
      });
      using _exited = stub(
        CoreProcess.prototype,
        "exited",
        function (this: CoreProcess) {
          const result = exited.call(this);
          if (heldClose) {
            waits++;
            heldClose = false;
            gate.resolve();
          }
          return result;
        },
      );
      const record = await reference.apply(
        transaction.toEnvelope().toXDR("base64"),
      );
      assert(
        waits > 0,
        "the actual missing-metadata polling path must execute",
      );
      assert(close);
      assert.deepEqual(await close, { ok: true });
      assert.equal(
        record.value.ledgerHeader.header.ledgerSeq,
        head.sequence + 1,
      );
      assert.equal(
        record.value.ledgerHeader.header.scpValue.closeTime,
        BigInt(head.closeTime) + 1n,
      );
      assert.equal(record.value.txProcessing.length, 1);
      const result = record.value.txProcessing[0].result.result;
      nativeClose = {
        resultXdr: result.toXDR("base64"),
        type: result.result.type,
        startingBalanceStroops: String(startingBalanceStroops),
        feeCharged: String(result.feeCharged),
        ledger: record.value.ledgerHeader.header.ledgerSeq,
        closeTime: String(record.value.ledgerHeader.header.scpValue.closeTime),
        metadataPollChecks: waits,
      };
      assert.equal(result.result.type, "txSuccess");
      assert.equal(result.feeCharged, BigInt(fee));
      const after = await reference.entries(keys);
      const sourceAfter = after[0], destinationAfter = after[1];
      assert(sourceAfter?.data.type === "account");
      assert(destinationAfter?.data.type === "account");
      assert.equal(
        sourceAfter.data.value.balance,
        sourceBefore.data.value.balance - startingBalanceStroops - BigInt(fee),
      );
      assert.equal(
        sourceAfter.data.value.seqNum,
        sourceBefore.data.value.seqNum + 1n,
      );
      assert.equal(destinationAfter.data.value.balance, startingBalanceStroops);
      assert.equal(
        destinationAfter.data.value.seqNum,
        BigInt(head.sequence + 1) << 32n,
      );
      assert.equal(JSON.stringify(previous), original);
      delayedClose = true;
    } finally {
      gate.resolve();
      if (close) await close;
      await reference.dispose();
    }
    assert.deepEqual(await readdir(config.options.parentDirectory!), []);
  });
});
