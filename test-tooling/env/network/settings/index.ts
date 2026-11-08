/** Candidate settings value; public entrypoint/default integration remains gated. */
import { Networks, xdr } from "stellar-sdk";
import * as ERROR from "@/env/error.ts";
import { hex, integer, sha, textOption, unsigned } from "@/env/engine/codec.ts";
import {
  currentEngine,
  validateProfile,
  verifyEngineBytes,
  verifyEngineMetadata,
} from "@/env/engine/profiles.ts";
import { pack, unpack, WasmHost } from "@/env/engine/wire.ts";
import type { Packet } from "@/env/engine/packet.ts";
import type { EngineProfile } from "@/env/engine/types.ts";
import * as response from "@/env/engine/response.ts";
import { configurationProvenance } from "@/env/network/configuration.ts";
import type { CapturedConfigProvenance } from "@/env/network/types.ts";
import {
  decodeConfiguration,
  encodeConfiguration,
  exactObject,
} from "@/env/network/settings/configuration.ts";
import {
  captureRpc,
  captureView,
  checkCaptureAbort,
  decodeCapture,
  encodeCapture,
  type RpcCapture,
  validateCapture,
} from "@/env/network/settings/capture.ts";
import type {
  CompleteConfigurationValues,
  ExactSettingsInput,
  NetworkSettingsCapture,
  NetworkSettingsCaptureOptions,
  NetworkSettingsPreparation,
  NetworkSettingsValues,
  SettingsLedgerEntry,
} from "@/env/network/settings/types.ts";
import {
  networkSettingsAccess,
  type SettingsInstallation,
} from "@/env/network/settings/port.ts";
export type {
  CompleteConfigurationValues,
  NetworkSettingsCapture,
  NetworkSettingsCaptureOptions,
  NetworkSettingsPreparation,
  NetworkSettingsValues,
} from "@/env/network/settings/types.ts";

