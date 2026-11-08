/** Regression contracts: invariants established by independent preproduction probes. */
import { assert, assertEquals, assertRejects } from "@std/assert";
import { recordColibriTests } from "colibri-internal/tests/recorder/suite.ts";
import {
  Address,
  b64,
  Env,
  hex,
  nativeToScVal,
  sha,
  type Snapshot,
  unb64,
  type xdr,
} from "@/env/env.ts";
import { pack, type Packet, unpack } from "@/env/engine/wire.ts";
import { currentEngine } from "@/env/engine/profiles.ts";

const { describe, it } = recordColibriTests(import.meta.url);
const engine = await currentEngine.load();
const guest = await Deno.readFile(
  new URL(
    import.meta.resolve("colibri-internal/env-engine/fixtures/contract.wasm"),
  ),
);
const encode = new TextEncoder();
const decode = new TextDecoder();
const equal = assertEquals;
const require: typeof assert = assert;
async function rejects(
  action: () => unknown | Promise<unknown>,
  message: string,
): Promise<void> {
  await assertRejects(
    async () => {
      await action();
    },
    Error,
    undefined,
    message,
  );
}
const make = (seed = "production-contract-review") =>
  Env.create({ seed, wasm: engine });
async function deployed() {
  const env = await make();
  try {
    const code = await env.contracts.install(guest);
    const contract = await env.contracts.deploy({ code });
    return { env, contract };
  } catch (error) {
    await env.dispose();
    throw error;
  }
}
const u = (value: number) => nativeToScVal(value, { type: "u32" });
type EngineState = Record<string, unknown> & {
  config: { protocol: number; network: number[] };
  entries: { value: number }[];
};
type Payload = {
  engine: string;
  worldSeed: unknown;
  accountCounter: unknown;
  [key: string]: unknown;
};
function rewritten(
  snapshot: Snapshot,
  change: (payload: Payload) => void,
): Snapshot {
  const envelope = JSON.parse(decode.decode(snapshot.bytes));
  change(envelope.payload);
  envelope.digest = hex(sha(encode.encode(JSON.stringify(envelope.payload))));
  return { bytes: encode.encode(JSON.stringify(envelope)) };
}

