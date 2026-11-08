import { NetworkSettings } from "@/env/network/settings/index.ts";
import type { NetworkSettingsValues } from "@/env/network/settings/types.ts";
import type { EngineProfile } from "@/env/engine/types.ts";

// Compile-only contracts. Never execute these calls with dummy values.
function contracts(
  values: NetworkSettingsValues,
  missing: Omit<NetworkSettingsValues, "baseReserve">,
  profile: EngineProfile,
): void {
  void NetworkSettings.fromValues(values, { profile });
  const rpc = { ...values, rpcUrl: "https://example.invalid" };
  // @ts-expect-error Variable RPC acquisition cannot enter manual construction.
  void NetworkSettings.fromValues(rpc, { profile });
  const extra = { ...values, unknown: true };
  // @ts-expect-error Exact input keys also apply to variable arguments.
  void NetworkSettings.fromValues(extra, { profile });
  const nested = {
    ...values,
    configuration: {
      ...values.configuration,
      rpcUrl: "https://example.invalid",
    },
  };
  // @ts-expect-error Complete configuration cannot hide acquisition parameters.
  void NetworkSettings.fromValues(nested, { profile });
  const options = { profile, rpcUrl: "https://example.invalid" };
  // @ts-expect-error Preparation options do not provide an alternate RPC route.
  void NetworkSettings.fromValues(values, options);
  // @ts-expect-error Manual base reserve is required, not defaulted.
  void NetworkSettings.fromValues(missing, { profile });
  // @ts-expect-error Header money values require exact bigint values.
  void NetworkSettings.fromValues({ ...values, baseFee: 100 }, { profile });
  // @ts-expect-error Semantic preparation cannot be bypassed with a public constructor.
  new NetworkSettings(Symbol(), profile, "fake", { meta: {}, blobs: [] });
  // @ts-expect-error Serialized settings use actual detached bytes.
  void NetworkSettings.fromBytes(new ArrayBuffer(1), { profile });
  void NetworkSettings.fromRpc({ rpcUrl: "https://example.invalid", profile });
  // @ts-expect-error Fetch routes require an endpoint.
  void NetworkSettings.fromMainnet({ profile });
  const mixed = { ...values, rpcUrl: "https://example.invalid", profile };
  // @ts-expect-error Variable manual inputs cannot enter any RPC route.
  void NetworkSettings.fromRpc(mixed);
  // @ts-expect-error Both named routes require the same exclusive input.
  void NetworkSettings.fromTestnet(mixed);
  const discriminator = { rpcUrl: "https://example.invalid", source: "rpc" };
  // @ts-expect-error A redundant source discriminator is not part of acquisition.
  void NetworkSettings.fromMainnet(discriminator);
}
void contracts;
