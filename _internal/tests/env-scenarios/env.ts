import { createFixtureControls } from "colibri-internal/tests/env-scenarios/controls.ts";
import { assertEquals, assertThrows } from "@std/assert";
import { ColibriError } from "@colibri/core";
import { type EngineProfile, Env } from "@colibri/test-tooling/env";
import { xdr } from "stellar-sdk";
import type {
  AccountState,
  CanonicalSetup,
  ProviderFactory,
} from "colibri-internal/tests/env-scenarios/types.ts";

export interface EnvProviderOptions {
  networkPassphrase?: string;
  /** Replay canonical provider setup precisely rather than normalizing account sequences. */
  initialAccounts?: readonly AccountState[];
  /** Apply canonical native configuration, clock and funded account state before binding a client. */
  canonicalSetup?: CanonicalSetup;
}

export function createEnvProvider(
  profile: EngineProfile,
  options: EnvProviderOptions = {},
): ProviderFactory {
  const canonical = options.canonicalSetup === undefined
    ? undefined
    : structuredClone(options.canonicalSetup);
  return async (id) => {
    if (canonical && canonical.protocol !== profile.protocol) {
      throw new Error(
        "Canonical fixture protocol does not match the selected engine",
      );
    }
    if (
      canonical && options.networkPassphrase !== undefined &&
      options.networkPassphrase !== canonical.networkPassphrase
    ) {
      throw new Error(
        "Canonical fixture network does not match the requested signature domain",
      );
    }
    const networkPassphrase = canonical?.networkPassphrase ??
      options.networkPassphrase ??
      "Standalone Network ; February 2017";
    const env = await Env.create({
      profile,
      seed: `shared-${id}`,
      networkPassphrase,
    });
    try {
      await env.testing.ledger.set(
        canonical?.ledger ?? { sequence: 1000, timestamp: 1700000000n },
      );
      if (canonical) {
        await env.testing.network.loadConfiguration({
          configSettingEntries: canonical.configuration.entriesXdr.map((
            value,
          ) => xdr.ConfigSettingEntry.fromXdr(value, "base64")),
          provenance: canonical.configuration.provenance,
        });
      }
      // The refundable-fee case needs a genuinely nonzero event charge.
      // Canonical providers retain their own captured fee tables; the scenario
      // verifies the observed successful refundable charge before constraining it.
      if (!canonical && id === "C13") {
        await env.testing.network.configure({ event_price: 1000 });
      }
      if (
        !canonical && ["C06", "C07", "C08", "C09", "C10", "C11"].includes(id)
      ) {
        await env.testing.network.configure({
          min_ttl: 32,
          min_temp_ttl: 16,
          max_ttl: 512,
          rent_price: 100,
          persistent_rent_denominator: 10,
          temporary_rent_denominator: 10,
        });
      }
      return {
        controls: createFixtureControls(env),
        identity: {
          kind: "env",
          name: `Env-P${profile.protocol}`,
          protocol: profile.protocol,
          networkPassphrase,
          engineOrImage: profile.sha256,
        },
        networkConfig: env.networkConfig,
        async registerAccount(request) {
          const captured =
            (canonical?.initialAccounts ?? options.initialAccounts)?.find((
              entry,
            ) => entry.address === request.address);
          if (canonical && !captured) {
            throw new Error(
              "Canonical fixture is missing a requested funded account",
            );
          }
          const initial = captured ??
            { ...request, sequence: request.sequence ?? 0n };
          const fixture = await env.accounts.register(initial);
          assertEquals(fixture.account.address(), request.address);
          assertEquals("signer" in fixture, false);
          const error = assertThrows(() => fixture.account.signer());
          assertEquals(error instanceof ColibriError, true);
          const entry = await env.accounts.get(request.address);
          if (!entry || entry.data.type !== "account") {
            throw new Error("Registered account fixture is absent");
          }
          return {
            address: request.address,
            balanceStroops: entry.data.account.balance,
            sequence: entry.data.account.seqNum,
          };
        },
        async prepareConfigurationRead() {
          const fixture = canonical
            ? {
              entries: canonical.configuration.entriesXdr,
              provenance: canonical.configuration.provenance,
            }
            : JSON.parse(
              await Deno.readTextFile(
                new URL(
                  import.meta.resolve(
                    "colibri-internal/env-engine/fixtures/core-29-p29-configuration.json",
                  ),
                ),
              ),
            ) as {
              entries: string[];
              provenance: { label: string; source: string; ledger: number };
            };
          const configSettingEntries = fixture.entries.map((value) =>
            xdr.ConfigSettingEntry.fromXdr(value, "base64")
          );
          if (!canonical) {
            // Standalone Env-only setup is explicit. Paired runs already loaded
            // their canonical configuration before any client or contract.
            await env.testing.network.loadConfiguration({
              configSettingEntries,
              provenance: fixture.provenance,
            });
          }
          const selected = configSettingEntries.find((entry) =>
            entry.type === "configSettingContractMaxSizeBytes"
          );
          if (!selected) {
            throw new Error(
              "Captured configuration fixture has no contract size setting",
            );
          }
          return {
            id: "configSettingContractMaxSizeBytes",
            entryXdr: xdr.LedgerEntryData.configSetting(selected).toXdr(
              "base64",
            ),
          };
        },
        async capturedConfiguration() {
          const configuration = await env.testing.network.getConfiguration();
          if (configuration.kind !== "captured") {
            throw new Error(
              "Explicit captured configuration setup was not applied",
            );
          }
          return {
            entriesXdr: configuration.configSettingEntries.map((entry) =>
              entry.toXdr("base64")
            ),
            provenance: configuration.provenance,
          };
        },
        async simulationQuote(envelope) {
          return (await env.transactions.simulate(envelope)).quote;
        },
        dispose: () => env.dispose(),
      };
    } catch (cause) {
      await env.dispose();
      throw cause;
    }
  };
}
