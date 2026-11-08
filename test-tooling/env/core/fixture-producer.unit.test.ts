import {
  assert,
  assertEquals,
  assertInstanceOf,
  assertNotStrictEquals,
  assertRejects,
  assertStrictEquals,
  assertStringIncludes,
} from "@std/assert";
import { stub } from "@std/testing/mock";
import { Buffer } from "node:buffer";
import { Address, Keypair, xdr } from "stellar-sdk";
import { recordColibriTests } from "colibri-internal/tests/recorder/suite.ts";
import {
  changed,
  paired,
  sample,
  seal,
} from "colibri-tools/env-core/fixtures/fixture-state.ts";
import { residentInput } from "colibri-tools/env-core/fixtures/producer-input.ts";
import {
  FixtureCandidate,
  type FixtureContext,
} from "@/env/core/fixture-candidate.ts";
import {
  type CoreAccountFixtureOptions,
  type CoreFixtureCall,
  type CoreFixtureProducerOptions,
  produceCoreAccountFixture,
  produceCoreFixture,
  produceCoreStorageFixture,
} from "@/env/core/fixture-producer.ts";
import {
  type CapturedInput,
  hostDelta,
  type HostInput,
  UncapturedFixtureKeys,
} from "@/env/core/fixture-host.ts";
import {
  createCoreFixtureSnapshot,
  fixtureLatest,
} from "@/env/core/fixture-state.ts";
import { ledger } from "@/env/core/metadata.ts";
import type { CoreEnvOptions, CoreStateSnapshot } from "@/env/core/types.ts";
import { canonical, digest } from "@/env/core/validation.ts";
import * as ERROR from "@/env/core/error.ts";

const { describe, it } = recordColibriTests(import.meta.url);
const identity = Keypair.fromRawEd25519Seed(new Uint8Array(32).fill(193));
const account = { address: identity.publicKey(), balanceStroops: 17n };

/** Integrity-valid synthetic transport fixture; its files are not Core databases. */
function parent(withRpc = true, protocol = 29): CoreStateSnapshot {
  const value = withRpc ? paired() : sample();
  const record = xdr.LedgerCloseMeta.fromXDR(value.recordsXdr[0], "base64");
  const frame = record.toXdrObject();
  const body = frame.v === 0 ? frame.v0 : frame.v === 1 ? frame.v1 : frame.v2;
  body.ledgerHeader.header.ledgerVersion = protocol;
  body.ledgerHeader.hash = Buffer.from(
    digest(xdr.LedgerHeader.fromXdrObject(body.ledgerHeader.header).toXDR()),
    "hex",
  );
  value.recordsXdr = [xdr.LedgerCloseMeta.fromXdrObject(frame).toXDR("base64")];
  value.checkpoint.ledgerHash = ledger(
    xdr.LedgerCloseMeta.fromXdrObject(frame),
  ).id;
  return resealParent(value);
}

function resealParent(value: CoreStateSnapshot): CoreStateSnapshot {
  const { checksum: _, ...body } = value.checkpoint;
  value.checkpoint.checksum = digest(canonical(body));
  return seal(value);
}

function options(previous = parent()): CoreFixtureProducerOptions {
  return {
    binary: "/not-started-in-producer-unit-tests",
    manifest: {
      ...previous.checkpoint.manifest,
      testRuntime: "colibri-standalone-v1",
    },
  };
}

/**
 * Controls only candidate I/O/publication. Account effects still come from the
 * actual bundled Rust engine. These checks do not qualify native persistence.
 */
