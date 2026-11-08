import { assert, assertEquals, assertRejects } from "@std/assert";
import { LedgerEntries, LocalSigner } from "@colibri/core";
import { CoreEnv } from "@colibri/test-tooling/env/core";
import { Asset, Keypair, Operation, xdr } from "stellar-sdk";
import { recordColibriTests } from "colibri-internal/tests/recorder/suite.ts";

const { describe, it } = recordColibriTests(import.meta.url);

describe("Qualified native overlay package integration", () => {
  for (const protocolVersion of [28, 29]) {
    it(`P${protocolVersion} applies signed transactions and restores exact reader state`, async () => {
      const binary = Deno.env.get("COLIBRI_CORE_BINARY");
      const manifestPath = Deno.env.get("COLIBRI_CORE_MANIFEST");
      assert(
        binary && manifestPath,
        "Explicit overlay binary and manifest required",
      );
      const manifest = JSON.parse(await Deno.readTextFile(manifestPath));
      assertEquals(manifest.testRuntime, "colibri-overlay-v1");
      const options = { binary, manifest, protocolVersion };
      const core = await CoreEnv.create(options);
      let child: CoreEnv | undefined;
      try {
        assertEquals(core.latest().protocolVersion, protocolVersion);
        assertEquals(core.capabilities.consensus, "single-validator-overlay");
        assertEquals(core.capabilities.clock, "explicit-ledger");
        assertEquals(core.capabilities.fullRpc, false);
        const signer = Keypair.fromRawEd25519Seed(new Uint8Array(32).fill(196));
        await core.createAccount(signer, "100");
        const address = LocalSigner.fromKeypair(signer, true).publicKey();
        const client = new LedgerEntries({ rpc: core.server });
        assertEquals(
          (await client.account({ accountId: address })).balance,
          1_000_000_000n,
        );
        const key = xdr.LedgerKey.account(
          new xdr.LedgerKeyAccount({
            accountId: xdr.AccountId.publicKeyTypeEd25519(
              signer.rawPublicKey(),
            ),
          }),
        );
        const before = core.latest();
        const resident = await core.readLedgerEntries([key]);
        assertEquals(resident.ledger, before);
        assertEquals(resident.entries[0]?.data.type, "account");
        await assertRejects(() => core.close(BigInt(before.closeTime)));
        assertEquals(core.latest(), before);
        const snapshot = await core.captureState();
        const frozen = JSON.stringify(snapshot);
        assertEquals(core.latest(), before);
        assertEquals(
          (await core.readLedgerEntries([key])).entries,
          resident.entries,
        );
        child = await CoreEnv.fromState(snapshot, options);
        assertEquals(child.latest().protocolVersion, protocolVersion);
        assertEquals(child.latest(), before);
        assertEquals(
          (await child.readLedgerEntries([key])).entries,
          resident.entries,
        );
        await new Promise((resolve) => setTimeout(resolve, 250));
        const stamp = BigInt(before.closeTime) + 3600n;
        const parentClose = await core.close(stamp);
        assertEquals(child.latest(), before);
        await new Promise((resolve) => setTimeout(resolve, 600));
        const childClose = await child.close(stamp);
        assertEquals(parentClose.id, childClose.id);
        assertEquals(parentClose.closeTime, String(stamp));
        const tx = core.build(signer, [Operation.payment({
          destination: core.root.publicKey(),
          asset: Asset.native(),
          amount: "1",
        })]);
        const submitted = await core.submit(tx);
        assertEquals(submitted.status, "PENDING");
        await core.close(stamp + 1n);
        assertEquals(core.transaction(submitted.hash).status, "SUCCESS");
        assertEquals(
          (await client.account({ accountId: address })).balance,
          989_999_900n,
        );
        const childClient = new LedgerEntries({ rpc: child.server });
        assertEquals(
          (await childClient.account({ accountId: address })).balance,
          1_000_000_000n,
        );
        assertEquals(JSON.stringify(snapshot), frozen);
      } finally {
        await child?.dispose();
        await core.dispose();
      }
    });
  }
});
