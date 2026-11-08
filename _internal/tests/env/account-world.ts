/** Private test setup; all execution still enters the normal public Env API. */
import { assert, assertEquals } from "@std/assert";
import {
  createEngineProfile,
  currentEngine,
  Env,
  type EnvOptions,
} from "@colibri/test-tooling/env";
import { b64 } from "colibri-env-internal/engine/codec.ts";

/** Load one exact candidate profile, or the ordinary bundled default. Never skip a missing profile. */
export async function createAccountEnv(
  seed: string,
  options: Omit<EnvOptions, "seed" | "profile" | "wasm" | "backend"> = {},
): Promise<Env> {
  const directory = Deno.env.get("COLIBRI_ACCOUNT_CREATION_ARTIFACT_DIR");
  const protocol = Deno.env.get("COLIBRI_ACCOUNT_CREATION_PROTOCOL") ?? "29";
  assert(protocol === "28" || protocol === "29");
  const stem = directory + "/" +
    (protocol === "28" ? "host-28-0-2" : "host-29-0-1");
  const profile = directory
    ? createEngineProfile(
      JSON.parse(await Deno.readTextFile(stem + ".json")),
      async () => b64(await Deno.readFile(stem + ".wasm.gz")),
    )
    : currentEngine;
  assertEquals(profile.protocol, Number(protocol));
  return await Env.create({ profile, seed, ...options });
}

/** Read detached native account fields for externally observable state assertions. */
export async function nativeAccount(env: Env, address: string) {
  const entry = await env.accounts.get(address);
  assert(entry?.data.type === "account");
  return entry.data.value;
}
