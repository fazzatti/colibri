import { Buffer } from "node:buffer";
import { join } from "node:path";

export async function digest(bytes: Uint8Array<ArrayBuffer>): Promise<string> {
  return Buffer.from(await crypto.subtle.digest("SHA-256", bytes)).toString(
    "hex",
  );
}

const abiHash =
  "b0546bb26c8447333c3c13733c55092c63dee6a5c68e4ec0e41fd8ba1518979a";
const glueHash =
  "1a44466e3ae2ef2e24dd61be233554a56b4d3a445f751adc461a1680469a1f6e";

export async function packaged(output: string) {
  const module = join(output, "stellar_colibri_env");
  const dts = await Deno.readFile(module + ".d.ts");
  const glue = await Deno.readFile(module + ".js");
  if (await digest(dts) !== abiHash || await digest(glue) !== glueHash) {
    throw new Error(
      "The wasm-bindgen interface changed. Review the WebEnv bridge before regenerating.",
    );
  }
  const bytes = await Deno.readFile(module + "_bg.wasm");
  const wasm = await WebAssembly.compile(bytes);
  console.log("Wasm", bytes.length, await digest(bytes));
  const declaration = new TextDecoder().decode(dts).match(
    /export interface InitOutput \{[\s\S]+?\n\}/,
  )![0];
  const declared = Array.from(
    declaration.matchAll(/readonly (\w+):/g),
    (m) => m[1],
  );
  const exports = WebAssembly.Module.exports(wasm).map((item) => item.name);
  const expected = [...declared, "__abort_handler", "__instance_terminated"];
  if (expected.sort().join() !== exports.sort().join()) {
    throw new Error("Wasm exports do not match the pinned WebEnv interface");
  }
  const source = new Response(bytes).body!.pipeThrough(
    new CompressionStream("gzip"),
  );
  const packed = Buffer.from(await new Response(source).arrayBuffer()).toString(
    "base64",
  );
  const preamble =
    "// Generated from stellar-colibri-testkit 1.1.0 by deno task build:env.\n";
  const lines = packed.match(/.{1,4096}/g)!.map((s) => '  "' + s + '",');
  return {
    "bytes.ts": preamble + "export const wasmGzip: string = [\n" +
      lines.join("\n") + '\n].join("");\n',
    "abi.ts": preamble + declaration.replaceAll("\n    ", "\n  ") + "\n",
  };
}
