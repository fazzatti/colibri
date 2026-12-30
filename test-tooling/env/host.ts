import type { InitOutput } from "@/env/generated/abi.ts";
import * as ERROR from "@/env/error.ts";
import { bindings, ledgerModule } from "@/env/wasm.ts";
import type { LedgerWasm } from "@/env/types.ts";

const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { ignoreBOM: true });
type Slice = [number, number];
type TextResult = [number, number, number, number];

/** Internal binding to the checked wasm-bindgen interface. */
export class TestkitHost {
  #exports!: InitOutput;

  private constructor() {}

  get api(): InitOutput {
    return this.#exports;
  }

  // Instance memory belongs to one environment and its forks. Use async
  // instantiation even for cached modules to support browser main threads.
  static async create(wasm?: LedgerWasm): Promise<TestkitHost> {
    const module = await ledgerModule(wasm);
    const host = new TestkitHost();
    const imports = host.imports();
    for (
      const { module: source, name, kind } of WebAssembly.Module.imports(module)
    ) {
      if (
        kind !== "function" || !Object.hasOwn(imports, source) ||
        !Object.hasOwn(imports[source], name)
      ) {
        throw new ERROR.INVALID_CONFIGURATION(
          "Unsupported Stellar Test Ledger Wasm import " + source + "." + name,
        );
      }
    }
    const instance = await WebAssembly.instantiate(module, imports);
    host.#exports = bindings(instance.exports);
    host.api.__wbindgen_start();
    return host;
  }

  imports(): WebAssembly.Imports {
    return {
      "./stellar_colibri_env_bg.js": {
        __wbg___wbindgen_throw_a69a1cfc42edeaa0: (
          offset: number,
          length: number,
        ) => {
          throw new ERROR.HOST_ERROR(this.decode(offset, length));
        },
        __wbindgen_generic_0000000000000001: (offset: number, length: number) =>
          this.decode(offset, length),
        __wbindgen_init_externref_table: () => {
          // This is an externref table. Some TypeScript libraries only type funcref.
          const refs = this.api.__wbindgen_externrefs as unknown as {
            set(index: number, value: unknown): void;
          };
          refs.set(0, undefined);
          refs.set(1024, undefined);
          refs.set(1025, null);
          refs.set(1026, true);
          refs.set(1027, false);
        },
      },
    };
  }

  // Rust owns input slices after the exported call. Re-read memory on every
  // allocation because a Wasm memory.grow invalidates previous array views.
  write(value: string | Uint8Array): Slice {
    const bytes = typeof value === "string" ? encoder.encode(value) : value;
    const start = this.api.__wbindgen_malloc(bytes.length, 1) >>> 0;
    new Uint8Array(this.api.memory.buffer, start, bytes.length).set(bytes);
    return [start, bytes.length];
  }

  private decode(offset: number, length: number): string {
    return decoder.decode(
      new Uint8Array(this.api.memory.buffer, offset >>> 0, length),
    );
  }

  check([error, failed]: Slice): void {
    if (failed) {
      const message = this.api.__wbindgen_externrefs.get(error);
      this.api.__externref_table_dealloc(error);
      throw new ERROR.HOST_ERROR(String(message));
    }
  }

  value<T>([value, error, failed]: [T, number, number]): T {
    this.check([error, failed]);
    return value;
  }

  read([offset, length]: Slice): string {
    try {
      return this.decode(offset, length);
    } finally {
      this.api.__wbindgen_free(offset, length, 1);
    }
  }

  text([offset, length, error, failed]: TextResult): string {
    this.check([error, failed]);
    return this.read([offset, length]);
  }

  optional([offset, length, error, failed]: TextResult): string | undefined {
    this.check([error, failed]);
    return offset ? this.read([offset, length]) : undefined;
  }
}
