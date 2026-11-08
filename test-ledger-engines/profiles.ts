import {
  createEngineProfile,
  type EngineProfile,
} from "@colibri/test-tooling/env";
import manifest from "@/engines/host-28-0-2.json" with { type: "json" };

/** Protocol28 host/simulation28.0.2, pinned to the integrity manifest in this catalog release. */
export const host28Engine: EngineProfile = createEngineProfile(
  manifest,
  async () => (await import("@/engines/host-28-0-2.ts")).gzipBase64,
);

/** Explicit supported historical entries; no implicit fallback or on-demand version download. */
export const supportedEngines: Readonly<Record<string, EngineProfile>> = Object
  .freeze({
    [host28Engine.id]: host28Engine,
  });