function controlled(previous = parent()) {
  const head = ledger(
    xdr.LedgerCloseMeta.fromXDR(previous.recordsXdr[0], "base64"),
  );
  const published = createCoreFixtureSnapshot({
    previous,
    files: previous.files,
    checkpointHeaderXdr: changed(head.headerHistoryXdr),
  });
  const input: CapturedInput = {
    ...residentInput(),
    sequence: head.sequence,
    timestamp: BigInt(head.closeTime),
    networkPassphrase: previous.checkpoint.networkPassphrase,
    entries: [],
  };
  const events: string[] = [];
  const creations: { context: FixtureContext; options: CoreEnvOptions }[] = [];
  const deltas: Parameters<FixtureCandidate["apply"]>[0][] = [];
  let fail: "create" | "capture" | "apply" | "dispose" | undefined;
  let existing: xdr.LedgerEntry | null = null;
  const failure = new Error("controlled candidate failure");
  // No constructor or native method runs on this explicit boundary double.
  const candidate = Object.create(
    FixtureCandidate.prototype,
  ) as FixtureCandidate;
  const controls = [
    stub(FixtureCandidate, "create", (context, opts) => {
      events.push("create");
      creations.push({ context, options: opts });
      if (fail === "create") return Promise.reject(failure);
      return Promise.resolve(candidate);
    }),
    stub(FixtureCandidate.prototype, "capture", (keys) => {
      events.push("capture");
      if (fail === "capture") return Promise.reject(failure);
      assertEquals(keys.length, 1);
      input.entries = [{ key: keys[0], entry: existing }];
      return Promise.resolve(input);
    }),
    stub(FixtureCandidate.prototype, "apply", (delta) => {
      events.push("apply");
      deltas.push(delta);
      if (fail === "apply") return Promise.reject(failure);
      return Promise.resolve(published);
    }),
    stub(FixtureCandidate.prototype, "dispose", () => {
      events.push("dispose");
      return fail === "dispose" ? Promise.reject(failure) : Promise.resolve();
    }),
  ];
  return {
    previous,
    published,
    input,
    events,
    creations,
    deltas,
    failure,
    failAt(stage: typeof fail) {
      fail = stage;
    },
    existing(entry: xdr.LedgerEntry) {
      existing = entry;
    },
    restore() {
      for (const control of controls.reverse()) control.restore();
    },
  };
}

