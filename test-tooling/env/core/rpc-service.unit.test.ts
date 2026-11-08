import { assert, assertEquals, assertRejects, assertThrows } from "@std/assert";
import { stub } from "@std/testing/mock";
import { recordColibriTests } from "colibri-internal/tests/recorder/suite.ts";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { arch, platform, tmpdir } from "node:os";
import { join } from "node:path";
import * as ERROR from "@/env/core/error.ts";
import { CoreRpcService, readRpcExecutable } from "@/env/core/rpc-service.ts";
import type { CoreEnvOptions, CoreRpcManifest } from "@/env/core/types.ts";
import { digest, validateRpcManifest } from "@/env/core/validation.ts";
const { describe, it } = recordColibriTests(import.meta.url);
const network = "Owned RPC unit fixture";
const ledger = {
  hash: "ab".repeat(32),
  num: 65,
  version: 29,
  closeTime: 1700000063,
};
const manifest: CoreRpcManifest = {
  schema: 1,
  version: "stellar-rpc 29.0.1 fixture",
  sha256: "a".repeat(64),
  platform: platform() as "darwin" | "linux",
  architecture: arch() as "arm64" | "x64",
  protocols: [29],
  provenance: {
    repository: "https://github.com/stellar/stellar-rpc",
    revision: "unit-fixture",
    qualification:
      "Controlled process and transport only; no protocol execution",
  },
};
async function fixture(
  body = 'trap "exit 0" TERM\nwhile :; do sleep 1; done\n',
) {
  const root = await mkdtemp(join(tmpdir(), "core-rpc-test-"));
  const binary = join(root, "input-rpc");
  const bytes = new TextEncoder().encode(
    `#!/bin/sh\nif [ "$1" = version ]; then echo 'stellar-rpc 29.0.1 fixture'; exit 0; fi\n${body}`,
  );
  await writeFile(binary, bytes, { mode: 0o700 });
  const options: CoreEnvOptions = {
    manifest: {
      ...manifest,
      version: "v29.0.0",
      testRuntime: "colibri-overlay-v1",
      provenance: {
        ...manifest.provenance,
        repository: "https://github.com/stellar/stellar-core",
      },
    },
    rpc: { binary, manifest: { ...manifest, sha256: digest(bytes) } },
    protocolVersion: 29,
    networkPassphrase: network,
    startupTimeoutMs: 1000,
    requestTimeoutMs: 100,
    keepDirectory: true,
  };
  return { root, bytes, options };
}

