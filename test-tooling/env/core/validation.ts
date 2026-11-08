import { createHash } from "node:crypto";
import { Networks, xdr } from "stellar-sdk";
import { coreEnvelopeHash } from "@/env/core/envelope.ts";
import * as ERROR from "@/env/core/error.ts";
import type {
  CoreCheckpoint,
  CoreExecutableManifest,
  CoreReplayStep,
  CoreRpcManifest,
  CoreUpgrade,
} from "@/env/core/types.ts";

/** Compute a hex SHA-256 digest without lossy text or number conversion. */
export function digest(value: string | Uint8Array): string {
  return createHash("sha256").update(value).digest("hex");
}

/** Canonical JSON with sorted object keys, preserving array order. */
export function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value !== null && typeof value === "object") {
    const object = value as Record<string, unknown>;
    return `{${
      Object.keys(object).sort().map((key) =>
        `${JSON.stringify(key)}:${canonical(object[key])}`
      ).join(",")
    }}`;
  }
  const result = JSON.stringify(value);
  if (result === undefined) {
    throw new ERROR.INVALID_CONFIGURATION(
      "Undefined values are not JSON data.",
    );
  }
  return result;
}

/** Require a finite exact uint32. */
export function uint32(value: unknown, label: string, minimum = 1): number {
  if (
    typeof value !== "number" || !Number.isInteger(value) ||
    value < minimum || value > 0xffffffff
  ) {
    throw new ERROR.INVALID_CONFIGURATION(
      `${label} must be an exact uint32 >= ${minimum}.`,
    );
  }
  return value;
}

/** Exact uint64 decimal time; the Core HTTP parser is limited to signed int64. */
export function timestamp(value: unknown): string {
  if (typeof value !== "bigint" && typeof value !== "string") {
    throw new ERROR.INVALID_CONFIGURATION(
      "Close time must be a bigint or canonical decimal string.",
    );
  }
  const text = String(value);
  if (!/^(0|[1-9][0-9]*)$/.test(text) || BigInt(text) > 0x7fffffffffffffffn) {
    throw new ERROR.INVALID_CONFIGURATION(
      "Close time is outside Core's signed 64-bit Unix seconds range.",
    );
  }
  return text;
}

/** Validate only locally isolated test-network passphrases. */
export function isolatedNetwork(value: unknown): string {
  if (
    typeof value !== "string" || value.length < 1 || value.length > 1024 ||
    Array.from(value).some((character) =>
      character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127
    ) ||
    (Object.values(Networks) as string[]).includes(value)
  ) {
    throw new ERROR.INVALID_CONFIGURATION(
      "Use a nonempty isolated network passphrase, not a public Stellar network.",
    );
  }
  return value;
}

/** Defensively copy and validate executable identity before any process can start. */
export function validateManifest(
  value: CoreExecutableManifest,
): CoreExecutableManifest {
  if (
    !value || value.schema !== 1 || typeof value.version !== "string" ||
    !/^v[0-9]+\.[0-9]+\.[0-9]+(?:[-+][a-zA-Z0-9.-]+)?$/.test(value.version) ||
    !/^[a-f0-9]{64}$/.test(value.sha256) ||
    !["darwin", "linux"].includes(value.platform) ||
    !["arm64", "x64"].includes(value.architecture) ||
    !Array.isArray(value.protocols) || value.protocols.length === 0 ||
    new Set(value.protocols).size !== value.protocols.length
  ) {
    throw new ERROR.INVALID_CONFIGURATION(
      "Malformed Core executable manifest.",
    );
  }
  if (
    value.testRuntime !== undefined &&
    value.testRuntime !== "colibri-standalone-v1" &&
    value.testRuntime !== "colibri-overlay-v1"
  ) {
    throw new ERROR.INVALID_CONFIGURATION(
      "Unknown Core test runtime extension.",
    );
  }
  validateProvenance(value.provenance);
  validateLibraries(value.libraries);
  value.protocols.forEach((protocol) => uint32(protocol, "protocol"));
  return structuredClone(value);
}

