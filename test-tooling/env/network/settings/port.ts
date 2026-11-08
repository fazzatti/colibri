import type { Packet } from "@/env/engine/packet.ts";

/** @internal Owned settings/world handshake; not a public transport or mutable world accessor. */
export const networkSettingsAccess: unique symbol = Symbol(
  "network settings installation",
);

/** @internal Detached request and exact native response prepared by the settings value. */
export interface SettingsInstallation {
  request: Packet;
  expected: Packet;
}
