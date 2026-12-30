import * as ERROR from "@/env/error.ts";
import { arities, type InitOutput, wasmSha256 } from "@/env/generated/abi.ts";
import type { LedgerWasm } from "@/env/types.ts";

// The file branch is only used when a Node-compatible runtime loads an installed
// package. Keeping fs out of the module graph lets web bundlers target browsers.
interface FileRuntime {
  process: {
    getBuiltinModule(name: "fs/promises"): {
      readFile(url: URL): Promise<Uint8Array<ArrayBuffer>>;
    };
  };
}

async function readAsset(url: URL): Promise<Uint8Array<ArrayBuffer>> {
  if (url.protocol === "file:") {
    const { process } = globalThis as typeof globalThis & FileRuntime;
    return await process.getBuiltinModule("fs/promises").readFile(url);
  }
  const response = await fetch(url);
  if (!response.ok) {
    throw new ERROR.HOST_ERROR(
      "Ledger Wasm request failed with HTTP " + response.status,
    );
  }
  return new Uint8Array(await response.arrayBuffer());
}

// Deno imports JSR dependencies through its module cache. A plain fetch on a
// jsr: dependency would require network permission on every process startup.
export async function bundledModule(
  url: URL,
  deno: boolean,
): Promise<WebAssembly.Module> {
  if (deno && url.protocol !== "file:") {
    const bridge = new URL("./deno-wasm.js", import.meta.url).href;
    return (await import(bridge)).default;
  }
  const bytes = await readAsset(url);
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  const actual = Array.from(digest, (b) => b.toString(16).padStart(2, "0"))
    .join("");
  if (actual !== wasmSha256) {
    throw new ERROR.HOST_ERROR(
      "The bundled ledger Wasm checksum does not match the Colibri Rust release. Use the wasm option for a custom build.",
    );
  }
  return await WebAssembly.compile(bytes);
}

let compiled: Promise<WebAssembly.Module> | undefined;

function defaultModule(): Promise<WebAssembly.Module> {
  if (!compiled) {
    const url = new URL(
      "./generated/stellar-test-ledger.wasm",
      import.meta.url,
    );
    compiled = bundledModule(url, "Deno" in globalThis).catch((cause) => {
      compiled = undefined;
      throw new ERROR.HOST_ERROR(
        "Cannot load the bundled Stellar Test Ledger Wasm at " + url.href +
          ". " + String(cause),
      );
    });
  }
  return compiled;
}

export async function ledgerModule(
  wasm?: LedgerWasm,
): Promise<WebAssembly.Module> {
  if (wasm === undefined) return await defaultModule();
  if (wasm instanceof WebAssembly.Module) return wasm;
  try {
    return await WebAssembly.compile(
      wasm instanceof Uint8Array ? new Uint8Array(wasm) : wasm,
    );
  } catch (cause) {
    throw new ERROR.INVALID_CONFIGURATION(
      "Cannot compile custom Stellar Test Ledger Wasm. " + String(cause),
    );
  }
}

function incompatible(name: string): never {
  throw new ERROR.INVALID_CONFIGURATION(
    "Incompatible Stellar Test Ledger Wasm binding " + name +
      ". Expected the WebEnv interface from stellar-colibri-testkit 1.1.0.",
  );
}

/** Check the required wasm-bindgen surface before calling __wbindgen_start. */
export function bindings(exports: WebAssembly.Exports): InitOutput {
  if (!(exports.memory instanceof WebAssembly.Memory)) incompatible("memory");
  if (!(exports.__wbindgen_externrefs instanceof WebAssembly.Table)) {
    incompatible("__wbindgen_externrefs");
  }
  for (const [name, length] of Object.entries(arities)) {
    const fn = exports[name];
    if (typeof fn !== "function" || fn.length !== length) incompatible(name);
  }
  return exports as unknown as InitOutput;
}