describe("Env regression contracts", () => {
  it("P02 i64 account fields and u64 ledger time survive snapshots without JS rounding", async () => {
    const env = await make();
    let fork: Env | undefined;
    try {
      const values = [
        0n,
        9007199254740991n,
        9007199254740993n,
        9223372036854775807n,
      ];
      const fixtures = [];
      for (const value of values) {
        fixtures.push(
          await env.accounts.create({ balanceStroops: value, sequence: value }),
        );
      }
      await env.testing.ledger.set({ timestamp: 18446744073709551615n });
      fork = await env.snapshots.fork(await env.snapshots.capture());
      for (let index = 0; index < values.length; index++) {
        const entry = await fork.accounts.get(fixtures[index].address);
        require(entry, "Missing account after fork");
        const account = entry.data.value as xdr.AccountEntry;
        equal(account.balance, values[index], "Balance rounded");
        equal(account.seqNum, values[index], "Sequence rounded");
      }
      equal(
        fork.ledger.info().timestamp,
        18446744073709551615n,
        "Timestamp rounded",
      );
    } finally {
      await fork?.dispose();
      await env.dispose();
    }
  });

  it("P03 unsupported snapshot protocol is rejected without state mutation", async () => {
    const env = await make();
    try {
      const before = await env.snapshots.capture();
      const invalid = rewritten(before, (payload) => {
        const state = unpack(unb64(payload.engine)) as Packet<EngineState>;
        state.meta.config.protocol = 30;
        payload.engine = b64(pack(state.meta, state.blobs));
      });
      await rejects(
        () => env.snapshots.restore(invalid),
        "Uncompiled protocol accepted",
      );
      equal(
        hex((await env.snapshots.capture()).bytes),
        hex(before.bytes),
        "Rejected protocol changed state",
      );
    } finally {
      await env.dispose();
    }
  });

  it("P04 failed account fixture creation must preserve deterministic counters", async () => {
    const env = await make();
    try {
      const before = JSON.parse(
        decode.decode((await env.snapshots.capture()).bytes),
      );
      await rejects(
        () => env.accounts.create({ balanceStroops: -1n }),
        "Negative balance accepted",
      );
      const after = JSON.parse(
        decode.decode((await env.snapshots.capture()).bytes),
      );
      equal(
        after.payload.accountCounter,
        before.payload.accountCounter,
        "Failed create consumed account identity",
      );
    } finally {
      await env.dispose();
    }
  });

  it("P05 failed deployment must preserve deterministic salt counter", async () => {
    const env = await make();
    try {
      const before = JSON.parse(
        decode.decode((await env.snapshots.capture()).bytes),
      );
      await rejects(
        () => env.contracts.deploy({ code: new Uint8Array(32).fill(99) }),
        "Missing code deployed",
      );
      const after = JSON.parse(
        decode.decode((await env.snapshots.capture()).bytes),
      );
      equal(
        after.payload.deployCounter,
        before.payload.deployCounter,
        "Failed deploy consumed salt",
      );
    } finally {
      await env.dispose();
    }
  });

  it("P06 checksummed snapshots must reject invalid JS-side counter shape", async () => {
    const env = await make();
    try {
      const invalid = rewritten(await env.snapshots.capture(), (payload) => {
        payload.accountCounter = -1;
      });
      await rejects(
        () => env.snapshots.import(invalid.bytes),
        "Negative snapshot account counter accepted",
      );
    } finally {
      await env.dispose();
    }
  });

  it("P07 failed snapshot restore must not partially commit host state", async () => {
    const { env, contract } = await deployed();
    const put = (value: number) =>
      env.contracts.invoke({
        contract: contract.address,
        method: "put",
        args: [u(value)],
      });
    try {
      await put(1);
      const old = await env.snapshots.capture();
      await put(2);
      const before = env.storage.digest();
      const invalid = rewritten(old, (payload) => {
        payload.worldSeed = { toString: true };
      });
      await rejects(
        () => env.snapshots.restore(invalid),
        "Malformed seed accepted",
      );
      equal(
        env.storage.digest(),
        before,
        "Restore threw after replacing host state",
      );
    } finally {
      await env.dispose();
    }
  });

  it("P08 snapshot LedgerKey must identify its paired LedgerEntry", async () => {
    const env = await make();
    try {
      await env.accounts.create({ name: "a", balanceStroops: 1n });
      await env.accounts.create({ name: "b", balanceStroops: 2n });
      const invalid = rewritten(await env.snapshots.capture(), (payload) => {
        const state = unpack(unb64(payload.engine)) as Packet<EngineState>;
        require(
          state.meta.entries.length === 2,
          "Fixture does not contain two accounts",
        );
        state.meta.entries[0].value = state.meta.entries[1].value;
        payload.engine = b64(pack(state.meta, state.blobs));
      });
      await rejects(
        () => env.snapshots.restore(invalid),
        "Mismatched key/entry accepted",
      );
    } finally {
      await env.dispose();
    }
  });

  it("P09 snapshot network ID must match its advertised passphrase", async () => {
    const env = await make();
    try {
      const invalid = rewritten(await env.snapshots.capture(), (payload) => {
        const state = unpack(unb64(payload.engine)) as Packet<EngineState>;
        state.meta.config.network = new Array(32).fill(99);
        payload.engine = b64(pack(state.meta, state.blobs));
      });
      await rejects(
        () => env.snapshots.restore(invalid),
        "Snapshot network ID/passphrase mismatch accepted",
      );
    } finally {
      await env.dispose();
    }
  });

  it("P13 caller-owned engine bytes must not corrupt future forks", async () => {
    const bytes = engine.slice();
    const env = await Env.create({ wasm: bytes });
    let fork: Env | undefined;
    try {
      const snapshot = await env.snapshots.capture();
      bytes.fill(0);
      fork = await env.snapshots.fork(snapshot);
      equal(fork.ledger.info().sequence, 100, "Fork changed baseline");
    } finally {
      await fork?.dispose();
      await env.dispose();
    }
  });

  it("P14 wrong-network auth rejects; failed mocks and budget scopes restore state", async () => {
    const { env, contract } = await deployed();
    const wrongNetwork = await Env.create({
      wasm: engine,
      networkPassphrase: "Wrong isolated test network",
    });
    try {
      const alice = await env.accounts.create({ balanceStroops: 1000000000n });
      const call = {
        contract: contract.address,
        method: "auth_put",
        args: [Address.fromString(alice.address).toScVal(), u(7)],
      };
      const simulation = await env.contracts.simulate(call);
      const wrong = await wrongNetwork.testing.auth.sign(
        simulation.auth[0],
        alice.keypair,
        110,
      );
      await rejects(
        () => env.contracts.invoke({ ...call, auth: [wrong] }),
        "Wrong-network signature accepted",
      );
      const before = await env.snapshots.capture();
      await rejects(
        () =>
          env.testing.auth.withRecordedMock({
            expected: [{ address: alice.address, invocation: call }],
            match: "exact",
          }, async (scope) => {
            await scope.contracts.invoke(call);
            throw new Error("Caller callback failed after invocation");
          }),
        "Callback error hidden",
      );
      equal(
        hex((await env.snapshots.capture()).bytes),
        hex(before.bytes),
        "Failed mock callback left state",
      );
      const config = JSON.stringify(env.inspect().config);
      await rejects(
        () =>
          env.testing.budget.withLimits(
            { cpuInstructions: 12345 },
            () => Promise.reject(new Error("Caller failed")),
          ),
        "Budget callback error hidden",
      );
      equal(
        JSON.stringify(env.inspect().config),
        config,
        "Failed budget callback leaked limits",
      );
      const correct = await env.testing.auth.sign(
        simulation.auth[0],
        alice.keypair,
        110,
      );
      equal(
        (await env.contracts.invoke({ ...call, auth: [correct] })).value,
        7,
        "Real auth failed after scope cleanup",
      );
    } finally {
      await wrongNetwork.dispose();
      await env.dispose();
    }
  });

  it("P15 seeded write/failure/snapshot replay preserves state and events", async () => {
    const { env, contract } = await deployed();
    try {
      let state = 0x12345678;
      for (let index = 0; index < 24; index++) {
        state = (Math.imul(state, 1103515245) + 12345) >>> 0;
        const value = state & 65535;
        await env.contracts.invoke({
          contract: contract.address,
          method: "put",
          args: [u(value)],
        });
        const before = await env.snapshots.capture();
        await rejects(
          () =>
            env.contracts.invoke({
              contract: contract.address,
              method: "write_fail",
              args: [u(value + 1)],
            }),
          "Guest write-error succeeded",
        );
        equal(
          hex((await env.snapshots.capture()).bytes),
          hex(before.bytes),
          "Failed guest changed snapshot or committed events",
        );
        const first = await env.contracts.invoke({
          contract: contract.address,
          method: "random",
        });
        await env.snapshots.restore(before);
        equal(
          (await env.contracts.invoke({
            contract: contract.address,
            method: "random",
          })).value,
          first.value,
          "PRNG replay differed",
        );
      }
    } finally {
      await env.dispose();
    }
  });
});
