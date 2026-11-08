/** Exact raw Wasm boundary inputs; optimizing these would remove the tested structure. */
export interface StructuralWasmCase {
  name: string;
  parameters?: number;
  results?: number;
  tables?: number;
  elements?: number;
  memories?: number;
  pages?: number;
  recursion?: number;
  locals?: number;
  mustSucceed?: boolean;
  mustFail?: boolean;
}

export const structuralWasmCases: readonly StructuralWasmCase[] = [
  ...[0, 31, 32, 33].map((n) => ({
    name: `parameters-${n}`,
    parameters: n,
    mustSucceed: n <= 32,
    mustFail: n > 32,
  })),
  ...[2, 32, 33].map((n) => ({
    name: `results-${n}`,
    results: n,
    mustFail: true,
  })),
  ...[0, 999, 1000, 1001].map((n) => ({
    name: `table-elements-${n}`,
    tables: 1,
    elements: n,
    mustSucceed: n <= 1000,
    mustFail: n > 1000,
  })),
  { name: "tables-2", tables: 2, mustFail: true },
  { name: "memories-1", memories: 1, pages: 1, mustSucceed: true },
  { name: "memories-2", memories: 2, pages: 1, mustFail: true },
  ...[639, 640, 641].map((n) => ({
    name: `initial-memory-pages-${n}`,
    memories: 1,
    pages: n,
    mustFail: n >= 640,
  })),
  ...[0, 1021, 1022, 1023, 1024].map((n) => ({
    name: `interpreter-recursion-${n}`,
    recursion: n,
    mustSucceed: n === 0,
  })),
  ...[0, 250, 253, 254, 255, 256].map((n) => ({
    name: `value-stack-depth-${n}`,
    recursion: n,
    locals: 512,
    mustSucceed: n === 0,
  })),
];

function unsigned(value: number): number[] {
  if (!Number.isSafeInteger(value) || value < 0 || value > 0xffff_ffff) {
    throw new RangeError("Wasm fixture integer is outside UInt32");
  }
  const bytes: number[] = [];
  do {
    const digit = value & 127;
    value = Math.floor(value / 128);
    bytes.push(digit | (value ? 128 : 0));
  } while (value);
  return bytes;
}
function signedPositive(value: number): number[] {
  const bytes = unsigned(value);
  if (bytes[bytes.length - 1] & 64) {
    bytes[bytes.length - 1] |= 128;
    bytes.push(0);
  }
  return bytes;
}
function vector(values: number[][]): number[] {
  return [...unsigned(values.length), ...values.flat()];
}
function text(value: string): number[] {
  const bytes = [...new TextEncoder().encode(value)];
  return [...unsigned(bytes.length), ...bytes];
}
function section(id: number, payload: number[]): number[] {
  return [id, ...unsigned(payload.length), ...payload];
}
function body(locals: number[], instructions: number[]): number[] {
  const bytes = [...locals, ...instructions, 0x0b];
  return [...unsigned(bytes.length), ...bytes];
}

/** Build an MVP module with real functions and copied, pinned SDK environment metadata. */
export function structuralWasm(
  plan: StructuralWasmCase,
  environmentMetadata: Uint8Array,
): Uint8Array<ArrayBuffer> {
  const recursive = plan.recursion !== undefined;
  const arity = plan.parameters ?? 0;
  const results = plan.results ?? 1;
  const types = recursive ? [[0x60, 0, 1, 0x7e], [0x60, 1, 0x7f, 1, 0x7e]] : [[
    0x60,
    ...unsigned(arity),
    ...Array(arity).fill(0x7e),
    ...unsigned(results),
    ...Array(results).fill(0x7e),
  ]];
  const exports = [[...text("run"), 0, 0]];
  if (plan.memories) exports.push([...text("memory"), 2, 0]);
  const bodies = recursive
    ? [
      body([0], [0x41, ...signedPositive(plan.recursion!), 0x10, 1]),
      body(
        plan.locals ? [1, ...unsigned(plan.locals), 0x7e] : [0],
        [
          0x20,
          0,
          0x45,
          0x04,
          0x7e,
          0x42,
          2,
          0x05,
          0x20,
          0,
          0x41,
          1,
          0x6b,
          0x10,
          1,
          0x0b,
        ],
      ),
    ]
    : [body([0], Array.from({ length: results }, () => [0x42, 2]).flat())];
  return new Uint8Array([
    0,
    97,
    115,
    109,
    1,
    0,
    0,
    0,
    ...section(0, [...text("contractenvmetav0"), ...environmentMetadata]),
    ...section(1, vector(types)),
    ...section(3, vector(recursive ? [[0], [1]] : [[0]])),
    ...(plan.tables
      ? section(
        4,
        vector(
          Array.from(
            { length: plan.tables },
            () => [0x70, 0, ...unsigned(plan.elements ?? 0)],
          ),
        ),
      )
      : []),
    ...(plan.memories
      ? section(
        5,
        vector(
          Array.from(
            { length: plan.memories },
            () => [0, ...unsigned(plan.pages ?? 0)],
          ),
        ),
      )
      : []),
    ...section(7, vector(exports)),
    ...section(10, vector(bodies)),
  ]);
}
