import { assert, assertEquals, assertRejects } from "@std/assert";
import { currentEngine } from "@colibri/test-tooling/env";
import { host28Engine } from "@colibri/test-ledger-engines";
import { LocalSigner } from "@colibri/core/signers";
import { Keypair } from "stellar-sdk";
import { recordColibriTests } from "colibri-internal/tests/recorder/suite.ts";
import { clientScenarios } from "colibri-internal/tests/env-scenarios/clients.ts";
import { createEnvProvider } from "colibri-internal/tests/env-scenarios/env.ts";
import { runScenario } from "colibri-internal/tests/env-scenarios/harness.ts";
import type { CanonicalSetup } from "colibri-internal/tests/env-scenarios/types.ts";

const { describe, it } = recordColibriTests(import.meta.url);
const captured = JSON.parse(
  await Deno.readTextFile(
    new URL(import.meta.resolve(
      "colibri-internal/env-engine/fixtures/core-29-p29-configuration.json",
    )),
  ),
) as {
  entries: string[];
  provenance: CanonicalSetup["configuration"]["provenance"];
};

function setup(protocol: number): CanonicalSetup {
  return {
    protocol,
    networkPassphrase: "Standalone Network ; February 2017",
    ledger: { sequence: 321, timestamp: 1800000000n },
    configuration: {
      entriesXdr: captured.entries.slice(),
      provenance: {
        ...captured.provenance,
        label: "Captured setup adapter fixture",
      },
    },
    initialAccounts: [31, 32, 33].map((byte) => {
      const seed = new Uint8Array(32).fill(byte);
      seed[31] = 1;
      return {
        address: LocalSigner.fromKeypair(Keypair.fromRawEd25519Seed(seed), true)
          .publicKey(),
        balanceStroops: 100_0000000n + BigInt(byte),
        sequence: (BigInt(byte) << 32n) + 9n,
      };
    }),
  };
}

for (const profile of [currentEngine, host28Engine]) {
  describe(`Canonical setup replay seam on Env protocol ${profile.protocol}`, () => {
    it("rejects incomplete setup and exposes captured configuration only after explicit loading", async () => {
      const invalid = setup(profile.protocol);
      invalid.configuration.entriesXdr = [];
      await assertRejects(() =>
        createEnvProvider(profile, { canonicalSetup: invalid })("C01")
      );
      const provider = await createEnvProvider(profile)("C01");
      try {
        await assertRejects(
          () => provider.capturedConfiguration!(),
          Error,
          "Explicit captured configuration setup was not applied",
        );
        await provider.prepareConfigurationRead();
        const capture = await provider.capturedConfiguration!();
        assert(capture.entriesXdr.length > 0);
      } finally {
        await provider.dispose();
      }
    });
    it("runs the unchanged public C01 case with exact captured birth sequences and balances", async () => {
      const fixture = setup(profile.protocol);
      const run = await runScenario(
        "C01",
        createEnvProvider(profile, {
          canonicalSetup: fixture,
        }),
        clientScenarios.C01!,
      );
      assertEquals(run.status, "pass", run.reason);
      assertEquals(run.facts["initial-state"], {
        address: fixture.initialAccounts[0].address,
        balance: {
          bigint: fixture.initialAccounts[0].balanceStroops.toString(),
        },
        sequence: { bigint: fixture.initialAccounts[0].sequence.toString() },
      });
    });

    it("owns the setup and preserves canonical config/clock instead of applying synthetic case overrides", async () => {
      const fixture = setup(profile.protocol);
      const expected = structuredClone(fixture);
      const factory = createEnvProvider(profile, { canonicalSetup: fixture });
      fixture.ledger.sequence = 1;
      fixture.configuration.entriesXdr = [];
      fixture.initialAccounts = [];
      for (const id of ["C06", "C13"] as const) {
        const provider = await factory(id);
        try {
          const server = provider.networkConfig.rpcConnection?.server;
          assert(server);
          const ledger = await server.getLatestLedger();
          assertEquals(ledger.sequence, expected.ledger.sequence);
          assertEquals(ledger.closeTime, expected.ledger.timestamp.toString());
          assertEquals(
            ledger.headerXdr.scpValue.closeTime,
            expected.ledger.timestamp,
          );
          const before = await provider.controls!.world!.capture();
          const config = await provider.capturedConfiguration!();
          // Settings are keyed by native discriminant; their RPC input order
          // is not preserved. Compare every exact XDR byte string as a set.
          assertEquals(
            config.entriesXdr.toSorted(),
            expected.configuration.entriesXdr.toSorted(),
          );
          assertEquals(config.provenance, expected.configuration.provenance);
          const selected = await provider.prepareConfigurationRead();
          assertEquals(selected.id, "configSettingContractMaxSizeBytes");
          assertEquals(await provider.controls!.world!.capture(), before);
          const account = await provider.registerAccount({
            address: expected.initialAccounts[0].address,
            balanceStroops: 1n,
          });
          assertEquals(account, expected.initialAccounts[0]);
        } finally {
          await provider.dispose();
        }
      }
    });

    it("rejects protocol/domain mismatch and missing canonical funded accounts explicitly", async () => {
      const fixture = setup(profile.protocol);
      await assertRejects(
        createEnvProvider(profile, {
          canonicalSetup: { ...fixture, protocol: profile.protocol + 1 },
        }).bind(undefined, "C01"),
        Error,
        "protocol does not match",
      );
      await assertRejects(
        createEnvProvider(profile, {
          networkPassphrase: "foreign network",
          canonicalSetup: fixture,
        }).bind(undefined, "C01"),
        Error,
        "signature domain",
      );
      const provider = await createEnvProvider(profile, {
        canonicalSetup: fixture,
      })("C01");
      try {
        const before = await provider.controls!.world!.capture();
        await assertRejects(
          () =>
            provider.registerAccount({
              address: LocalSigner.fromKeypair(
                Keypair.fromRawEd25519Seed(new Uint8Array(32).fill(93)),
                true,
              ).publicKey(),
              balanceStroops: 100_0000000n,
            }),
          Error,
          "missing a requested funded account",
        );
        assertEquals(await provider.controls!.world!.capture(), before);
      } finally {
        await provider.dispose();
      }
    });
  });
}
