/** Separate queued sources retain their exact state when one native-authorized slot is replaced. */
import { assert, assertEquals } from "@std/assert";
import { Account, Operation, TransactionBuilder } from "stellar-sdk";
import { recordColibriTests } from "colibri-internal/tests/recorder/suite.ts";
import { Env } from "@/env/env.ts";
import { RpcModel } from "@/env/rpc/index.ts";
import { b64, hex } from "@/env/engine/codec.ts";
import {
  createEngineProfile,
  type EngineManifest,
} from "@/env/engine/profiles.ts";
const { describe, it } = recordColibriTests(import.meta.url);
const root = Deno.env.get("COLIBRI_CONTRACT_AUTH_ARTIFACT_ROOT");
assert(root, "Qualified private engines required");
for (const [protocol, version] of [[28, "28-0-2"], [29, "29-0-1"]] as const) {
  const stem = `${root}/artifacts-p${protocol}/host-${version}`;
  const profile = createEngineProfile(
    JSON.parse(await Deno.readTextFile(stem + ".json")) as EngineManifest,
    async () => b64(await Deno.readFile(stem + ".wasm.gz")),
  );
  describe(`Independent replacement source P${protocol}`, () => {
    it("replaces one source while preserving another pending record and charging each only once", async () => {
      await Env.use({
        profile,
        enforceTimeout: false,
        seed: "separate pending sources; no new Core comparison",
      }, async (env) => {
        const owner = await env.accounts.create({
          name: "owner",
          balanceStroops: 1_000_000_000n,
        });
        const other = await env.accounts.create({
          name: "other",
          balanceStroops: 1_000_000_000n,
        });
        const entry = await env.accounts.get(owner.address),
          second = await env.accounts.get(other.address);
        assert(
          entry?.data.type === "account" && second?.data.type === "account",
        );
        const model = new RpcModel(env, { autoClose: false });
        const build = (address: string, sequence: bigint, domain: string) =>
          new TransactionBuilder(new Account(address, sequence.toString()), {
            fee: "100",
            networkPassphrase: env.networkPassphrase,
          }).addOperation(Operation.setOptions({ homeDomain: domain }))
            .setTimeout(0).build();
        const original = build(
          owner.address,
          entry.data.value.seqNum,
          "first.pending",
        );
        original.sign(owner.keypair);
        const background = build(
          other.address,
          second.data.value.seqNum,
          "second.pending",
        );
        background.sign(other.keypair);
        assertEquals(
          (await model.server.sendTransaction(original)).status,
          "PENDING",
        );
        assertEquals(
          (await model.server.sendTransaction(background)).status,
          "PENDING",
        );
        const retained = await model.snapshots.capture();
        assertEquals(retained.pending.length, 2);
        const wrapper = TransactionBuilder.buildFeeBumpTransaction(
          owner.keypair,
          "1000",
          original,
          env.networkPassphrase,
        );
        wrapper.sign(owner.keypair);
        assertEquals(
          (await model.server.sendTransaction(wrapper)).status,
          "PENDING",
        );
        const replaced = await model.snapshots.capture();
        assertEquals(replaced.pending.length, 2);
        assertEquals(
          replaced.pending.find((row) => row.source === other.address),
          retained.pending.find((row) => row.source === other.address),
        );
        assertEquals(
          (await env.accounts.get(owner.address))?.toXDR(),
          entry.toXDR(),
        );
        assertEquals(
          (await env.accounts.get(other.address))?.toXDR(),
          second.toXDR(),
        );
        await model.snapshots.restore(
          await model.snapshots.import(await model.snapshots.export(replaced)),
        );
        const closed = await model.close();
        assertEquals(closed.included, [
          hex(wrapper.hash()),
          hex(background.hash()),
        ]);
        assertEquals(
          (await model.server.getTransaction(hex(original.hash()))).status,
          "NOT_FOUND",
        );
        const paid = await env.accounts.get(owner.address),
          otherPaid = await env.accounts.get(other.address);
        assert(
          paid?.data.type === "account" && otherPaid?.data.type === "account",
        );
        assertEquals(paid.data.value.balance, entry.data.value.balance - 200n);
        assertEquals(
          otherPaid.data.value.balance,
          second.data.value.balance - 100n,
        );
        assertEquals(paid.data.value.seqNum, entry.data.value.seqNum + 1n);
        assertEquals(
          otherPaid.data.value.seqNum,
          second.data.value.seqNum + 1n,
        );
        const final = await model.snapshots.capture();
        assertEquals(final.ledgers[0].transactions.length, 2);
        for (const tx of [wrapper, background]) {
          assertEquals(
            (await model.server.sendTransaction(tx)).status,
            "DUPLICATE",
          );
        }
        assertEquals(await model.snapshots.capture(), final);
      });
    });
  });
}