describe("Account fixture producer boundaries (controlled native I/O, real Rust account effects)", () => {
  it("forwards exact Rust changes, derives the default and preserves explicit boundary values", async () => {
    for (const sequence of [undefined, 0n, 9_223_372_036_854_775_807n]) {
      for (const balanceStroops of [0n, 9_223_372_036_854_775_807n]) {
        const test = controlled();
        const opts = options(test.previous);
        const savedParent = JSON.stringify(test.previous);
        const savedOptions = JSON.stringify(opts);
        try {
          const result = await produceCoreAccountFixture(test.previous, {
            ...account,
            balanceStroops,
            ...(sequence === undefined ? {} : { sequence }),
          }, opts);
          assert(result.success && result.changed);
          assertStrictEquals(result.snapshot, test.published);
          assertEquals(test.events, ["create", "capture", "apply", "dispose"]);
          assertEquals(test.deltas.length, 1);
          const delta = test.deltas[0];
          assertEquals(delta.entries.length, 1);
          const created = delta.entries[0];
          assertEquals(created.before, null);
          assertEquals(created.key, test.input.entries[0].key);
          assert(created.after?.data.type === "account");
          const entry = created.after.data.value;
          assertEquals(
            entry.accountId.toXDR(),
            identity.xdrAccountId().toXDR(),
          );
          assertEquals(entry.balance, balanceStroops);
          assertEquals(
            entry.seqNum,
            sequence ?? (BigInt(test.input.sequence) << 32n),
          );
          assertEquals(
            created.after.lastModifiedLedgerSeq,
            test.input.sequence,
          );
          assertEquals(
            entry.thresholds.toBytes(),
            new Uint8Array([1, 0, 0, 0]),
          );
          assertEquals(entry.signers, []);
          assertEquals(entry.numSubEntries, 0);
          assertEquals(
            new DataView(delta.changes.buffer, delta.changes.byteOffset)
              .getUint32(0),
            1,
          );
          const encoded = xdr.LedgerEntryChange.fromXDR(
            delta.changes.subarray(4),
          );
          assertEquals(encoded.type, "ledgerEntryCreated");
          assertEquals(encoded.value.toXDR(), created.after.toXDR());
          const selected = test.creations[0];
          assertEquals(selected.options.protocolVersion, 29);
          assertEquals(selected.options.startupTimeoutMs, 10000);
          assertEquals(selected.options.requestTimeoutMs, 5000);
          assertEquals(selected.context.before.sequence, test.input.sequence);
          assertEquals(
            selected.context.before.closeTime,
            String(test.input.timestamp),
          );
          assertEquals(
            selected.options.networkPassphrase,
            test.input.networkPassphrase,
          );
          assertEquals(JSON.stringify(test.previous), savedParent);
          assertEquals(JSON.stringify(opts), savedOptions);
          assertNotStrictEquals(selected.options.manifest, opts.manifest);
          assertNotStrictEquals(
            selected.options.manifest.protocols,
            opts.manifest.protocols,
          );
          assertNotStrictEquals(
            selected.options.manifest.provenance,
            opts.manifest.provenance,
          );
        } finally {
          test.restore();
        }
      }
    }
  });

  it("keeps fixture ancestry and uses a revision's current header with explicit deadlines", async () => {
    const test = controlled();
    const revision = test.published;
    const nested = createCoreFixtureSnapshot({
      previous: revision,
      files: revision.files,
      checkpointHeaderXdr: changed(revision.checkpointHeaderXdr),
    });
    const opts = {
      ...options(test.previous),
      startupTimeoutMs: 37,
      requestTimeoutMs: 41,
    };
    const original = JSON.stringify(nested);
    try {
      await produceCoreAccountFixture(nested, account, opts);
      assertEquals(test.creations.length, 1);
      const selected = test.creations[0];
      assertEquals(selected.context.previous, nested);
      assertEquals(selected.context.before, fixtureLatest(nested));
      assertEquals(selected.options.startupTimeoutMs, 37);
      assertEquals(selected.options.requestTimeoutMs, 41);
      assertEquals(
        selected.context.envelope.toXDR("base64"),
        test.previous.recordsXdr[0],
      );
      assertEquals(JSON.stringify(nested), original);
      assertEquals(test.events.at(-1), "dispose");
    } finally {
      test.restore();
    }
  });

  it("rejects invalid amounts, overrides and public identities before candidate creation", async () => {
    const test = controlled();
    try {
      for (const name of ["balanceStroops", "sequence"] as const) {
        for (
          const value of [-1n, 9_223_372_036_854_775_808n, 0, "0", null, NaN]
        ) {
          const input = { ...account, [name]: value };
          await assertRejects(
            () =>
              produceCoreAccountFixture(
                test.previous,
                input as CoreAccountFixtureOptions,
                options(),
              ),
            ERROR.INVALID_CONFIGURATION,
          );
        }
      }
      for (const address of ["", "native", identity.secret()]) {
        await assertRejects(() =>
          produceCoreAccountFixture(
            test.previous,
            { ...account, address },
            options(),
          )
        );
      }
      assertEquals(test.events, []);
    } finally {
      test.restore();
    }
  });

  it("rejects unsupported parent/runtime combinations before staging any executable", async () => {
    const test = controlled();
    const mismatch = parent();
    mismatch.checkpoint.manifest = {
      ...mismatch.checkpoint.manifest,
      provenance: {
        ...mismatch.checkpoint.manifest.provenance,
        revision: "other-native-revision",
      },
    };
    const wrongRuntime = parent();
    wrongRuntime.checkpoint.manifest = {
      ...wrongRuntime.checkpoint.manifest,
      testRuntime: "colibri-standalone-v1",
    };
    const cases = [
      { state: parent(true, 20), opts: options() },
      { state: parent(false), opts: options() },
      { state: resealParent(mismatch), opts: options() },
      {
        state: parent(),
        opts: {
          ...options(),
          manifest: { ...options().manifest, protocols: [20] },
        },
      },
      {
        state: parent(),
        opts: {
          ...options(),
          manifest: {
            ...options().manifest,
            testRuntime: "colibri-overlay-v1" as const,
          },
        },
      },
    ];
    try {
      for (const row of cases) {
        await assertRejects(
          () => produceCoreAccountFixture(row.state, account, row.opts),
          ERROR.UNSUPPORTED_CAPABILITY,
        );
      }
      // A malformed saved pairing fails integrity validation before capability selection.
      const invalid = await assertRejects(
        () =>
          produceCoreAccountFixture(
            resealParent(wrongRuntime),
            account,
            options(),
          ),
        ERROR.INVALID_CHECKPOINT,
      );
      assertInstanceOf(invalid.cause, ERROR.INVALID_CONFIGURATION);
      assertStringIncludes(invalid.cause.message, "qualified overlay protocol");
      assertEquals(test.events, []);
    } finally {
      test.restore();
    }
  });

  it("rejects invalid deadlines and corrupted parent state before candidate creation", async () => {
    const test = controlled();
    const original = JSON.stringify(test.previous);
    try {
      for (const field of ["startupTimeoutMs", "requestTimeoutMs"] as const) {
        for (const value of [0, -1, 0x80000000, 1.5, NaN]) {
          await assertRejects(
            () =>
              produceCoreAccountFixture(test.previous, account, {
                ...options(),
                [field]: value,
              }),
            ERROR.INVALID_CONFIGURATION,
          );
        }
      }
      await assertRejects(
        () => produceCoreAccountFixture(null, account, options()),
        ERROR.INVALID_CHECKPOINT,
      );
      const bad = { ...test.previous, checksum: "0".repeat(64) };
      await assertRejects(
        () => produceCoreAccountFixture(bad, account, options()),
        ERROR.INVALID_CHECKPOINT,
      );
      assertEquals(JSON.stringify(test.previous), original);
      assertEquals(test.events, []);
    } finally {
      test.restore();
    }
  });

  it("refuses overwrites without publishing a delta and always disposes the candidate", async () => {
    const test = controlled();
    const original = JSON.stringify(test.previous);
    const existing = residentInput().entries.find((row) =>
      row.entry?.data.type === "account"
    )!.entry!;
    test.existing(existing);
    try {
      await assertRejects(
        () => produceCoreAccountFixture(test.previous, account, options()),
        ERROR.INVALID_CONFIGURATION,
        "already exists",
      );
      assertEquals(test.events, ["create", "capture", "dispose"]);
      assertEquals(test.deltas, []);
      assertEquals(JSON.stringify(test.previous), original);
    } finally {
      test.restore();
    }
  });

  it("propagates create, capture, apply and cleanup failures without mutating the input snapshot", async () => {
    for (const stage of ["create", "capture", "apply", "dispose"] as const) {
      const test = controlled();
      const original = JSON.stringify(test.previous);
      test.failAt(stage);
      try {
        const failure = await assertRejects(() =>
          produceCoreAccountFixture(test.previous, account, options())
        );
        assertStrictEquals(failure, test.failure);
        assertEquals(
          test.events,
          stage === "create"
            ? ["create"]
            : stage === "capture"
            ? ["create", "capture", "dispose"]
            : ["create", "capture", "apply", "dispose"],
        );
        assertEquals(JSON.stringify(test.previous), original);
      } finally {
        test.restore();
      }
    }
  });

  it("refuses incomplete captured configuration before invoking Rust and publishes nothing", async () => {
    const test = controlled();
    test.input.settings = [];
    const original = JSON.stringify(test.previous);
    try {
      await assertRejects(
        () => produceCoreAccountFixture(test.previous, account, options()),
        Error,
        "captured Core configuration is required",
      );
      assertEquals(test.events, ["create", "capture", "dispose"]);
      assertEquals(test.deltas, []);
      assertEquals(JSON.stringify(test.previous), original);
    } finally {
      test.restore();
    }
  });
});