const token = Symbol("prepared network settings");
const encoder = new TextEncoder();
const profileFields = [
  "id",
  "protocol",
  "host",
  "simulation",
  "xdr",
  "interpreter",
  "bridgeVersion",
  "costModel",
  "sha256",
  "wasmBytes",
] as const;
interface Prepared {
  packet: Packet;
  row: Record<string, unknown>;
  settings: xdr.ConfigSettingEntry[];
  records: xdr.LedgerEntry[];
  provenance: CapturedConfigProvenance;
  fingerprint: string;
  protocol: number;
  baseFee: bigint;
  baseReserve: bigint;
  metadata: "captured" | "fixture";
  networkId: number[];
}
function decode(packet: Packet): Prepared {
  return response.decodeResponse(() => {
    const row = response.object(
      packet.meta.preparedSettings,
      "prepared settings",
    );
    if (row.schema !== 1 || row.pricingWindow !== "fixed-input") {
      throw new ERROR.BridgeFailure(
        "Incompatible prepared settings schema/window",
      );
    }
    const context = response.object(row.context, "settings context");
    const networkId = response.array(context.networkId, "network identity").map(
      (n) => integer(n, "network byte", 255),
    );
    if (networkId.length !== 32) {
      throw new ERROR.BridgeFailure("Invalid prepared network identity");
    }
    const settings = response.array(row.settings, "complete settings").map((
      n,
    ) => xdr.ConfigSettingEntry.fromXDR(response.blob(packet, n)));
    const records = response.array(row.ledgerEntries, "native setting records")
      .map((n) => xdr.LedgerEntry.fromXDR(response.blob(packet, n)));
    const expected = new Map(settings.map((s) => [s.type, hex(s.toXDR())]));
    if (
      settings.length !== 19 || expected.size !== 19 || records.length !== 19
    ) throw new ERROR.BridgeFailure("Incomplete prepared configuration");
    decodeConfiguration(settings);
    for (const record of records) {
      if (
        record.data.type !== "configSetting" ||
        expected.get(record.data.value.type) !== hex(record.data.value.toXDR())
      ) throw new ERROR.BridgeFailure("Native settings record mismatch");
      expected.delete(record.data.value.type);
    }
    return {
      packet,
      row,
      settings,
      records,
      networkId,
      fingerprint: response.fingerprint(row.fingerprint),
      provenance: configurationProvenance(
        row.provenance as CapturedConfigProvenance,
      ),
      protocol: integer(context.protocol, "protocol", 0xffffffff),
      baseFee: BigInt(integer(context.baseFee, "base fee", 0xffffffff)),
      baseReserve: BigInt(
        integer(context.baseReserve, "base reserve", 0xffffffff),
      ),
      metadata: response.variant(
        row.ledgerMetadata,
        ["captured", "fixture"],
        "settings record origin",
      ),
    };
  });
}
function profileOption(options: NetworkSettingsPreparation): EngineProfile {
  exactObject(options, ["profile"], "settings preparation option");
  return validateProfile(options.profile ?? currentEngine);
}
async function prepare(
  networkPassphrase: string,
  protocol: number,
  baseFee: bigint,
  baseReserve: bigint,
  provenance: CapturedConfigProvenance,
  settings: readonly Uint8Array[],
  records: readonly Uint8Array[] | undefined,
  profile: EngineProfile,
): Promise<Packet> {
  const networkId = [...sha(encoder.encode(networkPassphrase))];
  const blobs = [
    ...settings.map((b) => b.slice()),
    ...(records?.map((b) => b.slice()) ?? []),
  ];
  if (protocol !== profile.protocol) {
    throw new ERROR.InvalidArgument(
      "Settings protocol differs from the selected engine profile",
    );
  }
  const bytes = (await profile.load()).slice();
  verifyEngineBytes(profile, bytes);
  const host = await WasmHost.create(bytes);
  try {
    const metadata = host.request({ op: "metadata" });
    verifyEngineMetadata(profile, metadata);
    if (metadata.meta.networkSettingsPreparation !== "complete-stored-v1") {
      throw new ERROR.Unsupported(
        "Selected engine lacks complete native settings preparation",
      );
    }
    host.request({ op: "init" });
    let packet: Packet;
    try {
      packet = host.request({
        op: "network_settings_prepare",
        context: {
          protocol,
          networkId,
          baseFee: Number(baseFee),
          baseReserve: Number(baseReserve),
        },
        provenance,
        settings: settings.map((_, n) => n),
        ...(records === undefined
          ? {}
          : { ledgerEntries: records.map((_, n) => settings.length + n) }),
      }, blobs);
    } catch (cause) {
      throw new ERROR.InvalidArgument(
        "Rust rejected the complete network settings",
        cause,
      );
    }
    const result = decode(packet);
    if (
      result.protocol !== protocol || result.baseFee !== baseFee ||
      result.baseReserve !== baseReserve ||
      hex(Uint8Array.from(result.networkId)) !== hex(Uint8Array.from(networkId))
    ) {
      throw new ERROR.BridgeFailure(
        "Prepared settings context differs from its request",
      );
    }
    return packet;
  } finally {
    host.dispose();
  }
}

function validateSavedProfile(value: unknown, profile: EngineProfile): void {
  const descriptor = exactObject(value, profileFields, "saved profile");
  for (const key of profileFields) {
    if (descriptor[key] !== profile[key]) {
      throw new ERROR.InvalidArgument(
        "Saved settings require their exact pinned engine profile",
      );
    }
  }
}
function savedContext(value: unknown, network: string) {
  const context = exactObject(value, [
    "protocol",
    "networkId",
    "baseFee",
    "baseReserve",
  ], "saved context");
  const protocol = integer(context.protocol, "protocol", 0xffffffff);
  const baseFee = BigInt(integer(context.baseFee, "baseFee", 0xffffffff));
  const baseReserve = BigInt(
    integer(context.baseReserve, "baseReserve", 0xffffffff),
  );
  const networkId = response.array(context.networkId, "saved network identity")
    .map((n) => integer(n, "network byte", 255));
  if (
    networkId.length !== 32 ||
    hex(Uint8Array.from(networkId)) !== hex(sha(encoder.encode(network)))
  ) {
    throw new ERROR.InvalidArgument(
      "Saved settings network identity disagrees with its passphrase",
    );
  }
  return { protocol, baseFee, baseReserve };
}

