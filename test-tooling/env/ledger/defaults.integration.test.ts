/** Fresh normal RPC defaults, without installing manual planner contexts. */
import { assert, assertEquals, assertThrows } from "@std/assert";
import {
  Keypair,
  Operation,
  SorobanDataBuilder,
  TransactionBuilder,
  xdr,
} from "stellar-sdk";
import { host28Engine } from "@colibri/test-ledger-engines";
import { recordColibriTests } from "colibri-internal/tests/recorder/suite.ts";
import { nativeAccount } from "colibri-internal/tests/env/account-world.ts";
import { Env } from "@/env/env.ts";
import { b64, hex } from "@/env/engine/codec.ts";
import {
  createEngineProfile,
  currentEngine,
  type EngineManifest,
} from "@/env/engine/profiles.ts";
import { RpcModel } from "@/env/rpc/index.ts";
import * as ERROR from "@/env/rpc/error.ts";

const root = Deno.env.get("COLIBRI_CONTRACT_AUTH_ARTIFACT_ROOT");
const profiles = root
  ? await Promise.all(([[28, "28-0-2"], [29, "29-0-1"]] as const).map(
    async ([protocol, version]) => {
      const stem = `${root}/artifacts-p${protocol}/host-${version}`;
      const manifest = JSON.parse(
        await Deno.readTextFile(stem + ".json"),
      ) as EngineManifest;
      assertEquals(manifest.protocol, protocol);
      const compressed = await Deno.readFile(stem + ".wasm.gz");
      return createEngineProfile(
        manifest,
        () => Promise.resolve(b64(compressed)),
      );
    },
  ))
  : [host28Engine, currentEngine];

