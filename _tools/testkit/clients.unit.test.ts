import {
  assert,
  assertEquals,
  assertInstanceOf,
  assertRejects,
  assertThrows,
} from "@std/assert";
import { describe, it } from "@std/testing/bdd";
import { stub } from "@std/testing/mock";
import { gzipSync } from "node:zlib";
import { Networks } from "stellar-sdk";
import {
  StellarTestLedger,
  type TransactionInput,
} from "@colibri/test-tooling/env";
import { Quickstart } from "@colibri/test-tooling";
import { clientLedger } from "colibri-internal/tests/testkit/ledger.ts";
import { startClientNetwork } from "colibri-internal/tests/testkit/network.ts";
import { clientTestnet } from "colibri-internal/tests/testkit/testnet.ts";
import { mainnetArchiveTestConfig as original } from "colibri-internal/tests/testkit/mainnet.ts";
import {
  mainnetArchiveTestConfig as recorded,
  readRecording,
} from "colibri-internal/tests/testkit/archive.ts";

describe("client network setup", () => {
  it("leaves regular execution on its original backends", () => {
    assertInstanceOf(clientLedger({}), Quickstart);
    assertEquals(clientTestnet.networkPassphrase, Networks.TESTNET);
    assertEquals(original.networkPassphrase, Networks.PUBLIC);
    assert(original.rpcUrl !== recorded.rpcUrl);
  });

  it("rejects a mismatched archive recording and unrecorded sequences", async () => {
    assertThrows(
      () => readRecording(12, gzipSync(JSON.stringify({ sequence: 13 }))),
      Error,
      "Mismatched ledger 12",
    );
    const call = async (method: string, params?: object) => {
      const response = await fetch(recorded.archiveRpcUrl, {
        method: "POST",
        body: JSON.stringify({ jsonrpc: "2.0", id: 7, method, params }),
      });
      return await response.json();
    };
    assertEquals((await call("getNetwork")).result.passphrase, Networks.PUBLIC);
    assertEquals((await call("getHealth")).result.status, "healthy");
    assertEquals(
      (await call("getLedgers", { startLedger: 1 })).error.code,
      -32602,
    );
    assertEquals((await call("sendTransaction")).error.code, -32602);
    assertEquals(
      (await call("getLedgers", { startLedger: 59895695 })).result.ledgers[0]
        .sequence,
      59895695,
    );
  });

  it("closes each failed seed before reporting the setup error", async () => {
    const execute = StellarTestLedger.prototype.execute;
    const ledgers: StellarTestLedger[] = [];
    using _failure = stub(
      StellarTestLedger.prototype,
      "execute",
      function (this: StellarTestLedger, xdr: TransactionInput) {
        ledgers.push(this);
        return { ...execute.call(this, xdr), status: "FAILED" as const };
      },
    );
    await assertRejects(
      () => startClientNetwork("testnet"),
      Error,
      "Native SAC setup failed",
    );
    await assertRejects(
      () => startClientNetwork("mainnet"),
      Error,
      "Could not seed the latest local ledger",
    );
    assertEquals(ledgers.length, 2);
    for (const ledger of ledgers) assertThrows(() => ledger.snapshot(), Error);
  });
});
