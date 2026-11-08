import * as ERROR from "@/env/error.ts";
import { integer, textOption } from "@/env/engine/codec.ts";
import { currentEngine, validateProfile } from "@/env/engine/profiles.ts";
import { NetworkSettings } from "@/env/network/settings/index.ts";
import { networkSettingsAccess } from "@/env/network/settings/port.ts";
import type { EnvOptions } from "@/env/types.ts";

/** Validate explicit test policy before allocating an engine. @internal */
export function creationAuthorization(auth: EnvOptions["auth"]) {
  if (
    auth !== undefined &&
    (!auth || typeof auth !== "object" || Array.isArray(auth) ||
      Object.keys(auth).some((key) =>
        !["envelope", "contract"].includes(key)
      ) ||
      (auth.envelope !== undefined &&
        !["enforce", "bypass"].includes(auth.envelope)) ||
      (auth.contract !== undefined &&
        !["enforce", "bypass"].includes(auth.contract)))
  ) {
    throw new ERROR.InvalidArgument(
      "Invalid creation-time authorization policy",
    );
  }
  return Object.freeze({
    envelope: auth?.envelope ?? "enforce",
    contract: auth?.contract ?? "enforce",
  });
}

/** Resolve a prepared value and verify its selected profile without a world. */
function preparedSettings(options: EnvOptions) {
  const settings = options.settings;
  if (settings !== undefined && !(settings instanceof NetworkSettings)) {
    throw new ERROR.InvalidArgument("Expected prepared NetworkSettings");
  }
  try {
    const profile = validateProfile(
      options.profile ?? settings?.profile ?? currentEngine,
    );
    const installation = settings?.[networkSettingsAccess](profile);
    if (profile.bridgeVersion < 9) {
      throw new ERROR.EngineError(
        "Env requires bridge version 9 with canonical native account initialization",
      );
    }
    return { settings, profile, installation };
  } catch (cause) {
    if (cause instanceof ERROR.EnvError) throw cause;
    throw new ERROR.InvalidArgument("Invalid prepared settings value", cause);
  }
}

/** Normalize creation controls; protocol execution remains in the engine. @internal */
export function creationOptions(options: EnvOptions) {
  const policy = creationAuthorization(options.auth);
  if (
    options.enforceTimeout !== undefined &&
    typeof options.enforceTimeout !== "boolean"
  ) {
    throw new ERROR.InvalidArgument("enforceTimeout must be boolean");
  }
  if (options.backend !== undefined && options.backend !== "wasm") {
    throw new ERROR.Unsupported(
      "Use the optional Core provider for native ledger application",
    );
  }
  const { settings, profile, installation } = preparedSettings(options);
  const network = textOption(
    options.networkPassphrase ?? settings?.networkPassphrase ??
      "Colibri isolated test ledger",
    "networkPassphrase",
  );
  if (settings !== undefined && network !== settings.networkPassphrase) {
    throw new ERROR.InvalidArgument(
      "Explicit network passphrase differs from prepared settings",
    );
  }
  return {
    policy,
    profile,
    installation,
    network,
    enforceTimeout: options.enforceTimeout ?? false,
    seed: textOption(options.seed ?? "world", "seed"),
    maximum: integer(
      options.maxHistoryEntries ?? 1000,
      "maxHistoryEntries",
      1000000,
    ),
  };
}
