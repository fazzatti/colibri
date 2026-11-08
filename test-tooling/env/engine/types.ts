/** Exact engine tuple and integrity-pinned, lazy distribution loader. */
export interface EngineProfile {
  /** Stable catalog identifier. */ readonly id: string;
  /** Fixed protocol compiled into this engine. */ readonly protocol: number;
  /** Pinned soroban-env-host crate version. */ readonly host: string;
  /** Pinned soroban-simulation crate version. */ readonly simulation: string;
  /** Pinned stellar-xdr crate version. */ readonly xdr: string;
  /** Pinned Soroban wasmi interpreter version. */ readonly interpreter: string;
  /** Colibri binary bridge ABI version. */ readonly bridgeVersion: number;
  /** Cost-model implementation identifier; inspect network configuration for its actual inputs. */ readonly costModel:
    string;
  /** SHA-256 of decompressed WASM bytes. */ readonly sha256: string;
  /** Exact decompressed byte count. */ readonly wasmBytes: number;
  /** Load a fresh copy of the pinned engine, without downloading a floating version. */
  readonly load: () => Promise<Uint8Array>;
}
