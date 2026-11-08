import manifest from "@/env/engine/artifacts/host-29-0-1.json" with {
  type: "json",
};
import { hex, integer, sha, textOption, unb64 } from "@/env/engine/codec.ts";
import * as ERROR from "@/env/error.ts";
import type { EngineProfile } from "@/env/engine/types.ts";
import type { Packet } from "@/env/engine/wire.ts";

/** Minimal release manifest required to construct an integrity-pinned engine catalog entry. */
export interface EngineManifest {
  /** Compiled protocol. */ protocol: number;
  /** Host crate version. */ host: string;
  /** Simulation crate version. */ simulation: string;
  /** XDR crate version. */ xdr: string;
  /** Interpreter crate version. */ interpreter: string;
  /** Binary bridge ABI version. */ bridgeVersion: number;
  /** Cost-model implementation identifier; actual inputs belong to world configuration. */ costModel:
    string;
  /** Decompressed WASM SHA-256. */ sha256: string;
  /** Decompressed WASM byte count. */ byteLength: number;
}

/** Build a release-pinned catalog entry from an explicit manifest and bundled gzip payload. */
export function createEngineProfile(
  manifest: EngineManifest,
  loadCompressed: () => Promise<string>,
): EngineProfile {
  let bytes: Promise<Uint8Array> | undefined;
  const profile: EngineProfile = Object.freeze({
    id: `host-${manifest.host}`,
    protocol: manifest.protocol,
    host: manifest.host,
    simulation: manifest.simulation,
    xdr: manifest.xdr,
    interpreter: manifest.interpreter,
    bridgeVersion: manifest.bridgeVersion,
    costModel: manifest.costModel,
    sha256: manifest.sha256,
    wasmBytes: manifest.byteLength,
    load: async (): Promise<Uint8Array> => {
      bytes ??= loadCompressed().then(async (encoded) => {
        const stream = new Blob([unb64(encoded).slice().buffer]).stream()
          .pipeThrough(new DecompressionStream("gzip"));
        const result = new Uint8Array(await new Response(stream).arrayBuffer());
        verifyEngineBytes(profile, result);
        return result;
      }).catch((cause) => {
        bytes = undefined;
        throw new ERROR.EngineError("Unable to load bundled engine", cause);
      });
      return (await bytes).slice();
    },
  });
  validateProfile(profile);
  return profile;
}

/** Current engine is pinned by this package release, never downloaded as floating latest. */
export const currentEngine: EngineProfile = createEngineProfile(
  manifest,
  async () =>
    (await import("@/env/engine/artifacts/host-29-0-1.ts")).gzipBase64,
);

/** Validate and detach a caller-selected profile before retaining its values. */
export function validateProfile(profile: EngineProfile): EngineProfile {
  integer(profile.protocol, "profile.protocol", 0xffffffff);
  integer(profile.wasmBytes, "profile.wasmBytes", 64 * 1024 * 1024);
  for (
    const key of [
      "id",
      "host",
      "simulation",
      "xdr",
      "interpreter",
      "costModel",
    ] as const
  ) {
    textOption(profile[key], `profile.${key}`);
  }
  if (
    ![5, 6, 7, 8, 9].includes(profile.bridgeVersion) ||
    !/^[a-f0-9]{64}$/.test(profile.sha256) ||
    typeof profile.load !== "function"
  ) {
    throw new ERROR.EngineError(
      "Incompatible engine profile or integrity manifest",
    );
  }
  return Object.freeze({ ...profile });
}

/** Reject bytes that do not exactly match their explicit compatibility manifest. */
export function verifyEngineBytes(
  profile: EngineProfile,
  bytes: Uint8Array,
): void {
  if (
    bytes.length !== profile.wasmBytes || hex(sha(bytes)) !== profile.sha256
  ) {
    throw new ERROR.EngineError(
      "Engine length or SHA-256 differs from the selected profile",
    );
  }
}

/** Check the running host's tuple against the selected manifest before initializing a world. */
export function verifyEngineMetadata(
  profile: EngineProfile,
  packet: Packet,
): void {
  for (
    const key of [
      "protocol",
      "host",
      "simulation",
      "xdr",
      "interpreter",
      "bridgeVersion",
      "costModel",
    ] as const
  ) {
    if (packet.meta[key] !== profile[key]) {
      throw new ERROR.EngineError(
        `Running engine disagrees with profile.${key}`,
      );
    }
  }
  if (
    packet.meta.snapshotSchema !== 3 ||
    packet.meta.transactionApplication !== false ||
    packet.meta.modeledTransactionApplication !== "single-source-soroban-v1" ||
    packet.meta.envelopeAuthorization !== "rust-signatures-v1" ||
    packet.meta.authorizationContexts !== "account-prestate-v1" ||
    packet.meta.accountInitialization !== "core-initialization-v1"
  ) {
    throw new ERROR.EngineError(
      "Unsupported bridge snapshot or transaction capability declaration",
    );
  }
}