/** Immutable reusable settings, semantically prepared by the selected real Rust engine. */
export class NetworkSettings {
  readonly #packet: Packet;
  readonly #profile: EngineProfile;
  readonly #capture?: RpcCapture;
  /** Fixed protocol of these values and their selected engine. */ readonly protocol:
    number;
  /** Signature domain retained separately from client connection endpoints. */ readonly networkPassphrase:
    string;
  /** Native base inclusion fee in stroops. */ readonly baseFee: bigint;
  /** Native base reserve in stroops; accounts hold balances independently. */ readonly baseReserve:
    bigint;
  /** Rust identity of profile/context/all configuration inputs, including pricing window. */ readonly fingerprint:
    string;
  /** Automatic growth-driven price evolution is outside this version. */ readonly pricingWindow:
    "fixed-input" = "fixed-input";

  /** @internal Runtime token prevents JavaScript callers from bypassing preparation. */
  private constructor(
    guard: symbol,
    profile: EngineProfile,
    networkPassphrase: string,
    packet: Packet,
    capture?: RpcCapture,
  ) {
    if (guard !== token) {
      throw new ERROR.InvalidArgument(
        "Construct network settings through their factories",
      );
    }
    const detached = {
      meta: structuredClone(packet.meta),
      blobs: packet.blobs.map((b) => b.slice()),
    };
    const value = decode(detached);
    this.#packet = detached;
    this.#profile = profile;
    this.#capture = capture === undefined
      ? undefined
      : validateCapture(capture, {
        protocol: value.protocol,
        baseFee: value.baseFee,
        baseReserve: value.baseReserve,
        settings: value.settings.map((s) => new Uint8Array(s.toXDR())),
      });
    this.protocol = value.protocol;
    this.networkPassphrase = networkPassphrase;
    this.baseFee = value.baseFee;
    this.baseReserve = value.baseReserve;
    this.fingerprint = value.fingerprint;
    Object.freeze(this);
  }

  /** Prepare complete manual inputs without RPC access, implicit defaults or JS fee rules. */
  static async fromValues<Input extends NetworkSettingsValues>(
    values: ExactSettingsInput<Input, NetworkSettingsValues> & {
      readonly configuration: ExactSettingsInput<
        Input["configuration"],
        CompleteConfigurationValues
      >;
    },
    options: NetworkSettingsPreparation = {},
  ): Promise<NetworkSettings> {
    exactObject(values, [
      "protocol",
      "networkPassphrase",
      "baseFee",
      "baseReserve",
      "configuration",
      "ledgerEntries",
      "provenance",
    ], "manual settings");
    const profile = profileOption(options);
    const protocol = integer(values.protocol, "protocol", 0xffffffff);
    const network = textOption(values.networkPassphrase, "networkPassphrase");
    const baseFee = unsigned(values.baseFee, "baseFee", 0xffffffffn);
    const baseReserve = unsigned(
      values.baseReserve,
      "baseReserve",
      0xffffffffn,
    );
    const provenance = configurationProvenance(values.provenance);
    const settings = encodeConfiguration(values.configuration);
    let records: Uint8Array[] | undefined;
    try {
      records = values.ledgerEntries?.map((e) => new Uint8Array(e.toXDR()));
    } catch (cause) {
      throw new ERROR.InvalidArgument(
        "Expected native configuration ledger records",
        cause,
      );
    }
    const packet = await prepare(
      network,
      protocol,
      baseFee,
      baseReserve,
      provenance,
      settings,
      records,
      profile,
    );
    return new NetworkSettings(token, profile, network, packet);
  }

  /** Capture current Mainnet inputs through the required RPC; does not clone its world. */
  static async fromMainnet<Input extends NetworkSettingsCaptureOptions>(
    options: ExactSettingsInput<Input, NetworkSettingsCaptureOptions>,
  ): Promise<NetworkSettings> {
    return await NetworkSettings.#fromRpc(options, Networks.PUBLIC);
  }