/** Validate and detach an explicitly qualified upstream RPC identity. */
export function validateRpcManifest(value: CoreRpcManifest): CoreRpcManifest {
  if (
    !value || value.schema !== 1 || typeof value.version !== "string" ||
    !/^stellar-rpc [0-9]+\.[0-9]+\.[0-9]+[^\r\n]*$/.test(value.version) ||
    !/^[a-f0-9]{64}$/.test(value.sha256) ||
    !["darwin", "linux"].includes(value.platform) ||
    !["arm64", "x64"].includes(value.architecture) ||
    !Array.isArray(value.protocols) || value.protocols.length === 0 ||
    new Set(value.protocols).size !== value.protocols.length
  ) throw new ERROR.INVALID_CONFIGURATION("Malformed RPC executable manifest.");
  validateRpcProvenance(value.provenance);
  value.protocols.forEach((protocol) => uint32(protocol, "RPC protocol"));
  return structuredClone(value);
}

function validateRpcProvenance(value: CoreRpcManifest["provenance"]): void {
  if (
    value?.repository !== "https://github.com/stellar/stellar-rpc" ||
    typeof value.revision !== "string" || !value.revision ||
    typeof value.qualification !== "string" || !value.qualification
  ) throw new ERROR.INVALID_CONFIGURATION("Malformed RPC executable manifest.");
}

function validateLibraries(value: CoreExecutableManifest["libraries"]): void {
  if (value === undefined) return;
  if (!Array.isArray(value) || value.length === 0 || value.length > 16) {
    throw new ERROR.INVALID_CONFIGURATION(
      "Native libraries require 1 to 16 pinned files.",
    );
  }
  const names = new Set<string>();
  for (const library of value) {
    if (
      !library || typeof library.name !== "string" ||
      library.name.length > 128 ||
      !/^lib[a-zA-Z0-9_+.-]+(?:\.so(?:\.[0-9]+)*|\.dylib)$/.test(
        library.name,
      ) ||
      !/^[a-f0-9]{64}$/.test(library.sha256) || names.has(library.name)
    ) {
      throw new ERROR.INVALID_CONFIGURATION(
        "Invalid or duplicate native library identity.",
      );
    }
    names.add(library.name);
  }
}

function validateProvenance(value: CoreExecutableManifest["provenance"]): void {
  if (
    value?.repository !==
      "https://github.com/stellar/stellar-core" ||
    typeof value.revision !== "string" ||
    value.revision.length === 0 ||
    typeof value.qualification !== "string" ||
    value.qualification.length === 0
  ) {
    throw new ERROR.INVALID_CONFIGURATION(
      "Malformed Core executable manifest.",
    );
  }
}

/** Validate a patch without accepting arbitrary administrative command parameters. */
export function validateUpgrade(value: CoreUpgrade): CoreUpgrade {
  const allowed = [
    "protocolVersion",
    "baseFee",
    "baseReserve",
    "maxTxSetSize",
    "maxSorobanTxSetSize",
    "configUpgradeSetKey",
  ];
  if (
    !value || typeof value !== "object" || Array.isArray(value) ||
    Object.keys(value).length === 0
  ) {
    throw new ERROR.INVALID_CONFIGURATION(
      "Supply at least one Core upgrade field.",
    );
  }
  for (const [key, item] of Object.entries(value)) {
    if (!allowed.includes(key)) {
      throw new ERROR.INVALID_CONFIGURATION(
        `Unknown Core upgrade field ${key}.`,
      );
    }
    if (key === "configUpgradeSetKey") {
      validateConfigUpgradeKey(item);
    } else {
      uint32(item, key, key.startsWith("max") ? 0 : 1);
    }
  }
  return structuredClone(value);
}

function validateConfigUpgradeKey(value: unknown): void {
  try {
    if (
      typeof value !== "string" || value.length !== 88 ||
      xdr.ConfigUpgradeSetKey.fromXDR(value, "base64").toXdr("base64") !== value
    ) {
      throw new ERROR.INVALID_CONFIGURATION(
        "Expected canonical base64 for a 64-byte upgrade key.",
      );
    }
  } catch (cause) {
    throw new ERROR.INVALID_CONFIGURATION(
      "Malformed Core configuration upgrade key.",
      cause,
    );
  }
}

function validateCheckpointIntegrity(copy: CoreCheckpoint): void {
  const { checksum, ...body } = copy;
  const keys = [
    "schema",
    "manifest",
    "rpcManifest",
    "testingHighLimits",
    "emitClassicEvents",
    "networkPassphrase",
    "initialProtocol",
    "firstCloseTime",
    "transcript",
    "ledgerHash",
    "checksum",
  ];
  if (
    Object.keys(copy).some((key) => !keys.includes(key)) ||
    copy.schema !== "colibri.core.replay/1" ||
    !/^[a-f0-9]{64}$/.test(checksum) || digest(canonical(body)) !== checksum
  ) {
    throw new ERROR.INVALID_CONFIGURATION(
      "Checkpoint schema or checksum does not match.",
    );
  }
}

