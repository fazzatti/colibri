import {
  assert,
  assertEquals,
  assertInstanceOf,
  assertRejects,
  assertStrictEquals,
  assertThrows,
} from "@std/assert";
import { stub } from "@std/testing/mock";
import { Buffer } from "node:buffer";
import { recordColibriTests } from "colibri-internal/tests/recorder/suite.ts";
import {
  ERROR_TTO_ENV as ERROR,
  type LedgerWasm,
  StellarTestLedger,
} from "@/env/index.ts";
import { startStellarTestLedger } from "@/env/server/index.ts";
import { bindings, bundledModule, ledgerModule } from "@/env/wasm.ts";
import { TestkitHost } from "@/env/host.ts";

const { describe, it } = recordColibriTests(import.meta.url);
const file = new URL("./generated/stellar-test-ledger.wasm", import.meta.url);
const official = "stellar-colibri-testkit/env";
const custom = "stellar-colibri-testkit/dev";

// Give a private copy a distinguishable getVersionInfo response. The in-place
// change to a data string leaves every instruction and binding intact.
async function variant(from = official, to = custom) {
  const bytes = await Deno.readFile(file);
  const offset = Buffer.from(bytes.buffer).indexOf(from);
  assert(offset >= 0, "Expected Testkit symbol " + from);
  assertEquals(to.length, from.length);
  bytes.set(new TextEncoder().encode(to), offset);
  return bytes;
}

function identity(ledger: StellarTestLedger): string {
  return ledger.rpc("getVersionInfo").captiveCoreVersion;
}

describe("Stellar Test Ledger Wasm", () => {
  it("keeps custom modules independent of a failed or retried default load", async () => {
    const wasm = await WebAssembly.compile(await variant());
    {
      using broken = stub(
        WebAssembly,
        "compile",
        () => Promise.reject(new Error("missing asset")),
      );
      const requests = [StellarTestLedger.create(), StellarTestLedger.create()];
      await Promise.all(
        requests.map((request) =>
          assertRejects(() => request, ERROR.HOST_ERROR, "missing asset")
        ),
      );
      using local = await StellarTestLedger.create({ wasm });
      assertEquals(identity(local), custom);
      assertEquals(broken.calls.length, 1);
    }
    const [first, second] = await Promise.all([ledgerModule(), ledgerModule()]);
    assertStrictEquals(first, second);
    using regular = await StellarTestLedger.create();
    assertEquals(identity(regular), official);
  });

  it("uses byte views, ArrayBuffers and precompiled modules without sharing ledger state", async () => {
    const bytes = await variant();
    const framed = new Uint8Array(bytes.length + 16);
    framed.set(bytes, 7);
    const module = await WebAssembly.compile(bytes);
    const sources: LedgerWasm[] = [
      framed.subarray(7, 7 + bytes.length),
      bytes.buffer,
      module,
    ];
    for (const wasm of sources) {
      using ledger = await StellarTestLedger.create({ wasm, sequence: 10 });
      using fork = ledger.fork();
      fork.advanceLedgers(2);
      assertEquals(identity(ledger), custom);
      assertEquals(identity(fork), custom);
      assertEquals(ledger.rpc("getLatestLedger").sequence, 10);
      assertEquals(fork.rpc("getLatestLedger").sequence, 12);
      assert(!("wasm" in ledger.config));
      const snapshot = fork.snapshot();
      assert(!snapshot.includes(custom));
      using replay = await StellarTestLedger.restore(snapshot, { wasm });
      using standard = await StellarTestLedger.restore(snapshot);
      assertEquals(identity(replay), custom);
      assertEquals(identity(standard), official);
      assertEquals(standard.config, replay.config);
      assertEquals(replay.rpc("getLatestLedger").sequence, 12);
    }
    using original = await StellarTestLedger.create({ wasm: module });
    using other = await StellarTestLedger.create({ wasm: module });
    original.setBaseFee(400);
    assertEquals(other.fees.base, 100);
  });

  it("runs the selected host behind Colibri RPC for fresh, restored and borrowed ledgers", async () => {
    const wasm = await variant();
    await using fresh = await startStellarTestLedger({ wasm, sequence: 21 });
    const snapshot = fresh.ledger.snapshot();
    await using replay = await startStellarTestLedger({
      snapshot,
      wasm: await WebAssembly.compile(wasm),
    });
    using branch = replay.ledger.fork();
    await using fork = await startStellarTestLedger({ ledger: branch });
    for (const server of [fresh, replay, fork]) {
      const response = await fetch(server.networkConfig.rpcUrl, {
        method: "POST",
        body: JSON.stringify({
          jsonrpc: "2.0",
          method: "getVersionInfo",
          id: 1,
        }),
      });
      assertEquals((await response.json()).result.captiveCoreVersion, custom);
      assertEquals(server.ledger.config.sequence, 21);
    }
    await assertRejects(
      // @ts-expect-error An existing ledger already owns its Wasm host.
      () => startStellarTestLedger({ ledger: branch, wasm }),
      ERROR.INVALID_CONFIGURATION,
      "supplied ledger",
    );
  });

  it("rejects malformed modules and mismatched imports or exported functions before use", async () => {
    await assertRejects(
      () => StellarTestLedger.create({ wasm: new Uint8Array() }),
      ERROR.INVALID_CONFIGURATION,
      "Cannot compile custom",
    );
    for (
      const [from, expected] of [
        ["./stellar_colibri_env_bg.js", "Unsupported"],
        ["__wbindgen_init_externref_table", "Unsupported"],
        ["webenv_restore", "webenv_restore"],
        ["__wbindgen_externrefs", "__wbindgen_externrefs"],
      ]
    ) {
      const wasm = await variant(from, "x" + from.slice(1));
      await assertRejects(
        () => StellarTestLedger.create({ wasm }),
        ERROR.INVALID_CONFIGURATION,
        expected,
      );
    }
    assertThrows(() => bindings({}), ERROR.INVALID_CONFIGURATION, "memory");
    const host = await TestkitHost.create();
    assertThrows(
      () => bindings({ ...host.api, webenv_new: () => 0 }),
      ERROR.INVALID_CONFIGURATION,
      "webenv_new",
    );
  });

  it("loads the sibling Wasm through Deno's module loader and validates served bytes in a browser", async () => {
    const url = new URL(
      "https://jsr.io/@colibri/test-tooling/3.1.0/env/generated/stellar-test-ledger.wasm",
    );
    const bytes = await Deno.readFile(file);
    const replies = [
      new Response(null, { status: 404 }),
      new Response("HTML instead of Wasm"),
      new Response(bytes),
    ];
    using requests = stub(
      globalThis,
      "fetch",
      () => Promise.resolve(replies.shift()!),
    );
    assertInstanceOf(await bundledModule(url, true), WebAssembly.Module);
    assertEquals(requests.calls.length, 0);
    await assertRejects(
      () => bundledModule(url, false),
      ERROR.HOST_ERROR,
      "HTTP 404",
    );
    await assertRejects(
      () => bundledModule(url, false),
      ERROR.HOST_ERROR,
      "checksum",
    );
    assertInstanceOf(await bundledModule(url, false), WebAssembly.Module);
    assertEquals(requests.calls.length, 3);
  });
});