describe("Owned upstream RPC lifecycle boundaries", () => {
  it("rejects malformed identities and version responses without accepting a service", async () => {
    const f = await fixture();
    try {
      await assertRejects(
        () =>
          readRpcExecutable({
            ...f.options,
            rpc: null as unknown as CoreEnvOptions["rpc"],
          }),
        ERROR.INVALID_CONFIGURATION,
      );
      await assertRejects(
        () =>
          readRpcExecutable({
            ...f.options,
            rpc: { ...f.options.rpc!, binary: "" },
          }),
        ERROR.INVALID_CONFIGURATION,
      );
      const service = new CoreRpcService(
        f.root,
        "/unused",
        {
          ...f.options,
          rpc: {
            ...f.options.rpc!,
            manifest: {
              ...f.options.rpc!.manifest,
              version: "stellar-rpc 29.0.2 fixture",
            },
          },
        },
        {},
        () => Promise.resolve({}),
      );
      await assertRejects(
        () => service.stage(f.bytes),
        ERROR.EXECUTABLE_MISMATCH,
      );
      await service.stop();
    } finally {
      await rm(f.root, { recursive: true, force: true });
    }
  });

  it("rejects partial/mismatched readiness and malformed transport, and refuses forced-shutdown capture", async () => {
    for (
      const mode of [
        "network",
        "captive",
        "ledger",
        "exit",
        "forced",
        "transport",
      ] as const
    ) {
      const f = await fixture(
        mode === "exit"
          ? "exit 7\n"
          : mode === "forced"
          ? "trap '' TERM\nwhile :; do :; done\n"
          : undefined,
      );
      let malformed = false;
      using _fetch = stub(globalThis, "fetch", (_url, init) => {
        const input = JSON.parse(String(init!.body));
        if (malformed) {
          return Promise.resolve(
            Response.json({ jsonrpc: "1.0", id: 2, result: {} }),
          );
        }
        return Promise.resolve(
          Response.json({
            jsonrpc: "2.0",
            id: 1,
            result: input.method === "getNetwork"
              ? { passphrase: mode === "network" ? "different" : network }
              : {
                id: ledger.hash,
                sequence: mode === "ledger" || mode === "exit"
                  ? 64
                  : ledger.num,
                protocolVersion: ledger.version,
              },
          }),
        );
      });
      const service = new CoreRpcService(
        f.root,
        "/unused",
        f.options,
        {},
        () =>
          Promise.resolve({
            info: {
              network: mode === "captive" ? "different" : network,
              ledger,
            },
          }),
      );
      try {
        await service.stage(f.bytes);
        f.options.startupTimeoutMs = 100;
        if (["network", "captive", "ledger", "exit"].includes(mode)) {
          await assertRejects(
            () => service.start("validator", 12345, 12346, ledger),
            mode === "exit" ? ERROR.PROCESS_FAILURE : ERROR.INVALID_METADATA,
          );
        } else {
          await service.start("validator", 12345, 12346, ledger);
          if (mode === "forced") {
            await new Promise((resolve) => setTimeout(resolve, 50));
            await assertRejects(
              () => service.stop(true),
              ERROR.INVALID_CHECKPOINT,
            );
          } else {
            malformed = true;
            await assertRejects(
              () => service.request("getHealth", {}),
              ERROR.ADMIN_FAILURE,
            );
          }
        }
      } finally {
        await service.stop();
        await rm(f.root, { recursive: true, force: true });
      }
    }
  });

  it("pins target, protocol, version and bytes before starting services", async () => {
    const f = await fixture();
    try {
      assertEquals(
        await readRpcExecutable({ ...f.options, rpc: undefined }),
        undefined,
      );
      const checked = await readRpcExecutable(f.options);
      assert(checked);
      assertEquals(new Uint8Array(checked.bytes), f.bytes);
      const detached = validateRpcManifest(manifest);
      assert(detached !== manifest);
      for (
        const value of [
          null,
          {},
          { ...manifest, version: "stellar-rpc 29.0.1\nextra" },
          { ...manifest, protocols: [29, 29] },
          { ...manifest, sha256: "bad" },
        ]
      ) {
        assertThrows(
          () => validateRpcManifest(value as CoreRpcManifest),
          ERROR.INVALID_CONFIGURATION,
        );
      }
      await assertRejects(
        () => readRpcExecutable({ ...f.options, protocolVersion: 28 }),
        ERROR.UNSUPPORTED_CAPABILITY,
      );
      await assertRejects(
        () =>
          readRpcExecutable({
            ...f.options,
            manifest: { ...f.options.manifest, testRuntime: undefined },
          }),
        ERROR.UNSUPPORTED_CAPABILITY,
      );
      await assertRejects(
        () =>
          readRpcExecutable({
            ...f.options,
            rpc: {
              ...f.options.rpc!,
              manifest: {
                ...manifest,
                platform: manifest.platform === "darwin" ? "linux" : "darwin",
              },
            },
          }),
        ERROR.EXECUTABLE_MISMATCH,
      );
      await assertRejects(
        () =>
          readRpcExecutable({
            ...f.options,
            rpc: { ...f.options.rpc!, binary: join(f.root, "missing") },
          }),
        ERROR.EXECUTABLE_MISMATCH,
      );
      await writeFile(f.options.rpc!.binary, "changed source");
      await assertRejects(
        () => readRpcExecutable(f.options),
        ERROR.EXECUTABLE_MISMATCH,
      );
      const service = new CoreRpcService(
        f.root,
        "/unused",
        f.options,
        {},
        () => Promise.resolve({}),
      );
      await service.stage(checked.bytes);
      assertEquals(
        digest(await readFile(join(f.root, "stellar-rpc"))),
        checked.options.manifest.sha256,
      );
      await service.stop();
    } finally {
      await rm(f.root, { recursive: true, force: true });
    }
  });

  it("requires matching captive and ingested ledgers, forwards RPC errors and drains its process group", async () => {
    const f = await fixture();
    let stale = true, ack = true, broken = false;
    let invalidError: unknown;
    const prepared: unknown[] = [];
    const service = new CoreRpcService(
      f.root,
      "/unused",
      f.options,
      {},
      (_port, method, params) => {
        if (method === "info") {
          return Promise.resolve({
            info: { network, ledger: stale ? { ...ledger, num: 64 } : ledger },
          });
        }
        prepared.push(params);
        stale = false;
        return Promise.resolve(
          ack ? "Prepared fixture ledger time; no ledger was applied" : "bad",
        );
      },
    );
    using _fetch = stub(globalThis, "fetch", (_url, init) => {
      const request = JSON.parse(String(init!.body));
      if (broken) {
        return Promise.resolve(new Response("failure", { status: 503 }));
      }
      return Promise.resolve(Response.json({
        jsonrpc: "2.0",
        id: 1,
        ...(request.method === "invalid-error"
          ? { error: invalidError }
          : request.method === "bad"
          ? {
            error: {
              code: -32601,
              message: "unknown method",
              data: { source: "upstream" },
            },
          }
          : {
            result: request.method === "getNetwork"
              ? { passphrase: network }
              : request.method === "getLatestLedger"
              ? {
                id: ledger.hash,
                sequence: ledger.num,
                protocolVersion: ledger.version,
              }
              : { echo: request.params },
          }),
      }));
    });
    try {
      await assertRejects(
        () => service.request("getHealth", {}),
        ERROR.PROCESS_FAILURE,
      );
      await service.prepare(ledger, "1700000064");
      await service.waitFor(ledger);
      await service.stage(f.bytes);
      await service.start("validator", 12345, 12346, ledger);
      assertEquals(prepared[0], {
        prepare: "true",
        ledgerSeq: 65,
        closeTime: "1700000063",
      });
      assert(
        (await readFile(join(f.root, "rpc/captive.cfg"), "utf8")).includes(
          "[HISTORY.local]",
        ),
      );
      assertEquals(
        await service.request("simulateTransaction", {
          transaction: "fixture",
        }),
        { echo: { transaction: "fixture" } },
      );
      const error = await assertRejects(
        () => service.request("bad", {}),
        ERROR.RPC_FAILURE,
      );
      assertEquals(error.rpc, {
        code: -32601,
        message: "unknown method",
        data: { source: "upstream" },
      });
      for (
        const value of [
          null,
          false,
          "failure",
          {},
          { code: "-1", message: "bad" },
          { code: 1.5, message: "bad" },
          { code: -1, message: null },
        ]
      ) {
        invalidError = value;
        await assertRejects(
          () => service.request("invalid-error", {}),
          ERROR.ADMIN_FAILURE,
          "Malformed upstream RPC error",
        );
      }
      await service.prepare(ledger, "1700003663");
      assertEquals(prepared.at(-1), {
        prepare: "true",
        ledgerSeq: 66,
        closeTime: "1700003663",
      });
      ack = false;
      await assertRejects(
        () => service.prepare(ledger, "1700003663"),
        ERROR.ADMIN_FAILURE,
      );
      broken = true;
      await assertRejects(
        () => service.request("getHealth", {}),
        ERROR.ADMIN_FAILURE,
      );
      await service.stop(true);
      await service.stop();
      await assertRejects(
        () => service.request("getHealth", {}),
        ERROR.PROCESS_FAILURE,
      );
    } finally {
      await service.stop();
      await rm(f.root, { recursive: true, force: true });
    }
  });
});
