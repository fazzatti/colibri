import {
  assert,
  assertEquals,
  assertRejects,
  assertStrictEquals,
  assertThrows,
} from "@std/assert";
import { stub } from "@std/testing/mock";
import { Address, nativeToScVal, xdr } from "stellar-sdk";
import { recordColibriTests } from "colibri-internal/tests/recorder/suite.ts";
import { HostEnv } from "@/env/world/host-env.ts";
import * as ERROR from "@/env/error.ts";
import { createEngineProfile, currentEngine } from "@/env/engine/profiles.ts";
import { b64 } from "@/env/engine/codec.ts";
import type { EnvOptions } from "@/env/types.ts";

const { describe, it } = recordColibriTests(import.meta.url);
async function selectedProfile() {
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
  return profile;
}
let profile: ReturnType<typeof selectedProfile> | undefined;
async function createRawHost(
  options: Pick<EnvOptions, "seed" | "maxHistoryEntries">,
) {
  profile ??= selectedProfile();
  const env = await HostEnv.create({ ...options, profile: await profile });
  assertEquals(
    env.profile.protocol,
    Number(Deno.env.get("COLIBRI_ACCOUNT_CREATION_PROTOCOL") ?? "29"),
  );
  return env;
}
describe("raw host lifecycle and scoped rollback boundaries", () => {
  it("runs actual coarse simulation without writes or history and commits the same host function only on explicit execution", async () => {
    const env = await createRawHost({
      seed: "raw-simulation-purity",
      maxHistoryEntries: 2,
    });
    try {
      const fn = xdr.HostFunction.hostFunctionTypeCreateContract(
        new xdr.CreateContractArgs({
          contractIdPreimage: xdr.ContractIdPreimage
            .contractIdPreimageFromAsset(xdr.Asset.assetTypeNative()),
          executable: xdr.ContractExecutable.contractExecutableStellarAsset(),
        }),
      );
      const before = await env.snapshots.capture();
      const simulated = env.execute(fn, { simulate: true });
      assert(simulated.transactionData);
      assert(
        typeof simulated.resourceFee === "bigint" &&
          simulated.resourceFee >= 0n,
      );
      const predicted = simulated.effects.filter((effect) =>
        effect.kind === "created"
      );
      assert(predicted.length > 0);
      assertEquals(await env.snapshots.capture(), before);
      assert(
        (await env.storage.inspect(predicted.map((effect) => effect.key)))
          .every((view) => view.state === "missing"),
      );
      const committed = env.execute(fn);
      assertEquals(committed.valueXdr.toXDR(), simulated.valueXdr.toXDR());
      assert(
        (await env.storage.inspect(predicted.map((effect) => effect.key)))
          .every((view) => view.state !== "missing"),
      );
      assertEquals(env.inspect().history.length, 1);
      assertEquals(committed.settlement, simulated.settlement);
    } finally {
      await env.dispose();
    }
  });

  it("rejects reentrant readiness/disposal from XDR serialization without corrupting readonly execution or disabled history", async () => {
    const env = await createRawHost({
      seed: "busy-xdr-guard",
      maxHistoryEntries: 0,
    });
    try {
      const fn = xdr.HostFunction.hostFunctionTypeCreateContract(
        new xdr.CreateContractArgs({
          contractIdPreimage: xdr.ContractIdPreimage
            .contractIdPreimageFromAsset(xdr.Asset.assetTypeNative()),
          executable: xdr.ContractExecutable.contractExecutableStellarAsset(),
        }),
      );
      const encode = fn.toXDR.bind(fn);
      let disposal: Promise<void> | undefined;
      Object.defineProperty(fn, "toXDR", {
        configurable: true,
        get: () => {
          assertThrows(() => env.assertAvailable(), ERROR.Busy);
          disposal = env.dispose();
          disposal.catch(() => {});
          return encode;
        },
      });
      const before = await env.snapshots.capture();
      env.execute(fn, { commit: false });
      assert(disposal);
      await assertRejects(() => disposal!, ERROR.Busy);
      assertEquals(await env.snapshots.capture(), before);
      Object.defineProperty(fn, "toXDR", { value: encode });
      env.execute(fn);
      assertEquals(env.inspect().history, []);
    } finally {
      await env.dispose();
    }
  });

  it("disposes a newly allocated fork when its restore boundary fails and preserves the parent", async () => {
    const env = await createRawHost({ seed: "fork-restore-failure" });
    try {
      const before = await env.snapshots.capture(),
        cause = new TypeError("controlled child restore failure");
      const create = HostEnv.create.bind(HostEnv);
      let child: HostEnv | undefined;
      {
        using _fault = stub(HostEnv, "create", async (options) => {
          child = await create(options);
          child.snapshots.restore = () => Promise.reject(cause);
          return child;
        });
        assertStrictEquals(
          await assertRejects(() => env.snapshots.fork(before)),
          cause,
        );
      }
      assert(child);
      assertThrows(() => child!.inspect(), ERROR.Disposed);
      assertEquals(await env.snapshots.capture(), before);
      const fork = await env.snapshots.fork(before);
      await fork.dispose();
    } finally {
      await env.dispose();
    }
  });

  it("uses the exact coarse invocation mock and rolls back its writes/history on caller failure", async () => {
    const env = await createRawHost({
      seed: "raw-scoped-mock",
      maxHistoryEntries: 2,
    });
    try {
      const owner = await env.accounts.create({
        balanceStroops: 1_000_000_000n,
      });
      const guest = await Deno.readFile(
        new URL(
          import.meta.resolve(
            "colibri-internal/env-engine/fixtures/contract.wasm",
          ),
        ),
      );
      const contract = await env.contracts.deploy({
        code: await env.contracts.install(guest),
      });
      await env.contracts.invoke({
        contract: contract.address,
        method: "init_admin",
        args: [Address.fromString(owner.address).toScVal()],
      });
      const call = {
        contract: contract.address,
        method: "admin_put",
        args: [
          Address.fromString(owner.address).toScVal(),
          nativeToScVal(12, { type: "u32" }),
        ],
      };
      const before = await env.snapshots.capture(),
        beforeDigest = await env.storage.digest(),
        cause = new TypeError("caller failure after real write");
      const error = await assertRejects(() =>
        env.testing.auth.withRecordedMock({
          match: "exact",
          expected: [{ address: owner.address, invocation: call }],
        }, async (scope) => {
          await assertRejects(() => env.snapshots.capture(), ERROR.Busy);
          assertEquals((await scope.contracts.invoke(call)).value, 12);
          throw cause;
        })
      );
      assertStrictEquals(error, cause);
      assertEquals(await env.snapshots.capture(), before);
      assertEquals(await env.storage.digest(), beforeDigest);
      assertEquals(
        (await env.testing.auth.withRecordedMock({
          match: "exact",
          expected: [{ address: owner.address, invocation: call }],
        }, (scope) => scope.contracts.invoke(call))).value,
        12,
      );
    } finally {
      await env.dispose();
    }
  });
});