/** Candidate transport/publication are controlled; the actual Rust host produces every contract effect. */
function controlledContract(input = residentInput()) {
  const test = controlled();
  const reads: xdr.LedgerKey[][] = [];
  const rejected: unknown[] = [];
  const read = stub(FixtureCandidate.prototype, "input", (keys, source, fn) => {
    test.events.push("input");
    reads.push(keys.map((k) => xdr.LedgerKey.fromXDR(k.toXDR())));
    if (rejected.length) return Promise.reject(rejected.shift());
    return Promise.resolve({
      ...input,
      source,
      function: fn,
      entries: keys.map((key) =>
        input.entries.find((entry) =>
          entry.key.toXDR("base64") === key.toXDR("base64")
        ) ?? { key, entry: null }
      ),
    });
  });
  return {
    ...test,
    hostInput: input,
    reads,
    rejectInput(error: unknown) {
      rejected.push(error);
    },
    restore() {
      read.restore();
      test.restore();
    },
  };
}
function fixtureCall(input: HostInput): CoreFixtureCall {
  return {
    source: input.source,
    function: input.function,
    keys: input.entries.map((e) => e.key),
  };
}
function authorizationInput() {
  const owner = Address.fromString(
    Keypair.fromRawEd25519Seed(new Uint8Array(32).fill(198)).publicKey(),
  );
  const input = residentInput("auth_put", [
    owner.toScVal(),
    xdr.ScVal.scvU32(88),
  ]);
  input.entries.push({
    key: xdr.LedgerKey.account(
      new xdr.LedgerKeyAccount({
        accountId: Keypair.fromPublicKey(owner.toString()).xdrAccountId(),
      }),
    ),
    entry: null,
  });
  assert(input.function.type === "hostFunctionTypeInvokeContract");
  const mockAuth = [{
    address: owner.toScAddress(),
    invocation: new xdr.SorobanAuthorizedInvocation({
      function: xdr.SorobanAuthorizedFunction
        .sorobanAuthorizedFunctionTypeContractFn(input.function.value),
      subInvocations: [],
    }),
  }];
  return { input, mockAuth };
}
describe("Contract/storage producer boundaries (controlled I/O, real Rust host effects)", () => {
  it("publishes actual changed effects and preserves failed/no-op parents with detached read keys", async () => {
    for (
      const [method, args, success, changed] of [
        ["put", [xdr.ScVal.scvU32(77), xdr.ScVal.scvBool(false)], true, true],
        ["get", [xdr.ScVal.scvBool(false)], true, false],
        [
          "extend_fail",
          [
            xdr.ScVal.scvBool(false),
            xdr.ScVal.scvU32(10000),
            xdr.ScVal.scvU32(20000),
          ],
          false,
          false,
        ],
      ] as const
    ) {
      const input = residentInput(method, [...args]);
      const test = controlledContract(input);
      const call = fixtureCall(input);
      const original = call.keys.map((k) => k.toXDR("base64"));
      try {
        const result = await produceCoreFixture(
          test.previous,
          call,
          options(test.previous),
        );
        assertEquals(result.success, success);
        assertEquals(result.changed, changed);
        if (changed) {
          assertStrictEquals(result.snapshot, test.published);
        } else {
          assertEquals(result.snapshot, test.previous);
          assertEquals(canonical(result.snapshot), canonical(test.previous));
          assertNotStrictEquals(result.snapshot, test.previous);
        }
        assertEquals(test.deltas.length, changed ? 1 : 0);
        assertEquals(test.events, [
          "create",
          "input",
          ...(changed ? ["apply"] : []),
          "dispose",
        ]);
        assertEquals(call.keys.map((k) => k.toXDR("base64")), original);
        assertNotStrictEquals(test.reads[0][0], call.keys[0]);
      } finally {
        test.restore();
      }
    }
  });
  it("appends an omitted source once and supports explicit empty signed/mock authorization vectors", async () => {
    for (const authorization of [{}, { auth: [] }, { mockAuth: [] }]) {
      const test = controlledContract();
      const call = fixtureCall(test.hostInput);
      const keys = call.keys.filter((k) =>
        k.type !== "account" ||
        k.value.accountId.toXDR("base64") !== call.source.toXDR("base64")
      );
      try {
        const result = await produceCoreFixture(test.previous, {
          ...call,
          keys,
          ...authorization,
        }, options());
        assert(result.changed);
        assertEquals(test.reads[0].length, keys.length + 1);
        assertEquals(test.reads[0].at(-1)?.type, "account");
        assertEquals(keys.length, call.keys.length - 1);
      } finally {
        test.restore();
      }
    }
  });
  it("rejects mixed, malformed or overlong auth and duplicate/overflow read sets before staging", async () => {
    const test = controlledContract();
    const call = fixtureCall(test.hostInput);
    try {
      for (
        const patch of [
          { auth: [], mockAuth: [] },
          { auth: null },
          { auth: Array(65).fill(null) },
          { mockAuth: null },
          { mockAuth: Array(65).fill(null) },
          { keys: [...call.keys, call.keys[0]] },
        ]
      ) {
        await assertRejects(
          () =>
            Reflect.apply(produceCoreFixture, undefined, [test.previous, {
              ...call,
              ...patch,
            }, options()]),
          ERROR.INVALID_CONFIGURATION,
        );
      }
      const data = test.hostInput.entries.find((e) =>
        e.key.type === "contractData"
      )!.key;
      assert(data.type === "contractData");
      const keys = Array.from({ length: 200 }, (_, n) =>
        xdr.LedgerKey.contractData(
          new xdr.LedgerKeyContractData({
            contract: data.value.contract,
            key: xdr.ScVal.scvU32(n),
            durability: xdr.ContractDataDurability.persistent,
          }),
        ));
      await assertRejects(
        () =>
          produceCoreFixture(test.previous, { ...call, keys }, options()),
        ERROR.INVALID_CONFIGURATION,
      );
      assertEquals(test.events, []);
    } finally {
      test.restore();
    }
  });
  it("clones source-account authorization entries and enforces them through the actual host", async () => {
    const source = residentInput().source;
    const input = residentInput("auth_put", [
      xdr.ScVal.scvAddress(xdr.ScAddress.scAddressTypeAccount(source)),
      xdr.ScVal.scvU32(88),
    ]);
    assert(input.function.type === "hostFunctionTypeInvokeContract");
    const auth = [
      new xdr.SorobanAuthorizationEntry({
        credentials: xdr.SorobanCredentials.sorobanCredentialsSourceAccount(),
        rootInvocation: new xdr.SorobanAuthorizedInvocation({
          function: xdr.SorobanAuthorizedFunction
            .sorobanAuthorizedFunctionTypeContractFn(input.function.value),
          subInvocations: [],
        }),
      }),
    ];
    const before = auth.map((e) => e.toXDR("base64"));
    const test = controlledContract(input);
    try {
      const result = await produceCoreFixture(test.previous, {
        ...fixtureCall(input),
        auth,
      }, options());
      assert(result.success && result.changed);
      assertEquals(auth.map((e) => e.toXDR("base64")), before);
      assertEquals(test.events, ["create", "input", "apply", "dispose"]);
    } finally {
      test.restore();
    }
  });
  it("records only the requested mock tree and rereads the actual generated nonce before publication", async () => {
    const { input, mockAuth } = authorizationInput();
    const test = controlledContract(input);
    const call = { ...fixtureCall(input), mockAuth };
    const original = call.keys.map((k) => k.toXDR("base64"));
    try {
      const result = await produceCoreFixture(test.previous, call, options());
      assert(result.success && result.changed);
      assertEquals(test.events, [
        "create",
        "input",
        "input",
        "apply",
        "dispose",
      ]);
      const discovered = test.reads[1].slice(test.reads[0].length);
      assert(discovered.length > 0);
      assert(
        discovered.every((k) =>
          k.type === "contractData" &&
          k.value.key.type === "scvLedgerKeyNonce" &&
          k.value.durability === xdr.ContractDataDurability.temporary
        ),
      );
      assertEquals(call.keys.map((k) => k.toXDR("base64")), original);
    } finally {
      test.restore();
    }
  });
  it("propagates unrelated, unauthorized, over-capacity and non-nonce missing reads without retrying", async () => {
    const { input, mockAuth } = authorizationInput();
    const missing = await assertRejects(
      () => hostDelta({ ...input, mockAuth }),
      UncapturedFixtureKeys,
    );
    const nonce = missing.keys[0];
    assert(nonce.type === "contractData");
    const variant = (
      key: xdr.ScVal,
      durability: xdr.ContractDataDurability,
      contract = nonce.value.contract,
    ) =>
      xdr.LedgerKey.contractData(
        new xdr.LedgerKeyContractData({ contract, key, durability }),
      );
    const wrongOwner = Address.fromString(identity.publicKey()).toScAddress();
    const failures = [
      { error: new Error("unrelated input failure"), auth: mockAuth },
      { error: missing, auth: undefined },
      {
        error: new UncapturedFixtureKeys(Array(200).fill(nonce)),
        auth: mockAuth,
      },
      {
        error: new UncapturedFixtureKeys([
          input.entries.find((e) => e.key.type === "account")!.key,
        ]),
        auth: mockAuth,
      },
      {
        error: new UncapturedFixtureKeys([
          variant(
            xdr.ScVal.scvSymbol("other"),
            xdr.ContractDataDurability.temporary,
          ),
        ]),
        auth: mockAuth,
      },
      {
        error: new UncapturedFixtureKeys([
          variant(nonce.value.key, xdr.ContractDataDurability.persistent),
        ]),
        auth: mockAuth,
      },
      {
        error: new UncapturedFixtureKeys([
          variant(
            nonce.value.key,
            xdr.ContractDataDurability.temporary,
            wrongOwner,
          ),
        ]),
        auth: mockAuth,
      },
    ];
    for (const { error, auth } of failures) {
      const test = controlledContract(input);
      test.rejectInput(error);
      try {
        const got = await assertRejects(() =>
          produceCoreFixture(test.previous, {
            ...fixtureCall(input),
            ...(auth === undefined ? {} : { mockAuth: auth }),
          }, options())
        );
        assertStrictEquals(got, error);
        assertEquals(test.events, ["create", "input", "dispose"]);
        assertEquals(test.deltas, []);
      } finally {
        test.restore();
      }
    }
  });
  it("disposes without publication when actual host input or persistence fails", async () => {
    for (const failure of ["host", "apply"] as const) {
      const test = controlledContract();
      if (failure === "host") test.hostInput.settings = [];
      else test.failAt("apply");
      const original = JSON.stringify(test.previous);
      try {
        await assertRejects(() =>
          produceCoreFixture(
            test.previous,
            fixtureCall(test.hostInput),
            options(),
          )
        );
        assertEquals(test.events.at(-1), "dispose");
        assertEquals(JSON.stringify(test.previous), original);
        assertEquals(test.deltas.length, failure === "host" ? 0 : 1);
      } finally {
        test.restore();
      }
    }
  });
  it("validates and copies selective storage maintenance inputs, preserving its result and cleanup", async () => {
    for (const operation of ["archiveExpired", "restore"] as const) {
      const test = controlled();
      const key = residentInput().entries.find((e) =>
        e.key.type === "contractData"
      )!.key;
      const code =
        residentInput().entries.find((e) => e.key.type === "contractCode")!.key;
      const result = {
        changedCount: 1,
        snapshot: test.published,
        settlement: { kind: "none" as const },
      };
      const requests: { operation: string; keys: xdr.LedgerKey[] }[] = [];
      using maintain = stub(
        FixtureCandidate.prototype,
        "maintain",
        (op, keys) => {
          requests.push({ operation: op, keys });
          return Promise.resolve(result);
        },
      );
      try {
        const actual = await produceCoreStorageFixture(test.previous, {
          operation,
          keys: [key, code],
        }, options());
        assertStrictEquals(actual, result);
        assertEquals(requests.length, 1);
        assertEquals(requests[0].operation, operation);
        assertEquals(requests[0].keys[0].toXDR(), key.toXDR());
        assertNotStrictEquals(requests[0].keys[0], key);
        assertEquals(test.events, ["create", "dispose"]);
        assertEquals(maintain.calls.length, 1);
      } finally {
        test.restore();
      }
    }
  });
  it("rejects malformed maintenance requests before staging and propagates maintenance failure", async () => {
    const test = controlled();
    const key =
      residentInput().entries.find((e) => e.key.type === "contractData")!.key;
    try {
      for (
        const storage of [
          { operation: "other", keys: [key] },
          { operation: "restore", keys: [] },
          { operation: "restore", keys: Array(33).fill(key) },
          { operation: "restore", keys: [key, key] },
          {
            operation: "restore",
            keys: [
              xdr.LedgerKey.account(
                new xdr.LedgerKeyAccount({
                  accountId: identity.xdrAccountId(),
                }),
              ),
            ],
          },
        ]
      ) {
        await assertRejects(
          () =>
            Reflect.apply(produceCoreStorageFixture, undefined, [
              test.previous,
              storage,
              options(),
            ]),
          ERROR.INVALID_CONFIGURATION,
        );
      }
      assertEquals(test.events, []);
      using maintain = stub(
        FixtureCandidate.prototype,
        "maintain",
        () => Promise.reject(test.failure),
      );
      const error = await assertRejects(() =>
        produceCoreStorageFixture(test.previous, {
          operation: "restore",
          keys: [key],
        }, options())
      );
      assertStrictEquals(error, test.failure);
      assertEquals(maintain.calls.length, 1);
      assertEquals(test.events, ["create", "dispose"]);
    } finally {
      test.restore();
    }
  });
});