  /** Capture current Testnet inputs through the required RPC; verifies its identity. */
  static async fromTestnet<Input extends NetworkSettingsCaptureOptions>(
    options: ExactSettingsInput<Input, NetworkSettingsCaptureOptions>,
  ): Promise<NetworkSettings> {
    return await NetworkSettings.#fromRpc(options, Networks.TESTNET);
  }

  /** Capture a local/custom network; header, all19 settings and network identity must cohere. */
  static async fromRpc<Input extends NetworkSettingsCaptureOptions>(
    options: ExactSettingsInput<Input, NetworkSettingsCaptureOptions>,
  ): Promise<NetworkSettings> {
    return await NetworkSettings.#fromRpc(options);
  }

  static async #fromRpc(
    options: NetworkSettingsCaptureOptions,
    expectedPassphrase?: string,
  ): Promise<NetworkSettings> {
    exactObject(
      options,
      ["rpcUrl", "profile", "signal"],
      "RPC settings option",
    );
    if (
      options.signal !== undefined && !(options.signal instanceof AbortSignal)
    ) {
      throw new ERROR.InvalidArgument(
        "Expected an AbortSignal for RPC acquisition",
      );
    }
    const { signal, rpcUrl } = options;
    const profile = profileOption({ profile: options.profile });
    const source = await captureRpc(
      rpcUrl,
      profile.protocol,
      expectedPassphrase,
      signal,
    );
    checkCaptureAbort(signal);
    const packet = await prepare(
      source.networkPassphrase,
      profile.protocol,
      source.baseFee,
      source.baseReserve,
      {
        label: "Coherent RPC network settings capture",
        source: source.capture.sourceOrigin,
        ledger: captureView(source.capture).header.header.ledgerSeq,
      },
      source.settings,
      undefined,
      profile,
    );
    checkCaptureAbort(signal);
    return new NetworkSettings(
      token,
      profile,
      source.networkPassphrase,
      packet,
      source.capture,
    );
  }

  /** Exact pinned profile; save/reload never upgrades or relabels it automatically. */
  get profile(): EngineProfile {
    return this.#profile;
  }
  /** Detached named SDK values. Mutating returned vectors does not change this value. */
  get configuration(): CompleteConfigurationValues {
    return decodeConfiguration(decode(this.#packet).settings);
  }
  /** Detached full records, retaining their explicit captured or generated origin. */
  get ledgerEntries(): readonly SettingsLedgerEntry[] {
    return decode(this.#packet).records;
  }
  /** Full supplied native records versus explicit values-only fixture metadata. */
  get ledgerMetadata(): "captured" | "fixture" {
    return decode(this.#packet).metadata;
  }
  /** Detached untrusted descriptive source metadata, not a ledger proof. */
  get provenance(): CapturedConfigProvenance {
    return Object.freeze({ ...decode(this.#packet).provenance });
  }

  /** Detached exact RPC evidence, absent for manual values. No fabricated full-entry metadata. */
  get capture(): NetworkSettingsCapture | undefined {
    return this.#capture === undefined ? undefined : captureView(this.#capture);
  }

  /** @internal Exact, detached installation into a new world with the same pinned engine. */
  [networkSettingsAccess](profile: EngineProfile): SettingsInstallation {
    if (profileFields.some((key) => profile[key] !== this.#profile[key])) {
      throw new ERROR.InvalidArgument(
        "Prepared settings require their exact pinned engine profile",
      );
    }
    const value = decode(this.#packet);
    const settings = value.settings.map((s) => new Uint8Array(s.toXDR()));
    const records = value.metadata === "captured"
      ? value.records.map((e) => new Uint8Array(e.toXDR()))
      : undefined;
    return {
      request: {
        meta: {
          op: "network_settings_install",
          context: structuredClone(value.row.context),
          provenance: value.provenance,
          settings: settings.map((_, n) => n),
          ...(records === undefined
            ? {}
            : { ledgerEntries: records.map((_, n) => settings.length + n) }),
        },
        blobs: [...settings, ...(records ?? [])],
      },
      expected: {
        meta: structuredClone(this.#packet.meta),
        blobs: this.#packet.blobs.map((b) => b.slice()),
      },
    };
  }

  /** Save a bounded portable binary value; no filesystem or network is accessed. */
  toBytes(): Uint8Array {
    const profile = Object.fromEntries(
      profileFields.map((key) => [key, this.#profile[key]]),
    );
    const value = decode(this.#packet);
    const settings = value.settings.map((s) => new Uint8Array(s.toXDR()));
    const records = value.metadata === "captured"
      ? value.records.map((r) => new Uint8Array(r.toXDR()))
      : undefined;
    const capture = this.#capture === undefined
      ? undefined
      : encodeCapture(this.#capture, settings.length + (records?.length ?? 0));
    return pack({
      kind: "colibri-network-settings-v1",
      schema: 1,
      networkPassphrase: this.networkPassphrase,
      profile,
      fingerprint: this.fingerprint,
      context: structuredClone(value.row.context),
      provenance: value.provenance,
      ledgerMetadata: value.metadata,
      settings: settings.map((_, n) => n),
      ...(records === undefined
        ? {}
        : { ledgerEntries: records.map((_, n) => settings.length + n) }),
      ...(capture === undefined ? {} : { capture: capture.meta }),
    }, [...settings, ...(records ?? []), ...(capture?.blobs ?? [])]);
  }

  /** Revalidate saved values through the exact selected engine, without refetching a network. */
  static async fromBytes(
    bytes: Uint8Array,
    options: NetworkSettingsPreparation = {},
  ): Promise<NetworkSettings> {
    const profile = profileOption(options);
    if (!(bytes instanceof Uint8Array)) {
      throw new ERROR.InvalidArgument("Expected saved settings bytes");
    }
    const saved = unpack(bytes.slice());
    exactObject(saved.meta, [
      "kind",
      "schema",
      "networkPassphrase",
      "profile",
      "fingerprint",
      "context",
      "provenance",
      "ledgerMetadata",
      "settings",
      "ledgerEntries",
      "capture",
      "blobLengths",
    ], "saved settings");
    if (
      saved.meta.kind !== "colibri-network-settings-v1" ||
      saved.meta.schema !== 1
    ) throw new ERROR.InvalidArgument("Unsupported saved settings schema");
    validateSavedProfile(saved.meta.profile, profile);
    const network = textOption(
      saved.meta.networkPassphrase,
      "networkPassphrase",
    );
    const { protocol, baseFee, baseReserve } = savedContext(
      saved.meta.context,
      network,
    );
    const fingerprint = response.fingerprint(saved.meta.fingerprint);
    const provenance = configurationProvenance(
      saved.meta.provenance as CapturedConfigProvenance,
    );
    const origin = response.variant(saved.meta.ledgerMetadata, [
      "captured",
      "fixture",
    ], "saved record origin");
    if (origin === "fixture" && Object.hasOwn(saved.meta, "ledgerEntries")) {
      throw new ERROR.InvalidArgument(
        "Values-only saved settings cannot claim full native records",
      );
    }
    const settingRefs = response.array(saved.meta.settings, "saved settings");
    const recordRefs = origin === "captured"
      ? response.array(saved.meta.ledgerEntries, "saved records")
      : [];
    const capture = Object.hasOwn(saved.meta, "capture")
      ? decodeCapture(saved, saved.meta.capture)
      : undefined;
    const refs = [...settingRefs, ...recordRefs, ...(capture?.refs ?? [])];
    if (
      refs.length !== saved.blobs.length ||
      new Set(refs).size !== saved.blobs.length
    ) {
      throw new ERROR.InvalidArgument(
        "Saved settings must own every blob exactly once",
      );
    }
    const settings = settingRefs.map((n) => response.blob(saved, n).slice());
    const records = origin === "captured"
      ? recordRefs.map((n) => response.blob(saved, n).slice())
      : undefined;
    const packet = await prepare(
      network,
      protocol,
      baseFee,
      baseReserve,
      provenance,
      settings,
      records,
      profile,
    );
    const value = new NetworkSettings(
      token,
      profile,
      network,
      packet,
      capture?.capture,
    );
    if (value.fingerprint !== fingerprint) {
      throw new ERROR.InvalidArgument(
        "Saved settings identity does not match their native inputs",
      );
    }
    return value;
  }
}
