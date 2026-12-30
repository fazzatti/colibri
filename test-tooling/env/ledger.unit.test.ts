import { recordColibriTests } from "colibri-internal/tests/recorder/suite.ts";
import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import {
  Account,
  Address,
  Asset,
  Contract,
  hash,
  Keypair,
  nativeToScVal,
  Operation,
  rpc,
  scValToNative,
  TransactionBuilder,
  xdr,
} from "stellar-sdk";
import { ERROR_TTO_ENV as ERROR, StellarTestLedger } from "@/env/index.ts";
import { startStellarTestLedger } from "@/env/server/index.ts";
import { TestkitHost } from "@/env/host.ts";
import { NetworkConfig } from "@colibri/core/network";
const { describe, it } = recordColibriTests(import.meta.url);
describe("StellarTestLedger", () => {
  const sender = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 11));
  const from = sender.publicKey();
  const recipient = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 12))
    .publicKey();
  const payment = Operation.payment({
    destination: recipient,
    asset: Asset.native(),
    amount: "1",
  });
  function build(env: StellarTestLedger, op: xdr.Operation) {
    const account = new Account(
      from,
      (BigInt(env.config.sequence) << 32n).toString(),
    );
    const tx = new TransactionBuilder(account, {
      fee: String(env.fees.base),
      networkPassphrase: env.config.passphrase,
    })
      .addOperation(op).setTimeout(0).build();
    tx.sign(sender);
    return tx.toXDR();
  }

  it("signed envelopes, isolated forks and versioned snapshots", async () => {
    using env = await StellarTestLedger.create({ timestamp: 1700000000 });
    assert.equal(env.balance(recipient), undefined);
    env.createAccount(recipient, 10_000_000n);
    assert.equal(env.fund(from), 100_000_000_000n);
    env.setFees({ base: 500, instructions: 75 });
    assert.equal(env.config.baseFee, 500);
    assert.equal(env.fees.instructions, 75);
    env.configure("AAAAAAACAAA=");
    const account = Buffer.concat([Buffer.alloc(8), sender.rawPublicKey()])
      .toString("base64");
    const entry = env.entry(account);
    assert.ok(entry);
    env.putEntry(entry);
    assert.throws(() => env.putEntry(entry, 2));
    env.manual();
    const tx = build(env, payment);
    const ack = env.submit(tx);
    assert.equal(ack.status, "PENDING");
    assert.deepEqual(env.pending, [tx]);
    assert.equal(env.receipt(ack.hash), undefined);
    assert.equal(env.hostMetrics(ack.hash), undefined);
    assert.throws(() => env.hostMetrics("bad-hash"));
    const checkpoint = env.snapshot();
    using copy = await StellarTestLedger.restore(checkpoint);
    using fork = copy.fork();
    assert.equal(fork.advanceTime(30n), 1700000030n);
    assert.equal(fork.advanceLedgers(2), 3);
    assert.equal(fork.balance(recipient), 20_000_000n);
    assert.equal(copy.snapshot(), checkpoint);
    assert.deepEqual(copy.closeLedger(), env.closeLedger());
    assert.equal(copy.header, env.header);
    assert.equal(env.receipt(ack.hash)?.status, "SUCCESS");
    assert.deepEqual(env.hostMetrics(ack.hash), {});
    assert.equal(env.balance(from), 99_989_999_500n);
    assert.equal(env.submit(tx).status, "DUPLICATE");
    env.manual(false);
    await assert.rejects(
      StellarTestLedger.restore("wrong format"),
      ERROR.HOST_ERROR,
    );
  });
  it("precision guards, direct execution and retryable transport faults", async () => {
    using env = await StellarTestLedger.create();
    await assert.rejects(
      StellarTestLedger.create({ timestamp: Number.MAX_SAFE_INTEGER + 1 }),
      ERROR.INVALID_CONFIGURATION,
    );
    assert.throws(() => env.advanceTime(-1n), ERROR.INVALID_CONFIGURATION);
    assert.throws(
      () => env.createAccount(recipient, 1n << 63n),
      ERROR.INVALID_CONFIGURATION,
    );
    assert.throws(
      () => env.advanceLedgers(2 ** 32),
      ERROR.INVALID_CONFIGURATION,
    );
    assert.throws(() => env.rpc("missing"), ERROR.RPC_ERROR);
    env.fund(from);
    env.fund(recipient);
    const tx = build(env, payment);
    using branch = env.fork();
    assert.equal(branch.execute(tx).status, "SUCCESS");
    env.failNext();
    assert.throws(() => env.submit(tx));
    assert.equal(env.pending.length, 0);
    env.failNext(true);
    assert.throws(() => env.submit(tx));
    assert.equal(env.submit(tx).status, "DUPLICATE");
    assert.equal(env.balance(recipient), branch.balance(recipient));
  });
  it("fetch handler returns JSON-RPC errors and constrains the test endpoints", async () => {
    using env = await StellarTestLedger.create();
    const get = (path: string) =>
      env.handle(new Request("http://localhost" + path));
    const post = (body: string) =>
      env.handle(new Request("http://localhost/rpc", { method: "POST", body }));
    assert.equal((await get("/rpc")).status, 405);
    assert.equal((await get("/other")).status, 404);
    assert.equal((await get("/friendbot")).status, 400);
    assert.equal((await get("/friendbot?addr=" + from)).status, 200);
    const bot = "http://127.0.0.1/friendbot?addr=" + from;
    assert.equal(
      (await env.handle(new Request(bot, { method: "POST" }))).status,
      200,
    );
    assert.equal(
      (await env.handle(new Request(bot, { method: "DELETE" }))).status,
      405,
    );
    assert.equal((await post(" ".repeat(16 * 1024 * 1024 + 1))).status, 413);
    assert.equal((await (await post("{")).json()).error.code, -32700);
    for (const body of ["null", "{}", '{"method":"getNetwork"}']) {
      assert.equal((await (await post(body)).json()).error.code, -32600);
    }
    env.failNext();
    assert.equal(
      (await post('{"jsonrpc":"2.0","id":1,"method":"getNetwork"}')).status,
      503,
    );
  });
  it("a standard JS Stellar client uses the Wasm RPC to deploy and invoke a real guest", async () => {
    const service = await startStellarTestLedger({ preset: "quickstart" });
    const { ledger: env, networkConfig } = service;
    try {
      const base = new URL(networkConfig.rpcUrl).origin;
      const client = new rpc.Server(networkConfig.rpcUrl, {
        allowHttp: networkConfig.allowHttp,
      });
      const network = await client.getNetwork();
      assert.equal(network.friendbotUrl, base + "/friendbot");
      assert.equal(network.protocolVersion, 30);
      env.fund(from);
      env.fund(recipient);
      const send = async (operation: xdr.Operation, smart = true) => {
        const account = await client.getAccount(from);
        const draft = new TransactionBuilder(account, {
          fee: "100",
          networkPassphrase: network.passphrase,
        })
          .addOperation(operation).setTimeout(0).build();
        const tx = smart ? await client.prepareTransaction(draft) : draft;
        tx.sign(sender);
        const sent = await client.sendTransaction(tx);
        assert.equal(sent.status, "PENDING");
        const result = await client.getTransaction(sent.hash);
        assert.equal(result.status, "SUCCESS");
        return result;
      };
      const wasm = await Deno.readFile(
        new URL(
          "../../_internal/tests/compiled-contracts/testkit-counter.wasm",
          import.meta.url,
        ),
      );
      const upload = Operation.uploadContractWasm({ wasm });
      const preview = env.simulate(build(env, upload));
      assert.ok(preview.transactionData);
      assert.ok(BigInt(preview.cost!.cpuInsns) > 0n);
      assert.equal(preview.stateChanges?.[0].before, null);
      const adjusted = env.simulate(build(env, upload), {
        authMode: "record",
        resourceConfig: { instructionLeeway: 500000 },
      });
      assert.ok(BigInt(adjusted.minResourceFee!) > 0n);
      const paid = await send(payment, false);
      const events = await client.getEvents({
        startLedger: paid.ledger,
        endLedger: paid.ledger + 1,
        filters: [],
      });
      assert.deepEqual(events.events.map((e) => scValToNative(e.topic[0])), [
        "fee",
        "transfer",
      ]);
      const code = await send(upload);
      assert.ok(code.returnValue);
      const usage = env.hostMetrics(code.txHash);
      assert.equal(usage?.cpu_insn, 1660788);
      assert.equal(usage?.mem_byte, 1453065);
      assert.equal(usage?.ledger_write_byte, 852);
      using archived = await StellarTestLedger.create({
        preset: "mainnet",
        sequence: code.ledger + 1,
      });
      const key = preview.stateChanges![0].key;
      const savedCode = env.entry(key)!;
      const ttlKey = xdr.LedgerKey.ttl(
        new xdr.LedgerKeyTtl({
          keyHash: hash(Buffer.from(key, "base64")),
        }),
      ).toXDR("base64");
      const savedTtl = env.entry(ttlKey)!;
      using replay = await StellarTestLedger.create({
        sequence: code.ledger + 1,
      });
      replay.putEntryWithTtl(savedCode, savedTtl);
      assert.equal(replay.entry(key), savedCode);
      assert.equal(replay.entry(ttlKey), savedTtl);
      assert.throws(() => replay.putEntryWithTtl(savedCode, savedCode));
      archived.putArchivedEntry(savedCode, code.ledger);
      assert.equal(archived.entry(key), undefined);
      assert.equal(archived.archivedEntry(key), savedCode);
      const deployed = await send(Operation.createCustomContract({
        address: Address.fromString(from),
        wasmHash: scValToNative(code.returnValue),
        salt: Buffer.alloc(32, 7),
      }));
      assert.ok(deployed.returnValue);
      const contract = new Contract(scValToNative(deployed.returnValue));
      const call = await send(
        contract.call("increment", nativeToScVal(3, { type: "u32" })),
      );
      assert.ok(call.returnValue);
      assert.equal(scValToNative(call.returnValue), 3);
      assert.ok(call.resultXdr.feeCharged > 100n);
    } finally {
      await service.close();
    }
  });

  it("removed HTTP endpoints return 404 without changing the ledger", async () => {
    using env = await StellarTestLedger.create();
    const saved = env.snapshot();
    for (
      const route of [
        "/",
        "/accounts/" + from,
        "/transactions",
        "/transactions_async",
        "/ledgers",
      ]
    ) {
      for (const method of ["GET", "POST"]) {
        const req = new Request("http://127.0.0.1" + route, { method });
        assert.equal((await env.handle(req)).status, 404);
      }
    }
    assert.equal(saved, env.snapshot());
  });

  it("network bindings preserve profile settings across HTTP, restore and shutdown", async () => {
    await assert.rejects(
      startStellarTestLedger({ port: -1 }),
      ERROR.INVALID_CONFIGURATION,
    );
    await assert.rejects(
      startStellarTestLedger(
        Object.assign({ snapshot: "bad" }, { mode: "auto" }),
      ),
      /already contains/,
    );
    const local = await startStellarTestLedger({
      preset: "testnet",
      surge: { classicOperations: 2 },
    });
    const { networkConfig: network, ledger: env } = local;
    try {
      assert.ok(network instanceof NetworkConfig);
      assert.equal(network.archiveRpcUrl, network.rpcUrl);
      assert.ok(network.isCustomNet());
      assert.equal(env.config.surge!.classicOperations, 2);
      const funded = await fetch(network.friendbotUrl + "?addr=" + from);
      assert.equal(funded.status, 200);
      await funded.text();
      assert.equal(env.balance(from), BigInt(env.config.funding));
      const port = Number(new URL(network.rpcUrl).port);
      await assert.rejects(startStellarTestLedger({ port }));
      const invalid = await fetch(
        new URL(network.rpcUrl).origin + "//other.invalid",
      );
      assert.equal(invalid.status, 400);
      await invalid.text();
      const large = await fetch(network.rpcUrl, {
        method: "POST",
        body: new Uint8Array((16 << 20) + 1),
      });
      assert.equal(large.status, 413);
      await large.text();
      const copy = await startStellarTestLedger({ snapshot: env.snapshot() });
      try {
        assert.equal(copy.ledger.config.preset, "testnet");
        assert.notEqual(network.rpcUrl, copy.networkConfig.rpcUrl);
        copy.ledger.setFees({ base: 400 });
        assert.equal(env.fees.base, 100);
      } finally {
        await copy[Symbol.asyncDispose]();
      }
    } finally {
      await Promise.all([local.close(), local.close()]);
    }
  });

  it("network profiles price the same new Wasm with distinct rent", async () => {
    using testnet = await StellarTestLedger.create({ preset: "testnet" });
    using mainnet = await StellarTestLedger.create({ preset: "mainnet" });
    const wasm = Buffer.from(
      await Deno.readFile(
        new URL(
          "../../_internal/tests/compiled-contracts/testkit-counter.wasm",
          import.meta.url,
        ),
      ),
    );
    const tx = build(testnet, Operation.uploadContractWasm({ wasm }));
    const test = testnet.simulate(tx);
    const main = mainnet.simulate(tx);
    assert.deepEqual(test.cost, main.cost);
    assert.equal(test.results?.[0].xdr, main.results?.[0].xdr);
    assert.ok(BigInt(test.minResourceFee!) < BigInt(main.minResourceFee!));
    assert.equal(testnet.config.passphrase, mainnet.config.passphrase);
  });

  it("copy all active settings without switching signing domains", async () => {
    using remote = await StellarTestLedger.create({ preset: "mainnet" });
    using local = await StellarTestLedger.create({
      preset: "testnet",
      passphrase: "Private test",
    });
    const request = remote.settingsRequest();
    assert.equal(request.keys.length, 19);
    remote.setFees({ instructions: 83 });
    const data = remote.rpc<{ entries: { key: string; xdr: string }[] }>(
      "getLedgerEntries",
      request,
    );
    local.loadSettings(data);
    assert.equal(local.fees.instructions, 83);
    assert.equal(local.config.passphrase, "Private test");
    const saved = local.snapshot();
    assert.throws(() => local.loadSettings({ entries: data.entries.slice(1) }));
    assert.equal(local.snapshot(), saved);
  });

  it("host is disposed once, even when an independently owned fork survives", async () => {
    const ledger = await StellarTestLedger.create();
    using branch = ledger.fork();
    ledger.free();
    ledger.free();
    assert.throws(() => ledger.header, ERROR.ENV_CLOSED);
    assert.equal(branch.advanceLedgers(2), 3);
  });
  it("numeric boundaries fail before modifying host state", async () => {
    using ledger = await StellarTestLedger.create();
    const saved = ledger.snapshot();
    for (const count of [-1, 1.5, 2 ** 32]) {
      assert.throws(
        () => ledger.advanceLedgers(count),
        ERROR.INVALID_CONFIGURATION,
      );
    }
    for (const port of [1.5, -1, 65536]) {
      await assert.rejects(
        startStellarTestLedger({ port }),
        ERROR.INVALID_CONFIGURATION,
      );
    }
    assert.equal(ledger.snapshot(), saved);
  });
  it("the low-level throw import preserves a UTF-8 Rust diagnostic", async () => {
    const host = await TestkitHost.create();
    const fail = host.imports()["./stellar_colibri_env_bg.js"]
      .__wbg___wbindgen_throw_a69a1cfc42edeaa0 as (
        ptr: number,
        len: number,
      ) => never;
    const message = "invalid ledger ⚠";
    const bytes = host.write(message);
    try {
      assert.throws(() => fail(...bytes), { message });
    } finally {
      host.api.__wbindgen_free(...bytes, 1);
    }
  });
  it("loopback handler rejects an invalid absolute request URL", async () => {
    await using service = await startStellarTestLedger();
    const reply = await fetch(
      new URL(service.networkConfig.rpcUrl).origin + "//[invalid",
    );
    assert.equal(reply.status, 400);
    await reply.text();
  });

  it("timed closes commit a queued payment and continue through empty ledgers", async () => {
    using original = await StellarTestLedger.create({
      mode: "manual",
      closeSeconds: 3,
      timestamp: 1_700_000_000,
    });
    original.fund(from);
    original.fund(recipient);
    const paymentId = original.submit(build(original, payment));
    assert.equal(paymentId.status, "PENDING");
    const local = await startStellarTestLedger({
      snapshot: original.snapshot(),
      ledgerIntervalMs: 15,
    });
    try {
      const node = new rpc.Server(local.networkConfig.rpcUrl, {
        allowHttp: true,
      });
      const stop = Date.now() + 3000;
      while ((await node.getLatestLedger()).sequence < 3 && Date.now() < stop) {
        await new Promise((done) => setTimeout(done, 10));
      }
      const latest = await node.getLatestLedger();
      assert.ok(latest.sequence >= 3);
      assert.equal(local.ledger.receipt(paymentId.hash)?.ledger, 2);
      assert.equal(local.ledger.balance(recipient), 100_010_000_000n);
      assert.equal(original.pending.length, 1);
    } finally {
      await local.close();
    }
    await local.close();
    assert.throws(() => local.ledger.header, ERROR.ENV_CLOSED);
  });
  it("a failed ledger timer stops and reports the host error after cleanup", async () => {
    for (const ledgerIntervalMs of [-1, 0, 1.2, 2147483648]) {
      await assert.rejects(
        startStellarTestLedger({ ledgerIntervalMs }),
        ERROR.INVALID_CONFIGURATION,
      );
    }
    const last = await startStellarTestLedger({
      sequence: 2147483647,
      ledgerIntervalMs: 2,
    });
    await new Promise((done) => setTimeout(done, 60));
    await assert.rejects(last.close(), ERROR.HOST_ERROR);
    assert.throws(() => last.ledger.header, ERROR.ENV_CLOSED);
  });
});
