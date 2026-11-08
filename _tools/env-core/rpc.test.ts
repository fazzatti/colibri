import { assert } from "@std/assert";
import type { CoreEnvOptions } from "@colibri/test-tooling/env/core";
import { qualifyOwnedRpc } from "colibri-tools/env-core/rpc-qualification.ts";

Deno.test("owned native Core/RPC contract execution and physical restoration", async () => {
  const binary = Deno.env.get("COLIBRI_CORE_BINARY");
  const manifestPath = Deno.env.get("COLIBRI_CORE_MANIFEST");
  const rpcBinary = Deno.env.get("COLIBRI_RPC_BINARY");
  const rpcManifestPath = Deno.env.get("COLIBRI_RPC_MANIFEST");
  assert(
    binary && manifestPath && rpcBinary && rpcManifestPath,
    "Explicit Core and RPC executables/manifests are required; nothing is downloaded",
  );
  const options: CoreEnvOptions = {
    binary,
    manifest: JSON.parse(await Deno.readTextFile(manifestPath)),
    libraryDirectory: Deno.env.get("COLIBRI_CORE_LIBRARY_DIRECTORY"),
    protocolVersion: 29,
    testingHighLimits: true,
    startupTimeoutMs: 20000,
    requestTimeoutMs: 10000,
    rpc: {
      binary: rpcBinary,
      manifest: JSON.parse(await Deno.readTextFile(rpcManifestPath)),
    },
  };
  const wasm = await Deno.readFile(
    new URL(
      "../../_internal/env-engine/fixtures/lifecycle/contract.wasm",
      import.meta.url,
    ),
  );
  const result = await qualifyOwnedRpc(options, wasm);
  console.log(JSON.stringify(result));
});
