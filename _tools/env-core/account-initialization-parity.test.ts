/** Exact Core-created native entries are the initializer oracle; no substitute operation. */
import { assert, assertEquals } from "@std/assert";
import { recordColibriTests } from "colibri-internal/tests/recorder/suite.ts";
import { currentEngine, Env } from "@colibri/test-tooling/env";
import { host28Engine } from "@colibri/test-ledger-engines";
import { CoreEnv } from "@colibri/test-tooling/env/core";
import { Address, Keypair, xdr } from "stellar-sdk";

const { describe, it } = recordColibriTests(import.meta.url);
describe("Actual Core and portable native account initialization", () => {
  for (const profile of [host28Engine, currentEngine]) {
    it(`matches every P${profile.protocol} native creation field and creation-ledger sequence`, async () => {
      const binary = Deno.env.get("COLIBRI_CORE_BINARY");
      const manifestPath = Deno.env.get("COLIBRI_CORE_MANIFEST");
      assert(
        binary && manifestPath,
        "An explicit qualified Core binary/manifest is required; no missing-profile skip",
      );
      const manifest = JSON.parse(await Deno.readTextFile(manifestPath));
      assert(
        manifest.protocols.includes(28) && manifest.protocols.includes(29),
      );
      const core = await CoreEnv.create({
        binary,
        manifest,
        protocolVersion: profile.protocol,
        testingHighLimits: true,
      });
      const env = await Env.create({
        profile,
        seed: "canonical-account-oracle",
      });
      try {
        const keypair = Keypair.fromRawEd25519Seed(
          new Uint8Array(32).fill(180 + profile.protocol),
        );
        await core.createAccount(keypair, "100");
        const accountId = Address.fromString(keypair.publicKey()).toScAddress();
        assert(accountId.type === "scAddressTypeAccount");
        const captured = await core.readLedgerEntries([
          xdr.LedgerKey.account(
            new xdr.LedgerKeyAccount({ accountId: accountId.value }),
          ),
        ]);
        const native = captured.entries[0];
        assert(native?.data.type === "account");
        assertEquals(
          native.data.value.seqNum,
          BigInt(native.lastModifiedLedgerSeq) << 32n,
        );
        const latest = core.latest();
        await env.testing.ledger.set({
          sequence: latest.sequence,
          timestamp: BigInt(latest.closeTime),
        });
        const before = env.ledger.info();
        const registered = await env.accounts.register({
          address: keypair.publicKey(),
          balanceStroops: 100_0000000n,
        });
        const actual = await env.accounts.get(registered.address);
        assert(actual);
        assertEquals(
          actual.toXDR(),
          native.toXDR(),
          "All native account and entry fields must equal actual Core creation",
        );
        assertEquals(
          env.ledger.info(),
          before,
          "Direct synthetic fixture does not close a ledger",
        );
      } finally {
        await env.dispose();
        await core.dispose();
      }
    });
  }
});
