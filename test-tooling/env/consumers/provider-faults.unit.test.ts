import { assertEquals, assertRejects } from "@std/assert";
import { stub } from "@std/testing/mock";
import { currentEngine, Env } from "@colibri/test-tooling/env";
import { Keypair } from "stellar-sdk";
import { recordColibriTests } from "colibri-internal/tests/recorder/suite.ts";
import { createEnvProvider } from "colibri-internal/tests/env-scenarios/env.ts";
import type { Ed25519PublicKey } from "@colibri/core";

const { describe, it } = recordColibriTests(import.meta.url);
describe("Shared Env provider rejects inconsistent boundary responses", () => {
  it("cannot report account registration as successful when its read boundary loses the account", async () => {
    const env = await Env.create({ seed: "provider-read-fault" });
    using _create = stub(Env, "create", () => Promise.resolve(env));
    const provider = await createEnvProvider(currentEngine)("C01");
    try {
      const address = Keypair.fromRawEd25519Seed(new Uint8Array(32).fill(181))
        .publicKey() as Ed25519PublicKey;
      // Deliberately inconsistent public read response. The harness must reject
      // it rather than certify a provider that silently lost a registered account.
      {
        using _get = stub(
          env.accounts,
          "get",
          () => Promise.resolve(undefined),
        );
        await assertRejects(
          () => provider.registerAccount({ address, balanceStroops: 123n }),
          Error,
          "Registered account fixture is absent",
        );
      }
      const stored = await env.accounts.get(address);
      assertEquals(stored?.data.type, "account");
    } finally {
      await provider.dispose();
    }
  });

  it("cannot certify a missing size setting when a faulty loader acknowledges incomplete input", async () => {
    const env = await Env.create({ seed: "provider-config-fault" });
    using _create = stub(Env, "create", () => Promise.resolve(env));
    const provider = await createEnvProvider(currentEngine)("C01");
    try {
      const before = await env.snapshots.capture();
      const configuration = await env.testing.network.getConfiguration();
      // Both public boundaries are controlled: malformed fixture data and a
      // loader that falsely acknowledges it. Real loading rejects it earlier.
      using _file = stub(
        Deno,
        "readTextFile",
        () => Promise.resolve(JSON.stringify({ entries: [], provenance: {} })),
      );
      using _load = stub(
        env.testing.network,
        "loadConfiguration",
        () => Promise.resolve(configuration),
      );
      await assertRejects(
        () => provider.prepareConfigurationRead(),
        Error,
        "Captured configuration fixture has no contract size setting",
      );
      assertEquals((await env.snapshots.capture()).bytes, before.bytes);
    } finally {
      await provider.dispose();
    }
  });
});