function validateCheckpointHeader(copy: CoreCheckpoint): void {
  validateCheckpointIntegrity(copy);
  if (copy.testingHighLimits !== undefined && copy.testingHighLimits !== true) {
    throw new ERROR.INVALID_CONFIGURATION(
      "Invalid checkpoint test-limit policy.",
    );
  }
  if (
    copy.emitClassicEvents !== undefined &&
    typeof copy.emitClassicEvents !== "boolean"
  ) {
    throw new ERROR.INVALID_CONFIGURATION(
      "Invalid checkpoint Classic-event policy.",
    );
  }
  validateManifest(copy.manifest);
  if (copy.rpcManifest !== undefined) {
    validateRpcManifest(copy.rpcManifest);
    if (
      !copy.rpcManifest.protocols.includes(copy.initialProtocol) ||
      copy.manifest.testRuntime !== "colibri-overlay-v1"
    ) {
      throw new ERROR.INVALID_CONFIGURATION(
        "Checkpoint RPC requires a qualified overlay protocol.",
      );
    }
  }
  isolatedNetwork(copy.networkPassphrase);
  uint32(copy.initialProtocol, "initialProtocol");
  if (!copy.manifest.protocols.includes(copy.initialProtocol)) {
    throw new ERROR.INVALID_CONFIGURATION(
      "Checkpoint protocol is not in its manifest.",
    );
  }
  timestamp(copy.firstCloseTime);
  if (
    !/^[a-f0-9]{64}$/.test(copy.ledgerHash) ||
    !Array.isArray(copy.transcript) || copy.transcript.length > 100000
  ) {
    throw new ERROR.INVALID_CONFIGURATION(
      "Invalid checkpoint ledger hash or transcript size.",
    );
  }
}

function validateReplayStep(
  step: CoreReplayStep,
  copy: CoreCheckpoint,
  time: bigint,
): bigint {
  if (!step || typeof step !== "object") {
    throw new ERROR.INVALID_CONFIGURATION("Invalid checkpoint step.");
  }
  const stepKeys = Object.keys(step).sort().join(",");
  switch (step.kind) {
    case "submit":
      if (
        stepKeys !== "envelopeXdr,kind,status" ||
        !["PENDING", "DUPLICATE", "ERROR", "TRY_AGAIN_LATER", "FILTERED"]
          .includes(step.status)
      ) throw new ERROR.INVALID_CONFIGURATION("Invalid submit step.");
      coreEnvelopeHash(step.envelopeXdr, copy.networkPassphrase);
      break;
    case "close":
      if (stepKeys !== "closeTime,kind") {
        throw new ERROR.INVALID_CONFIGURATION("Invalid close step.");
      }
      if (BigInt(timestamp(step.closeTime)) <= time) {
        throw new ERROR.INVALID_CONFIGURATION(
          "Checkpoint close times must strictly advance.",
        );
      }
      time = BigInt(step.closeTime);
      break;
    case "upgrade":
      if (stepKeys !== "kind,patch") {
        throw new ERROR.INVALID_CONFIGURATION("Invalid upgrade step.");
      }
      validateUpgrade(step.patch);
      if (
        step.patch.protocolVersion !== undefined &&
        (!copy.manifest.protocols.includes(step.patch.protocolVersion) ||
          (copy.rpcManifest !== undefined &&
            !copy.rpcManifest.protocols.includes(step.patch.protocolVersion)))
      ) {
        throw new ERROR.INVALID_CONFIGURATION(
          "Checkpoint upgrade protocol is not in every executable manifest.",
        );
      }
      break;
    default:
      throw new ERROR.INVALID_CONFIGURATION(
        "Unsupported replay operation.",
      );
  }
  return time;
}

/** Validate and copy a checkpoint before launching a replay process. */
export function validateCheckpoint(value: unknown): CoreCheckpoint {
  try {
    if (value === null || typeof value !== "object") {
      throw new ERROR.INVALID_CONFIGURATION("Checkpoint must be an object.");
    }
    const copy = structuredClone(value) as CoreCheckpoint;
    validateCheckpointHeader(copy);
    let time = BigInt(copy.firstCloseTime);
    for (const step of copy.transcript) {
      time = validateReplayStep(step, copy, time);
    }
    return copy;
  } catch (cause) {
    throw new ERROR.INVALID_CHECKPOINT(
      "Invalid Core replay checkpoint.",
      cause,
    );
  }
}
