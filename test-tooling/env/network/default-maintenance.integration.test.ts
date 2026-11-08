/** Pinned default-resource maintenance controls, not Core bucket-eviction parity. */
import { assert, assertEquals, assertRejects } from "@std/assert";
import { recordColibriTests } from "colibri-internal/tests/recorder/suite.ts";
import { Env } from "@/env/env.ts";
import { hex } from "@/env/engine/codec.ts";
import * as ERROR from "@/env/error.ts";
import { currentEngine } from "@/env/engine/profiles.ts";
import { host28Engine } from "@colibri/test-ledger-engines";
import { Address, nativeToScVal, xdr } from "stellar-sdk";

const { describe, it } = recordColibriTests(import.meta.url);
const guest = await Deno.readFile(
  new URL(import.meta.resolve(
    "colibri-internal/env-engine/fixtures/lifecycle/contract.wasm",
  )),
);

for (const profile of [host28Engine, currentEngine]) {
  const protocol = profile.protocol;
  const options = protocol === 29 ? {} : { profile };

  describe(`Default-resource expiry maintenance P${protocol}`, () => {
    it("preserves defaults while archiving persistent and discarding temporary data with bounded key selection", async () => {
      for (const selected of [false, true]) {
        const env = await Env.create(options);
        try {
          const baseline = await env.testing.network.getConfiguration();
          assertEquals(baseline.kind, "captured");
          assertEquals(baseline.configSettingEntries.length, 19);
          const app = await env.contracts.deploy({
            code: await env.contracts.install(guest),
          });
          for (const temporary of [false, true]) {
            await env.contracts.invoke({
              contract: app.address,
              method: "put",
              args: [
                nativeToScVal(7, { type: "u32" }),
                xdr.ScVal.scvBool(temporary),
              ],
            });
          }
          const keys = [false, true].map((temporary) =>
            xdr.LedgerKey.contractData(
              new xdr.LedgerKeyContractData({
                contract: Address.fromString(app.address).toScAddress(),
                key: xdr.ScVal.scvSymbol("value"),
                durability: temporary
                  ? xdr.ContractDataDurability.temporary
                  : xdr.ContractDataDurability.persistent,
              }),
            )
          );
          const live = await env.storage.inspect(keys);
          const expiries = live.map((row) => {
            assert(row.state === "live" && row.liveUntilLedger !== undefined);
            return row.liveUntilLedger;
          });
          await env.testing.ledger.set({ sequence: Math.max(...expiries) + 1 });
          assertEquals(
            (await env.storage.inspect(keys)).map((row) => row.state),
            ["expired", "expired"],
          );
          if (selected) {
            const before = await env.snapshots.capture();
            await assertRejects(
              () => env.testing.storage.sweepExpired({ maxEntries: 0 }),
              ERROR.BridgeFailure,
              "invalid sweep bound",
            );
            assertEquals((await env.snapshots.capture()).bytes, before.bytes);
            const first = await env.testing.storage.sweepExpired({
              keys: [keys[0]],
              maxEntries: 1,
            });
            assertEquals(first.effects.length, 1);
            assertEquals(first.effects[0].kind, "archived");
            assertEquals(first.effects[0].key.toXDR(), keys[0].toXDR());
            assertEquals(
              (await env.storage.inspect(keys)).map((row) => row.state),
              ["archived", "expired"],
            );
          }
          const receipt = await env.testing.storage.sweepExpired();
          assertEquals(receipt.maintenance, "deterministic-expiry-sweep");
          assertEquals(receipt.settlement, { kind: "none" });
          assertEquals(receipt.remainingEligible, 0);
          assertEquals(receipt.basis.configFingerprint, baseline.fingerprint);
          assertEquals(
            (await env.storage.inspect(keys)).map((row) => row.state),
            ["archived", "missing"],
          );
          const discarded = receipt.effects.find((effect) =>
            hex(effect.key.toXDR()) === hex(keys[1].toXDR())
          );
          assert(discarded);
          assertEquals(discarded.kind, "discarded");
          assertEquals(discarded.afterLocation, "missing");
          assertEquals(await env.testing.network.getConfiguration(), baseline);
          assertEquals(env.inspect().config.envelope_auth, "enforce");
          assertEquals(env.inspect().config.contract_auth, "enforce");
        } finally {
          await env.dispose();
        }
      }
    });
  });
}
