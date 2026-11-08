/** Explicit Soroban operation sources retain independent envelope and host roles. */
import { assert, assertEquals } from "@std/assert";
import { recordColibriTests } from "colibri-internal/tests/recorder/suite.ts";
import {
  Account,
  Address,
  Contract,
  nativeToScVal,
  Operation,
  SorobanDataBuilder,
  TransactionBuilder,
  type xdr,
} from "stellar-sdk";
import { Env } from "@/env/env.ts";
import { b64 } from "@/env/engine/codec.ts";
import {
  createEngineProfile,
  type EngineManifest,
} from "@/env/engine/profiles.ts";

const { describe, it } = recordColibriTests(import.meta.url);
const privateRoot = Deno.env.get("COLIBRI_CONTRACT_AUTH_ARTIFACT_ROOT");
assert(privateRoot, "This regression requires the verified private engines");
const guest = await Deno.readFile(
  new URL(
    import.meta.resolve("colibri-internal/env-engine/fixtures/contract.wasm"),
  ),
);
const profiles = await Promise.all(
  ([[28, "28.0.2"], [29, "29.0.1"]] as const).map(
    async ([protocol, version]) => {
      const stem = `${privateRoot}/artifacts-p${protocol}/host-${
        version.replaceAll(".", "-")
      }`;
      const manifest = JSON.parse(await Deno.readTextFile(`${stem}.json`)) as
        & EngineManifest
        & { contractAuthPolicy?: string };
      assertEquals(manifest.protocol, protocol);
      assertEquals(manifest.contractAuthPolicy, "explicit-policy-v1");
      const compressed = await Deno.readFile(`${stem}.wasm.gz`);
      return createEngineProfile(
        manifest,
        () => Promise.resolve(b64(compressed)),
      );
    },
  ),
);
const address = (value: string) => Address.fromString(value).toScVal();
const u = (value: number) => nativeToScVal(value, { type: "u32" });

for (const profile of profiles) {
  describe(`Explicit Soroban operation source on protocol ${profile.protocol}`, () => {
    for (const distinct of [false, true]) {
      it(`${distinct ? "distinct" : "same"} source retains the transaction and host roles`, async () => {
        const env = await Env.create({ profile });
        try {
          assertEquals(env.auth, { envelope: "enforce", contract: "enforce" });
          const payer = await env.accounts.create({
            balanceStroops: 1000_0000000n,
          });
          const actor = distinct
            ? await env.accounts.create({ balanceStroops: 1000_0000000n })
            : payer;
          const app = await env.contracts.deploy({
            code: await env.contracts.install(guest),
          });
          await env.contracts.invoke({
            contract: app.address,
            method: "init_admin",
            args: [address(actor.address)],
          });
          const requested = new Contract(app.address).call(
            "admin_put",
            address(actor.address),
            u(31),
          );
          assert(requested.body.type === "invokeHostFunction");
          const hostFunction = requested.body.value.hostFunction;
          const operation = (auth: xdr.SorobanAuthorizationEntry[]) =>
            Operation.invokeHostFunction({
              func: hostFunction,
              auth,
              source: actor.address,
            });
          const build = async (op: xdr.Operation) => {
            const entry = await env.accounts.get(payer.address);
            assert(entry?.data.type === "account");
            return new TransactionBuilder(
              new Account(payer.address, entry.data.value.seqNum.toString()),
              { networkPassphrase: env.networkPassphrase, fee: "100" },
            ).addOperation(op).setTimeout(30);
          };
          const simulated = await env.transactions.simulate(
            (await build(operation([]))).build().toEnvelope(),
          );
          assertEquals(simulated.auth.length, 1);
          assertEquals(
            simulated.auth[0].credentials.type,
            "sorobanCredentialsSourceAccount",
          );
          const resources = simulated.transactionData.resources;
          const data = new SorobanDataBuilder(simulated.transactionData)
            .setResources(
              Math.max(resources.instructions, 25_000_000),
              resources.diskReadBytes,
              resources.writeBytes,
            )
            .setResourceFee((simulated.resourceFee + 1_000_000n).toString())
            .build();
          const transaction = async () =>
            (await build(operation([...simulated.auth]))).setSorobanData(data)
              .build();

          if (distinct) {
            for (
              const [key, failure] of [
                [actor.keypair, "txBadAuth"],
                [payer.keypair, "opBadAuth"],
              ] as const
            ) {
              const before = await env.snapshots.capture();
              const tx = await transaction();
              tx.sign(key);
              const receipt = await env.transactions.apply(tx.toEnvelope());
              assertEquals(receipt.phase, "rejected");
              const result = receipt.transactionResult.result;
              if (failure === "opBadAuth") {
                assertEquals(result.type, "txFailed");
                assert(result.type === "txFailed");
                assertEquals(result.value.length, 1);
                assertEquals(result.value[0].type, "opBadAuth");
              } else {
                assertEquals(result.type, failure);
              }
              assertEquals((await env.snapshots.capture()).bytes, before.bytes);
            }
          }

          const payerBefore = await env.accounts.get(payer.address);
          const actorBefore = await env.accounts.get(actor.address);
          assert(payerBefore?.data.type === "account");
          assert(actorBefore?.data.type === "account");
          const tx = await transaction();
          tx.sign(payer.keypair, ...(distinct ? [actor.keypair] : []));
          const envelope = tx.toEnvelope();
          assert(envelope.type === "envelopeTypeTx");
          assert(envelope.value.tx.operations[0].sourceAccount !== null);
          const receipt = await env.transactions.apply(envelope);
          assert(receipt.phase === "applied");
          assertEquals(receipt.success, true);
          assertEquals(
            receipt.auth.map((entry) => entry.toXDR()),
            simulated.auth.map((entry) => entry.toXDR()),
          );
          const payerAfter = await env.accounts.get(payer.address);
          assert(payerAfter?.data.type === "account");
          assertEquals(
            payerAfter.data.value.seqNum,
            payerBefore.data.value.seqNum + 1n,
          );
          assertEquals(
            payerAfter.data.value.balance,
            payerBefore.data.value.balance - receipt.fees.charged,
          );
          if (distinct) {
            assertEquals(
              (await env.accounts.get(actor.address))?.toXDR(),
              actorBefore.toXDR(),
            );
          }
          assertEquals(
            (await env.contracts.simulate({
              contract: app.address,
              method: "get",
            })).value,
            31,
          );
        } finally {
          await env.dispose();
        }
      });
    }
  });
}
