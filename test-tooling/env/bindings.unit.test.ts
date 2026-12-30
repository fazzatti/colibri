import {
  assert,
  assertEquals,
  assertInstanceOf,
  assertRejects,
  assertStrictEquals,
  assertThrows,
} from "@std/assert";
import { recordColibriTests } from "colibri-internal/tests/recorder/suite.ts";
import {
  Account,
  Asset,
  Keypair,
  Operation,
  rpc,
  TransactionBuilder,
  xdr,
} from "stellar-sdk";
import {
  Quickstart,
  startStellarTestLedger,
  StellarTestLedger,
} from "@/mod.ts";
import {
  ERROR_TTO_ENV as Errors,
  type LedgerRpcResponses,
  StellarTestLedger as Portable,
} from "@/env/index.ts";
import { disposalKey } from "@/env/disposal.ts";
import { Quickstart as DockerQuickstart } from "@/quickstart/exports.ts";

const { describe, it } = recordColibriTests(import.meta.url);

const timestamp = 1_700_000_000;
function prepare(ledger: StellarTestLedger) {
  const signer = Keypair.random();
  const destination = Keypair.random().publicKey();
  ledger.fund(signer.publicKey());
  ledger.fund(destination);
  const account = new Account(
    signer.publicKey(),
    (BigInt(ledger.config.sequence) << 32n).toString(),
  );
  const payment = (fee: string) => {
    const tx = new TransactionBuilder(account, {
      fee,
      networkPassphrase: ledger.config.passphrase,
    }).addOperation(
      Operation.payment({ asset: Asset.native(), destination, amount: "1" }),
    )
      .setTimeout(0).build();
    tx.sign(signer);
    return tx;
  };
  return { signer, destination, payment };
}

