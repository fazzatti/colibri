/** Small hand-encoded modules isolate ABI cleanup and validation behavior without Rust execution. */
export interface AbiFixtureOptions {
  response: Uint8Array;
  importKind?: "function" | "memory";
  missingRequest?: boolean;
  countFrees?: boolean;
  trapFirstRequest?: boolean;
  outputPointer?: number;
}

const magic = [0, 97, 115, 109, 1, 0, 0, 0];
function unsigned(value: number): number[] {
  const result: number[] = [];
  do {
    const part = value & 0x7f;
    value >>>= 7;
    result.push(part | (value ? 0x80 : 0));
  } while (value);
  return result;
}
function signed(value: bigint): number[] {
  const result: number[] = [];
  let more = true;
  while (more) {
    const part = Number(value & 0x7fn);
    value >>= 7n;
    more = !(value === 0n && (part & 0x40) === 0 ||
      value === -1n && (part & 0x40) !== 0);
    result.push(part | (more ? 0x80 : 0));
  }
  return result;
}
function bytes(value: string): number[] {
  const encoded = [...new TextEncoder().encode(value)];
  return [...unsigned(encoded.length), ...encoded];
}
function section(id: number, content: number[]): number[] {
  return [id, ...unsigned(content.length), ...content];
}
function body(instructions: number[]): number[] {
  const content = [0, ...instructions, 0x0b];
  return [...unsigned(content.length), ...content];
}

/** Generate an actual WASM module with just enough Env ABI to test the bridge contract. */
export function abiFixture(options: AbiFixtureOptions): Uint8Array {
  const functionOffset = options.importKind === "function" ? 1 : 0;
  const types = section(1, [
    3,
    0x60,
    1,
    0x7f,
    1,
    0x7f,
    0x60,
    2,
    0x7f,
    0x7f,
    0,
    0x60,
    2,
    0x7f,
    0x7f,
    1,
    0x7e,
  ]);
  const imports = options.importKind === undefined ? [] : section(2, [
    1,
    ...bytes("fixture"),
    ...bytes("tooling"),
    ...(options.importKind === "function" ? [0, 1] : [2, 0, 1]),
  ]);
  const functions = section(3, [3, 0, 1, 2]);
  const memory = options.importKind === "memory" ? [] : section(5, [1, 0, 1]);
  const globals = section(6, [1, 0x7f, 1, 0x41, 0, 0x0b]);
  const exports = section(7, [
    options.missingRequest ? 3 : 4,
    ...bytes("memory"),
    2,
    0,
    ...bytes("env_alloc"),
    0,
    functionOffset,
    ...bytes("env_free"),
    0,
    functionOffset + 1,
    ...(options.missingRequest
      ? []
      : [...bytes("env_request"), 0, functionOffset + 2]),
  ]);
  const output = [
    ...(options.importKind === "function" ? [0x41, 0, 0x41, 0, 0x10, 0] : []),
    ...(options.countFrees
      ? [
        0x41,
        ...signed(BigInt(16 + options.response.length - 1)),
        0x23,
        0,
        0x3a,
        0,
        0,
      ]
      : []),
    0x42,
    ...signed(
      BigInt(options.outputPointer ?? 16) << 32n |
        BigInt(options.response.length),
    ),
  ];
  const request = options.trapFirstRequest
    ? [0x23, 0, 0x45, 0x04, 0x7e, 0x00, 0x05, ...output, 0x0b]
    : output;
  const code = section(10, [
    3,
    ...body([0x41, ...signed(1024n)]),
    ...body([0x23, 0, 0x41, 1, 0x6a, 0x24, 0]),
    ...body(request),
  ]);
  const data = section(11, [
    1,
    0,
    0x41,
    16,
    0x0b,
    ...unsigned(options.response.length),
    ...options.response,
  ]);
  return new Uint8Array([
    ...magic,
    ...types,
    ...imports,
    ...functions,
    ...memory,
    ...globals,
    ...exports,
    ...code,
    ...data,
  ]);
}