const { describe, it } = recordColibriTests(import.meta.url);
for (const profile of profiles) {
  describe(`Fresh native planner defaults P${profile.protocol}`, () => {
    it("uses native mixed selection, exact settlement and subsequent snapshot/fork closes without manual contexts", async () => {
      const env = await Env.create({
        profile,
        seed: "native-default-mixed-close",
      });
      const classic = await env.accounts.create({
        name: "classic",
        balanceStroops: 1_000_000_000n,
      });
      const soroban = await env.accounts.create({
        name: "soroban",
        balanceStroops: 1_000_000_000n,
      });
      const model = new RpcModel(env);
      try {
        const initial = env.inspect().config;
        assertEquals(initial.planning_origin, "local-fixture-v1");
        assertEquals(initial.envelope_auth, "enforce");
        assertEquals(initial.contract_auth, "enforce");
        assertEquals(
          initial.classic_planning_context?.maximum_operations,
          1000,
        );
        assertEquals(initial.parallel_planning_context?.maximum_stages, 4);
        const destination = Keypair.fromRawEd25519Seed(
          new Uint8Array(32).fill(191),
        ).publicKey();
        const creation = new TransactionBuilder(
          await model.server.getAccount(classic.address),
          {
            fee: "10000",
            networkPassphrase: env.networkPassphrase,
          },
        ).addOperation(
          Operation.createAccount({ destination, startingBalance: "1" }),
        ).setTimeout(0).build();
        creation.sign(classic.keypair);
        const restoration = new TransactionBuilder(
          await model.server.getAccount(soroban.address),
          {
            fee: "100100",
            networkPassphrase: env.networkPassphrase,
          },
        ).addOperation(Operation.restoreFootprint({})).setSorobanData(
          new SorobanDataBuilder().setResourceFee(100000n).build(),
        ).setTimeout(0).build();
        restoration.sign(soroban.keypair);
        const before = await Promise.all(
          [classic, soroban].map((owner) => nativeAccount(env, owner.address)),
        );
        for (const tx of [restoration, creation]) {
          assertEquals(
            (await model.server.sendTransaction(tx)).status,
            "PENDING",
          );
        }
        const pending = await model.snapshots.capture();
        const closed = await model.close();
        assert(closed.nativeLedger);
        assertEquals(closed.modelClearingBid, null);
        assertEquals(closed.nativeLedger.classicBaseFee, "100");
        assertEquals(closed.nativeLedger.sorobanBaseFee, "100");
        assertEquals(closed.included, [
          hex(creation.hash()),
          hex(restoration.hash()),
        ]);
        assertEquals(closed.remaining, []);
        assertEquals(closed.nativeLedger.rejected, []);
        let charged = 0n;
        for (const [index, tx] of [creation, restoration].entries()) {
          const result = await model.server.getTransaction(hex(tx.hash()));
          assert(result.status === "SUCCESS");
          const fee = result.resultXdr.feeCharged;
          charged += fee;
          const account = await nativeAccount(
            env,
            [classic, soroban][index].address,
          );
          assertEquals(
            account.balance,
            before[index].balance - fee - (index === 0 ? 10_000_000n : 0n),
          );
          assertEquals(account.seqNum, before[index].seqNum + 1n);
          if (index === 0) assertEquals(fee, 100n);
          else assert(fee >= 100n && fee < 100100n);
        }
        assertEquals(closed.nativeLedger.feePoolDelta, String(charged));
        assertEquals(
          (await nativeAccount(env, destination)).balance,
          10_000_000n,
        );
        const after = await model.snapshots.capture();
        await model.snapshots.restore(
          await model.snapshots.import(await model.snapshots.export(after)),
        );
        assertEquals(await model.snapshots.capture(), after);
        const child = await model.snapshots.fork();
        try {
          const next = await model.close();
          const forkNext = await child.close();
          assertEquals(forkNext, next);
          assert(next.nativeLedger);
          assertEquals(next.nativeLedger.feePoolDelta, "0");
          assertEquals(
            env.inspect().config.classic_planning_context?.ledger_sequence,
            next.ledger,
          );
          assertEquals(child.env.inspect().config, env.inspect().config);
        } finally {
          await child.dispose();
        }
        await model.snapshots.restore(pending);
        assertEquals(await model.close(), closed);
      } finally {
        await model.dispose();
      }
    });

    it("rejects a legacy count override and unsigned admission without changing strict state", async () => {
      const env = await Env.create({
        profile,
        seed: "native-default-strict-controls",
      });
      const source = await env.accounts.create({
        name: "source",
        balanceStroops: 1_000_000_000n,
      });
      assertThrows(
        () => new RpcModel(env, { maxTransactions: 1 }),
        ERROR.INVALID_CONFIGURATION,
        "legacy scripted control",
      );
      const model = new RpcModel(env);
      try {
        const before = await model.snapshots.capture();
        const tx = new TransactionBuilder(
          await model.server.getAccount(source.address),
          {
            fee: "1000",
            networkPassphrase: env.networkPassphrase,
          },
        ).addOperation(
          Operation.createAccount({
            destination: Keypair.fromRawEd25519Seed(
              new Uint8Array(32).fill(192),
            ).publicKey(),
            startingBalance: "1",
          }),
        ).setTimeout(0).build();
        assertEquals((await model.server.sendTransaction(tx)).status, "ERROR");
        assertEquals(await model.snapshots.capture(), before);
        const latest = await model.call("getLatestLedger", {});
        assert(typeof latest === "object" && latest !== null);
        assert("headerXdr" in latest && typeof latest.headerXdr === "string");
        assert("fidelity" in latest);
        assertEquals(latest.fidelity, "synthetic-model-header");
        assertEquals(
          xdr.LedgerHeader.fromXDR(latest.headerXdr, "base64").maxTxSetSize,
          1000,
        );
        const close = await model.close();
        assert(close.nativeLedger);
        assertEquals(close.included, []);
        assertEquals(close.nativeLedger.feePoolDelta, "0");
      } finally {
        await model.dispose();
      }
    });
    it("reports an explicitly selected legacy count policy without changing authentication or native defaults elsewhere", async () => {
      const env = await Env.create({ profile, seed: "explicit-legacy-header" });
      try {
        const auth = env.auth;
        await env.testing.network.configure({
          classic_planning_context: null,
          parallel_planning_context: null,
        });
        const model = new RpcModel(env, { maxTransactions: 7 });
        const before = await model.snapshots.capture();
        const latest = await model.call("getLatestLedger", {});
        assert(typeof latest === "object" && latest !== null);
        assert("headerXdr" in latest && typeof latest.headerXdr === "string");
        assert("fidelity" in latest);
        assertEquals(latest.fidelity, "synthetic-model-header");
        const header = xdr.LedgerHeader.fromXDR(latest.headerXdr, "base64");
        assertEquals(header.maxTxSetSize, 7);
        assertEquals(header.ledgerSeq, env.ledger.info().sequence);
        assertEquals(env.auth, auth);
        assertEquals(env.auth, { envelope: "enforce", contract: "enforce" });
        assertEquals(await model.snapshots.capture(), before);
        await model.snapshots.restore(before);
        assertEquals(await model.snapshots.capture(), before);
      } finally {
        await env.dispose();
      }
    });
  });
}