describe("StellarTestLedger TypeScript API", () => {
  it("uses the runtime disposal symbol or the browser bundler fallback without changing global symbols", () => {
    assertStrictEquals(disposalKey(Symbol.dispose), Symbol.dispose);
    assertStrictEquals(disposalKey(undefined), Symbol.for("Symbol.dispose"));
  });

  it("keeps Docker opt-in and shares the same portable constructor across entry points", async () => {
    assertStrictEquals(Quickstart, DockerQuickstart);
    assertStrictEquals(StellarTestLedger, Portable);
    assertInstanceOf(
      new Quickstart({ containerImageVersion: "custom-tag" }),
      DockerQuickstart,
    );
    using ledger = await StellarTestLedger.create({ timestamp });
    assert(ledger instanceof Portable);
    assertEquals(ledger.rpc("getNetwork").passphrase, ledger.config.passphrase);
    assertEquals(ledger.rpc("getNetwork").protocolVersion, 30);
    assertEquals(ledger.rpc("getVersionInfo").protocolVersion, 30);
    assertEquals(
      ledger.rpc("getHealth").ledgerRetentionWindow,
      ledger.config.history,
    );
    assertEquals(ledger.rpc("getLatestLedger").sequence, 1);
    assertEquals(ledger.advanceTime(3600n), BigInt(timestamp + 3600));
    assertEquals(ledger.rpc("getLatestLedger").closeTime, String(timestamp));
    ledger.closeLedger();
    assertEquals(ledger.rpc("getLatestLedger").sequence, 2);
    assertEquals(
      ledger.rpc("getLatestLedger").closeTime,
      String(timestamp + 3600 + ledger.config.closeSeconds),
    );
  });

  it("accepts SDK transactions and exposes the Rust inclusion floor without changing Soroban rates", async () => {
    using ledger = await StellarTestLedger.create({
      timestamp,
      mode: "manual",
      sequence: 36,
    });
    const { destination, payment } = prepare(ledger);
    const initial = ledger.balance(destination)!;
    const rates = ledger.fees;
    ledger.setBaseFee(375);
    assertEquals(ledger.fees, { ...rates, base: 375 });
    assertEquals(ledger.config.baseFee, 375);
    assertEquals(
      xdr.LedgerHeader.fromXDR(ledger.header, "base64").baseFee,
      375,
    );
    for (const invalid of [-1, 0.5, 2 ** 32, NaN]) {
      assertThrows(
        () => ledger.setBaseFee(invalid),
        Errors.INVALID_CONFIGURATION,
      );
    }
    using sibling = ledger.fork();
    const tx = payment("375");
    const ack = ledger.submit(tx);
    assertEquals(ack.status, "PENDING");
    assertEquals(ledger.pending, [tx.toXDR()]);
    assertEquals(
      ledger.rpc("getTransaction", { hash: ack.hash }).status,
      "NOT_FOUND",
    );
    const executed = sibling.execute(tx);
    assertEquals(executed.status, "SUCCESS");
    assertEquals(ledger.balance(destination), initial);
    assertEquals(ledger.closeLedger(), [executed]);
    assertEquals(ledger.receipt(ack.hash)?.envelopeXdr, tx.toXDR());
    assertEquals(ledger.balance(destination), initial + 10_000_000n);
    assertEquals(ledger.rpc("getFeeStats").inclusionFee.min, "375");
    assertEquals(ledger.submit(tx).status, "DUPLICATE");
  });

  it("preflights a native SDK transaction without changing ledger entries", async () => {
    using ledger = await StellarTestLedger.create({ timestamp });
    const { signer } = prepare(ledger);
    const account = new Account(signer.publicKey(), (1n << 32n).toString());
    const draft = new TransactionBuilder(account, {
      fee: "100",
      networkPassphrase: ledger.config.passphrase,
    })
      .addOperation(
        Operation.createStellarAssetContract({ asset: Asset.native() }),
      ).setTimeout(0).build();
    const checkpoint = ledger.snapshot();
    const simulation = ledger.simulate(draft);
    assert(simulation.transactionData);
    assert(BigInt(simulation.minResourceFee!) > 0n);
    assertEquals(simulation, ledger.simulate(draft.toXDR()));
    assertEquals(ledger.snapshot(), checkpoint);
  });

  it("serves the exact supplied fork and keeps it alive when the listener closes or cannot bind", async () => {
    using original = await StellarTestLedger.create({
      timestamp,
      preset: "mainnet",
    });
    using branch = original.fork();
    const owner = Keypair.random().publicKey();
    const local = await startStellarTestLedger({ ledger: branch });
    try {
      assertStrictEquals(local.ledger, branch);
      const node = new rpc.Server(local.networkConfig.rpcUrl, {
        allowHttp: true,
      });
      branch.fund(owner);
      assertEquals((await node.getAccount(owner)).accountId(), owner);
      assertEquals(original.balance(owner), undefined);
      const port = Number(new URL(local.networkConfig.rpcUrl).port);
      await assertRejects(
        () => startStellarTestLedger({ ledger: original, port }),
        Errors.SERVER_ERROR,
      );
      assertEquals(original.rpc("getLatestLedger").sequence, 1);
      await assertRejects(
        () =>
          startStellarTestLedger(
            Object.assign({ ledger: branch }, { sequence: 99 }),
          ),
        Errors.INVALID_CONFIGURATION,
      );
      await assertRejects(
        () =>
          startStellarTestLedger(
            {
              ledger: branch,
              snapshot: original.snapshot(),
            } as unknown as Parameters<typeof startStellarTestLedger>[0],
          ),
        Errors.INVALID_CONFIGURATION,
      );
      const receiver = Keypair.random().publicKey();
      const funding = await fetch(
        local.networkConfig.friendbotUrl + "?addr=" + receiver,
      );
      await funding.text();
      assertEquals(funding.status, 200);
      assertEquals(branch.balance(receiver), BigInt(branch.config.funding));
    } finally {
      await local.close();
    }
    assertEquals(branch.balance(owner), BigInt(branch.config.funding));
    await using again = await startStellarTestLedger({ ledger: branch });
    assertEquals(again.ledger.balance(owner), branch.balance(owner));
    const closed = original.fork();
    closed.free();
    await assertRejects(
      () => startStellarTestLedger({ ledger: closed }),
      Errors.ENV_CLOSED,
    );
  });

  it("agrees on direct and HTTP responses, supports cursors and expires the retained history", async () => {
    await using service = await startStellarTestLedger({
      timestamp,
      history: 4,
      sequence: 12,
    });
    const { ledger, networkConfig } = service;
    const { signer, payment } = prepare(ledger);
    const first = ledger.execute(payment("100"));
    const second = ledger.execute(payment("100"));
    const startLedger = first.ledger;
    const key = xdr.LedgerKey.account(
      new xdr.LedgerKeyAccount({ accountId: signer.xdrAccountId() }),
    );
    const keys = [key.toXDR("base64")];
    const entries = ledger.rpc("getLedgerEntries", { keys });
    assertEquals(entries.entries[0].key, keys[0]);
    assertEquals(entries.entries[0].lastModifiedLedgerSeq, second.ledger);
    const methods: [keyof LedgerRpcResponses, object][] = [
      ["getHealth", {}],
      ["getVersionInfo", {}],
      ["getLatestLedger", {}],
      ["getFeeStats", {}],
      ["getLedgerEntries", { keys }],
      ["getTransaction", { hash: first.txHash }],
      ["getLedgers", { startLedger }],
      ["getTransactions", { startLedger }],
      ["getEvents", { startLedger }],
    ];
    for (const [method, params] of methods) {
      const response = await fetch(networkConfig.rpcUrl, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: method, method, params }),
      });
      assertEquals(response.status, 200);
      assertEquals(await response.json(), {
        jsonrpc: "2.0",
        id: method,
        result: ledger.rpc(method, params),
      });
    }
    const page = { startLedger, pagination: { limit: 1 } };
    const rows = ledger.rpc("getLedgers", page);
    assertEquals(rows.ledgers.map((r) => r.sequence), [first.ledger]);
    const rest = ledger.rpc("getLedgers", {
      pagination: { cursor: rows.cursor },
    });
    assertEquals(rest.ledgers.map((r) => r.sequence), [second.ledger]);
    const transactions = ledger.rpc("getTransactions", page);
    assertEquals(transactions.transactions.map((r) => r.txHash), [
      first.txHash,
    ]);
    assertEquals(
      ledger.rpc("getTransactions", {
        pagination: { cursor: transactions.cursor },
      }).transactions.map((r) => r.txHash),
      [second.txHash],
    );
    const initial = ledger.rpc("getEvents", page);
    const remaining = ledger.rpc("getEvents", {
      pagination: { cursor: initial.cursor },
    });
    assertEquals(
      [...initial.events, ...remaining.events],
      ledger.rpc("getEvents", { startLedger }).events,
    );
    ledger.advanceLedgers(5);
    assertEquals(ledger.receipt(first.txHash), undefined);
    const stale = assertThrows(
      () => ledger.rpc("getLedgers", { startLedger }),
      Errors.RPC_ERROR,
    );
    assertEquals(stale.rpcCode, -32602);
    const missing = assertThrows(
      () => ledger.rpc("unknownMethod"),
      Errors.RPC_ERROR,
    );
    assertEquals(missing.rpcCode, -32601);
  });

  it("recovers a missing HTTP response without applying a signed payment twice", async () => {
    await using local = await startStellarTestLedger({ timestamp });
    const { ledger, networkConfig } = local;
    const { destination, payment } = prepare(ledger);
    const before = ledger.balance(destination)!;
    const tx = payment("100");
    const send = () =>
      fetch(networkConfig.rpcUrl, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          method: "sendTransaction",
          id: 1,
          params: { transaction: tx.toXDR() },
        }),
      });
    ledger.failNext();
    const missed = await send();
    await missed.text();
    assertEquals(missed.status, 503);
    assertEquals(ledger.balance(destination), before);
    ledger.failNext(true);
    const lost = await send();
    await lost.text();
    assertEquals(lost.status, 503);
    assertEquals(ledger.balance(destination), before + 10_000_000n);
    const response = await send();
    const ack = (await response.json()).result;
    assertEquals(ack.status, "DUPLICATE");
    assertEquals(ledger.receipt(ack.hash)?.status, "SUCCESS");
    assertEquals(ledger.balance(destination), before + 10_000_000n);
  });

  it("answers bodyless Friendbot GETs and assembles chunked RPC payloads", async () => {
    await using service = await startStellarTestLedger({ timestamp });
    const { ledger, networkConfig } = service;
    const user = Keypair.random().publicKey();
    const friendbot = await fetch(
      networkConfig.friendbotUrl + "?addr=" + user,
      {
        signal: AbortSignal.timeout(5000),
      },
    );
    await friendbot.text();
    assertEquals(friendbot.status, 200);
    assertEquals(ledger.balance(user), BigInt(ledger.config.funding));

    const response = await fetch(networkConfig.rpcUrl, {
      method: "POST",
      signal: AbortSignal.timeout(5000),
      headers: { "content-type": "application/json" },
      body: new ReadableStream<Uint8Array>({
        start(controller) {
          const encoder = new TextEncoder();
          controller.enqueue(encoder.encode('{"jsonrpc":"2.0","id":42,'));
          controller.enqueue(encoder.encode('"method":"getLatestLedger"}'));
          controller.close();
        },
      }),
    });
    assertEquals(response.status, 200);
    assertEquals(await response.json(), {
      jsonrpc: "2.0",
      id: 42,
      result: ledger.rpc("getLatestLedger"),
    });

    const empty = await fetch(networkConfig.rpcUrl, {
      method: "POST",
      signal: AbortSignal.timeout(5000),
    });
    assertEquals((await empty.json()).error.code, -32700);
  });
});
