import { assert, assertEquals, assertRejects, assertThrows } from "@std/assert";
import { stub } from "@std/testing/mock";
import {
  CoreEnv,
  type CoreEnvOptions,
  ERROR_TTO_COR,
} from "@colibri/test-tooling/env/core";
import { CoreRpcService } from "colibri-native-core-internal/rpc-service.ts";
import { CoreHistory } from "colibri-native-core-internal/history.ts";
import { digest } from "colibri-native-core-internal/validation.ts";
import { Operation, TransactionBuilder } from "stellar-sdk";
import { Buffer } from "node:buffer";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { recordColibriTests } from "colibri-internal/tests/recorder/suite.ts";
const { describe, it } = recordColibriTests(import.meta.url);

/** Real qualified Core/overlay; only upstream RPC lifecycle and replies are controlled. */
async function fixture() {
  const binary = Deno.env.get("COLIBRI_CORE_BINARY");
  const manifestPath = Deno.env.get("COLIBRI_CORE_MANIFEST");
  assert(
    binary && manifestPath,
    "Explicit qualified Core binary and manifest required",
  );
  const manifest = JSON.parse(await Deno.readTextFile(manifestPath));
  assertEquals(manifest.testRuntime, "colibri-overlay-v1");
  const root = await mkdtemp(join(tmpdir(), "core-rpc-boundaries-"));
  const rpcBinary = join(root, "rpc-fixture");
  const source = "#!/bin/sh\necho 'stellar-rpc 0.0.0-controlled-fixture'\n";
  await writeFile(rpcBinary, source, { mode: 0o700 });
  const options: CoreEnvOptions = {
    binary,
    manifest,
    protocolVersion: 29,
    parentDirectory: root,
    testingHighLimits: true,
    startupTimeoutMs: 20000,
    requestTimeoutMs: 2000,
    rpc: {
      binary: rpcBinary,
      manifest: {
        schema: 1,
        version: "stellar-rpc 0.0.0-controlled-fixture",
        sha256: digest(source),
        platform: manifest.platform,
        architecture: manifest.architecture,
        protocols: [29],
        provenance: {
          repository: "https://github.com/stellar/stellar-rpc",
          revision: "controlled-transport",
          qualification:
            "RPC adapter fault injection only; no upstream RPC execution",
        },
      },
    },
  };
  return { root, options };
}

describe("Real Core with controlled RPC admission and lifecycle boundaries", () => {
  for (const mode of ["admission", "lost-reply", "prepare", "stop"] as const) {
    it(`preserves the ${mode} boundary and owns cleanup`, async () => {
      const f = await fixture();
      let core: CoreEnv | undefined;
      let child: CoreEnv | undefined;
      let fail = false;
      let starts = 0;
      let stops = 0;
      using _published = stub(
        CoreHistory.prototype,
        "published",
        async () => {},
      );
      using _start = stub(
        CoreRpcService.prototype,
        "start",
        (_node, _peer, _admin, ledger) => {
          assertEquals(ledger.num, 65);
          starts++;
          return Promise.resolve();
        },
      );
      using _prepare = stub(CoreRpcService.prototype, "prepare", () => {
        if (fail && mode === "prepare") {
          return Promise.reject(new Error("controlled preparation loss"));
        }
        return Promise.resolve();
      });
      using _wait = stub(CoreRpcService.prototype, "waitFor", async () => {});
      using _stop = stub(CoreRpcService.prototype, "stop", () => {
        stops++;
        if (fail && mode === "stop") {
          fail = false;
          return Promise.reject(new Error("controlled unsafe RPC shutdown"));
        }
        return Promise.resolve();
      });
      using _request = stub(
        CoreRpcService.prototype,
        "request",
        (method, params) => {
          if (method !== "sendTransaction") {
            return Promise.resolve({ method, params });
          }
          if (fail && mode === "lost-reply") {
            return Promise.reject(new Error("controlled lost acknowledgement"));
          }
          const tx = TransactionBuilder.fromXDR(
            String(params.transaction),
            core!.networkPassphrase,
          );
          return Promise.resolve({
            hash: Buffer.from(tx.hash()).toString("hex"),
            status: "PENDING",
            latestLedger: core!.latest().sequence,
          });
        },
      );
      try {
        core = await CoreEnv.create(f.options);
        assertEquals(core.latest().sequence, 65);
        assert(core.capabilities.fullRpc && core.capabilities.simulation);
        if (mode === "admission") {
          const checkpoint = await core.checkpoint();
          await assertRejects(
            () =>
              CoreEnv.fromCheckpoint(checkpoint, {
                ...f.options,
                rpc: undefined,
              }),
            ERROR_TTO_COR.INVALID_CHECKPOINT,
            "RPC manifest",
          );
          child = await core.fork();
          assertEquals(child.latest().id, core.latest().id);
          assertEquals(starts, 2);
          await assertRejects(
            () => core!.upgrade({ protocolVersion: 28 }),
            ERROR_TTO_COR.UNSUPPORTED_CAPABILITY,
            "RPC manifest",
          );
          const params = { nested: { value: 7 } };
          const reply = core.request("fixture", params);
          params.nested.value = 8;
          assertEquals(await reply, {
            method: "fixture",
            params: { nested: { value: 7 } },
          });
          const tx = core.build(core.root, [
            Operation.bumpSequence({ bumpTo: "0" }),
          ]);
          const ack = await core.request("sendTransaction", {
            transaction: tx.toXDR(),
          });
          assertEquals(ack, {
            hash: Buffer.from(tx.hash()).toString("hex"),
            status: "PENDING",
            latestLedger: 65,
          });
          await assertRejects(
            () => core!.captureState(),
            ERROR_TTO_COR.INVALID_CHECKPOINT,
            "pending",
          );
        } else {
          fail = true;
          if (mode === "prepare") {
            await assertRejects(
              () => core!.close(),
              Error,
              "controlled preparation loss",
            );
          } else if (mode === "stop") {
            await assertRejects(
              () => core!.captureState(),
              Error,
              "controlled unsafe RPC shutdown",
            );
          } else {
            const tx = core.build(core.root, [
              Operation.bumpSequence({ bumpTo: "0" }),
            ]);
            await assertRejects(
              () =>
                core!.request("sendTransaction", { transaction: tx.toXDR() }),
              Error,
              "controlled lost acknowledgement",
            );
          }
          assertThrows(
            () => core!.latest(),
            ERROR_TTO_COR.ADMIN_FAILURE,
            "uncertain",
          );
          await assertRejects(
            () => core!.checkpoint(),
            ERROR_TTO_COR.ADMIN_FAILURE,
            "uncertain",
          );
        }
      } finally {
        await child?.dispose();
        await core?.dispose();
        await rm(f.root, { recursive: true, force: true });
      }
      assert(stops >= starts);
    });
  }
});
