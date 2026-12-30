import { Buffer } from "node:buffer";
import { assert, assertEquals, assertExists, assertThrows } from "@std/assert";
import { recordColibriTests } from "colibri-internal/tests/recorder/suite.ts";
import { disableSanitizeConfig } from "colibri-internal/tests/disable-sanitize-config.ts";
import { clientLedger } from "colibri-internal/tests/testkit/ledger.ts";
import { initializeWithFriendbot, Ledger } from "@colibri/core";
import {
  Asset,
  hash,
  Keypair,
  Operation,
  rpc,
  scValToNative,
  TransactionBuilder,
  xdr,
} from "stellar-sdk";

const { describe, it, beforeAll, afterAll } = recordColibriTests(
  import.meta.url,
);

// Keep the same SDK calls and expectations when the runner substitutes the Wasm server.
describe("Stellar RPC over HTTP", disableSanitizeConfig, () => {
  const fixture = clientLedger({
    containerName: "colibri-rpc-conformance-" + crypto.randomUUID(),
    containerImageVersion: "testing",
    logLevel: "silent",
  });
  const payer = Keypair.random();
  const payee = Keypair.random();
  const key = xdr.LedgerKey.account(
    new xdr.LedgerKeyAccount({
      accountId: payee.xdrAccountId(),
    }),
  );
  let client: rpc.Server;
  let networkPassphrase: string;

  beforeAll(async () => {
    await fixture.start();
    const details = await fixture.getNetworkDetails();
    networkPassphrase = details.networkPassphrase;
    client = new rpc.Server(details.rpcUrl, { allowHttp: true });
    for (const account of [payer, payee]) {
      await initializeWithFriendbot(
        details.friendbotUrl,
        account.publicKey() as `G${string}`,
        {
          rpcUrl: details.rpcUrl,
          allowHttp: true,
        },
      );
    }
  });
  afterAll(async () => {
    await fixture.destroy();
  });

  async function balance(): Promise<bigint> {
    const { entries } = await client.getLedgerEntries(key);
    assertEquals(entries.length, 1);
    assertEquals(entries[0].key.toXDR("base64"), key.toXDR("base64"));
    const value = entries[0].val;
    assert(value.type === "account");
    return BigInt(value.account.balance);
  }

  async function draft(operation: xdr.Operation) {
    const account = await client.getAccount(payer.publicKey());
    return new TransactionBuilder(account, { fee: "100", networkPassphrase })
      .addOperation(operation).setTimeout(60).build();
  }

  it("agrees on the signing domain, protocol, retention window and ledger XDR", async () => {
    const network = await client.getNetwork();
    const version = await client.getVersionInfo();
    const health = await client.getHealth();
    const tip = await client.getLatestLedger();
    assertEquals(network.passphrase, networkPassphrase);
    assertEquals(
      Number(network.protocolVersion),
      Number(version.protocolVersion),
    );
    assertEquals(Number(tip.protocolVersion), Number(network.protocolVersion));
    assertEquals(health.status, "healthy");
    assert(health.ledgerRetentionWindow > 0);
    assert(health.oldestLedger <= health.latestLedger);
    assert(health.latestLedger <= tip.sequence);
    const page = await client.getLedgers({
      startLedger: tip.sequence,
      pagination: { limit: 1 },
    });
    assertEquals(page.ledgers.length, 1);
    const [entry] = page.ledgers;
    assertEquals(entry.sequence, tip.sequence);
    assertEquals(entry.hash, tip.id);
    assertEquals(
      entry.headerXdr.header.toXDR("base64"),
      tip.headerXdr.toXDR("base64"),
    );
    assertEquals(
      entry.metadataXdr.toXDR("base64"),
      tip.metadataXdr.toXDR("base64"),
    );
    assertEquals(entry.headerXdr.header.ledgerSeq, tip.sequence);
    assertEquals(String(entry.ledgerCloseTime), String(tip.closeTime));
  });

  it("tracks the same signed envelope in balances, history, transfers and fee statistics", async () => {
    const initial = await balance();
    const tx = await draft(Operation.payment({
      destination: payee.publicKey(),
      asset: Asset.native(),
      amount: "1.2345678",
    }));
    tx.sign(payer);
    const expected = Buffer.from(tx.hash()).toString("hex");
    assertEquals(
      (await client.getTransaction(expected)).status,
      rpc.Api.GetTransactionStatus.NOT_FOUND,
    );
    const admission = await client.sendTransaction(tx);
    assertEquals(admission.status, "PENDING");
    assertEquals(admission.hash, expected);
    const receipt = await client.pollTransaction(expected);
    assert(receipt.status === rpc.Api.GetTransactionStatus.SUCCESS);
    assertEquals(receipt.envelopeXdr.toXDR("base64"), tx.toXDR());
    assertEquals(receipt.txHash, expected);
    assertEquals(await balance(), initial + 12_345_678n);
    const page = await client.getTransactions({ startLedger: receipt.ledger });
    const item = page.transactions.find((row) => row.txHash === expected);
    assertExists(item);
    assertEquals(item.ledger, receipt.ledger);
    assertEquals(
      item.resultXdr.toXDR("base64"),
      receipt.resultXdr.toXDR("base64"),
    );
    assertEquals(
      item.resultMetaXdr.toXDR("base64"),
      receipt.resultMetaXdr.toXDR("base64"),
    );
    const events = await client.getEvents({
      startLedger: receipt.ledger,
      filters: [],
    });
    const transfer = events.events.find((event) =>
      event.txHash === expected && scValToNative(event.topic[0]) === "transfer"
    );
    assertExists(transfer);
    assertEquals(transfer.ledger, receipt.ledger);
    assertEquals(scValToNative(transfer.topic[1]), payer.publicKey());
    assertEquals(scValToNative(transfer.topic[2]), payee.publicKey());
    const stats = await client.getFeeStats();
    assert(stats.latestLedger >= receipt.ledger);
    assert(BigInt(stats.inclusionFee.transactionCount) >= 1n);
    assert(
      BigInt(stats.inclusionFee.min) <= BigInt(receipt.resultXdr.feeCharged),
    );
    assert(
      BigInt(stats.inclusionFee.max) >= BigInt(receipt.resultXdr.feeCharged),
    );
  });

  it("preflights Soroban without writing, then submits and reads back the installed bytes", async () => {
    const wasm = await Deno.readFile(
      new URL(
        "../../_internal/tests/compiled-contracts/testkit-counter.wasm",
        import.meta.url,
      ),
    );
    const code = xdr.LedgerKey.contractCode(
      new xdr.LedgerKeyContractCode({ hash: hash(wasm) }),
    );
    const tx = await draft(Operation.uploadContractWasm({ wasm }));
    const preview = await client.simulateTransaction(tx);
    assert(rpc.Api.isSimulationSuccess(preview));
    assert(BigInt(preview.minResourceFee) > 0n);
    assertEquals((await client.getLedgerEntries(code)).entries.length, 0);
    const prepared = await client.prepareTransaction(tx);
    prepared.sign(payer);
    const admission = await client.sendTransaction(prepared);
    assertEquals(admission.status, "PENDING");
    const receipt = await client.pollTransaction(admission.hash);
    assert(receipt.status === rpc.Api.GetTransactionStatus.SUCCESS);
    assertExists(receipt.returnValue);
    assertEquals(
      new Uint8Array(scValToNative(receipt.returnValue)),
      new Uint8Array(hash(wasm)),
    );
    const { entries } = await client.getLedgerEntries(code);
    assertEquals(entries.length, 1);
    const [stored] = entries;
    assert(stored.val.type === "contractCode");
    assertEquals(new Uint8Array(stored.val.contractCode.code), wasm);
    assertExists(stored.liveUntilLedgerSeq);
    assert(stored.liveUntilLedgerSeq >= receipt.ledger);
  });

  it("rejects a signed underbid at admission without changing account state", async () => {
    const before = await client.getAccount(payer.publicKey());
    const initial = await balance();
    const invalid = new TransactionBuilder(before, {
      fee: "1",
      networkPassphrase,
    })
      .addOperation(Operation.payment({
        destination: payee.publicKey(),
        asset: Asset.native(),
        amount: "1",
      })).setTimeout(60).build();
    invalid.sign(payer);
    const ack = await client.sendTransaction(invalid);
    assertEquals(ack.status, "ERROR");
    assertExists(ack.errorResult);
    assertEquals(ack.errorResult.result.type, "txInsufficientFee");
    assertEquals(ack.hash, xdr.encodeBytes(invalid.hash(), "hex"));
    assertEquals(
      (await client.getTransaction(ack.hash)).status,
      rpc.Api.GetTransactionStatus.NOT_FOUND,
    );
    assertEquals(await balance(), initial);
    const account = await client.getAccount(payer.publicKey());
    assertEquals(
      BigInt(account.sequenceNumber()) + 1n,
      BigInt(invalid.sequence),
    );
  });

  it("associates a failed fee bump with the correct envelope in RPC history and the Colibri parser", async () => {
    const initial = await balance();
    const missing = Keypair.random().publicKey();
    const payment = await draft(Operation.payment({
      destination: missing,
      asset: Asset.native(),
      amount: "1",
    }));
    payment.sign(payer);
    const bump = TransactionBuilder.buildFeeBumpTransaction(
      payee,
      "200",
      payment,
      networkPassphrase,
    );
    bump.sign(payee);
    const ack = await client.sendTransaction(bump);
    assertEquals(ack.status, "PENDING");
    assertEquals(ack.hash, xdr.encodeBytes(bump.hash(), "hex"));
    const result = await client.pollTransaction(ack.hash);
    assert(result.status === rpc.Api.GetTransactionStatus.FAILED);
    assert(result.feeBump);
    assertEquals(result.resultXdr.result.type, "txFeeBumpInnerFailed");
    assertEquals(result.envelopeXdr.toXDR("base64"), bump.toXDR());
    // An included failure charges the outer fee payer but transfers no XLM.
    const charged = BigInt(result.resultXdr.feeCharged);
    assert(charged > 0n);
    assertEquals(await balance(), initial - charged);
    const page = await client.getLedgers({
      startLedger: result.ledger,
      pagination: { limit: 1 },
    });
    const [entry] = page.ledgers;
    const parsed = Ledger.fromEntry(entry, networkPassphrase);
    const found = parsed.transactions.find((tx) => tx.hash === ack.hash);
    assertExists(found);
    assertEquals(found.index + 1, result.applicationOrder);
    assertEquals(found.successful, false);
    assertEquals(found.sourceAccount, payment.source);
    assertEquals(found.toEnvelope().toXDR("base64"), bump.toXDR());
    assertEquals(
      found.operations.map((op) => op.toOperation()),
      payment.operations,
    );
    const offline = Ledger.fromEntry(entry).transactions[found.index];
    assertEquals(offline.hasEnvelope, false);
    assertEquals(offline.hash, ack.hash);
    assertEquals(offline.successful, false);
    assertThrows(() => offline.toEnvelope());
    assertThrows(() =>
      Ledger.fromEntry(entry, "wrong local domain").transactions
    );
  });
});
