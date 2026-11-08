import { assert, assertEquals, assertRejects } from "@std/assert";
import { Address, Keypair, xdr } from "stellar-sdk";
import * as ERROR from "@/env/error.ts";
import * as CORE_ERROR from "@/env/core/error.ts";
import {
  accountDelta,
  hostDelta,
  UncapturedFixtureKeys,
} from "@/env/core/fixture-host.ts";
import { residentInput } from "colibri-tools/env-core/fixtures/producer-input.ts";
import { recordColibriTests } from "colibri-internal/tests/recorder/suite.ts";
const { describe, it } = recordColibriTests(import.meta.url);
describe("Native fixture actual host adapter", () => {
  it("creates an exact account fixture without altering captured accounts or contract entries", async () => {
    for (
      const [seed, balance, sequence] of [
        [196, 17n, 0n],
        [194, 9_223_372_036_854_775_807n, 429_496_729_600n],
      ] as const
    ) {
      const input = residentInput();
      const account = Keypair.fromRawEd25519Seed(
        new Uint8Array(32).fill(seed),
      ).xdrAccountId();
      const key = xdr.LedgerKey.account(
        new xdr.LedgerKeyAccount({ accountId: account }),
      );
      assert(
        !input.entries.some((entry) =>
          entry.key.toXDR("base64") === key.toXDR("base64")
        ),
        "the new destination must be absent from the captured fixture",
      );
      input.entries.push({ key, entry: null });
      const captured = input.entries.map((entry) => ({
        key: entry.key.toXDR("base64"),
        entry: entry.entry?.toXDR("base64"),
        ttl: entry.ttlEntry?.toXDR("base64"),
      }));
      const result = await accountDelta(input, account, balance, sequence);
      assertEquals(result.success, true);
      assertEquals(result.entries.length, 1);
      const changed = result.entries[0];
      assertEquals(changed.key.toXDR(), key.toXDR());
      assertEquals(changed.before, null);
      const entry = changed.after;
      assert(entry?.data.type === "account");
      const created = entry.data.value;
      assertEquals(entry.lastModifiedLedgerSeq, input.sequence);
      assertEquals(entry.ext.type, "v0");
      assertEquals(created.accountId.toXDR(), account.toXDR());
      assertEquals(created.balance, balance);
      assertEquals(created.seqNum, sequence);
      assertEquals(created.thresholds.toBytes(), new Uint8Array([1, 0, 0, 0]));
      assertEquals(created.flags, 0);
      assertEquals(created.numSubEntries, 0);
      assertEquals(created.signers, []);
      assertEquals(created.homeDomain.toStringStrict(), "");
      assertEquals(created.inflationDest, null);
      assertEquals(created.ext.type, "v0");
      assertEquals(
        input.entries.map((entry) => ({
          key: entry.key.toXDR("base64"),
          entry: entry.entry?.toXDR("base64"),
          ttl: entry.ttlEntry?.toXDR("base64"),
        })),
        captured,
      );
    }
  });
  it("rejects an existing account fixture without changing captured native state", async () => {
    const input = residentInput();
    const before = input.entries.map((entry) => ({
      key: entry.key.toXDR("base64"),
      entry: entry.entry?.toXDR("base64"),
      ttl: entry.ttlEntry?.toXDR("base64"),
    }));
    assert(
      input.entries.some((entry) =>
        entry.key.type === "account" && entry.entry?.data.type === "account" &&
        entry.entry.data.value.accountId.toXDR("base64") ===
          input.source.toXDR("base64")
      ),
    );
    await assertRejects(
      () => accountDelta(input, input.source, 17n, 9n),
      ERROR.BridgeFailure,
      "account fixture already exists",
    );
    assertEquals(
      input.entries.map((entry) => ({
        key: entry.key.toXDR("base64"),
        entry: entry.entry?.toXDR("base64"),
        ttl: entry.ttlEntry?.toXDR("base64"),
      })),
      before,
    );
  });
  it("lets Rust derive an omitted sequence from the captured ledger and preserves explicit overrides", async () => {
    for (
      const [ledger, override, expected] of [
        [0, undefined, 0n],
        [1, undefined, 4_294_967_296n],
        [100, undefined, 429_496_729_600n],
        [100, 0n, 0n],
        [100, 7n, 7n],
        [2_147_483_647, undefined, 9_223_372_032_559_808_512n],
      ] as const
    ) {
      const account = Keypair.fromRawEd25519Seed(
        new Uint8Array(32).fill(194),
      ).xdrAccountId();
      const key = xdr.LedgerKey.account(
        new xdr.LedgerKeyAccount({ accountId: account }),
      );
      const input = {
        ...residentInput(),
        sequence: ledger,
        entries: [{ key, entry: null }],
      };
      const result = await accountDelta(input, account, 17n, override);
      assertEquals(result.success, true);
      assertEquals(result.entries.length, 1);
      const created = result.entries[0].after;
      assert(created?.data.type === "account");
      assertEquals(created.lastModifiedLedgerSeq, ledger);
      assertEquals(created.data.value.seqNum, expected);
      assertEquals(created.data.value.balance, 17n);
      assertEquals(input.entries, [{ key, entry: null }]);
      assertEquals(input.sequence, ledger);
    }
  });
  it("rejects an overflowing creation ledger even with an explicit sequence override", async () => {
    const account = Keypair.fromRawEd25519Seed(
      new Uint8Array(32).fill(194),
    ).xdrAccountId();
    const key = xdr.LedgerKey.account(
      new xdr.LedgerKeyAccount({ accountId: account }),
    );
    const input = {
      ...residentInput(),
      sequence: 2_147_483_648,
      entries: [{ key, entry: null }],
    };
    for (const override of [undefined, 0n]) {
      await assertRejects(
        () => accountDelta(input, account, 17n, override),
        ERROR.BridgeFailure,
        "overflowed getStartingSequenceNumber",
      );
      assertEquals(input.entries, [{ key, entry: null }]);
    }
  });
  it("keeps authorization enforced unless an exact one-call fixture is supplied", async () => {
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
    const rejected = await hostDelta(input);
    assertEquals(rejected.success, false);
    assertEquals(rejected.before, rejected.after);
    const invocation = new xdr.SorobanAuthorizedInvocation({
      function: xdr.SorobanAuthorizedFunction
        .sorobanAuthorizedFunctionTypeContractFn(input.function.value),
      subInvocations: [],
    });
    const mocked = {
      ...input,
      mockAuth: [{ address: owner.toScAddress(), invocation }],
    };
    const missing = await assertRejects(
      () => hostDelta(mocked),
      UncapturedFixtureKeys,
    );
    assert(missing instanceof CORE_ERROR.CoreProviderError);
    assertEquals(missing.code, CORE_ERROR.Code.UNCAPTURED_FIXTURE_KEYS);
    assertEquals(
      CORE_ERROR.ERROR_TTO_COR[missing.code],
      UncapturedFixtureKeys,
    );
    assertEquals(
      missing.message,
      "host accessed an uncaptured key; import refused",
    );
    assert(missing.keys.length > 0);
    assertEquals(missing.meta.data.keyCount, missing.keys.length);
    assert(
      missing.keys.every((key) =>
        key.type === "contractData" &&
        key.value.key.type === "scvLedgerKeyNonce"
      ),
    );
    // The fixture capture has no nonce entry; the producer verifies this against Core.
    mocked.entries.push(...missing.keys.map((key) => ({ key, entry: null })));
    const accepted = await hostDelta(mocked);
    assertEquals(accepted.success, true);
    assert(accepted.entries.length > 0);
  });
  it("executes update/create/delete/TTL/no-op and rejects failing calls atomically", async () => {
    for (
      const [fn, args, changed] of [
        ["put", [xdr.ScVal.scvU32(77), xdr.ScVal.scvBool(false)], true],
        ["put", [xdr.ScVal.scvU32(55), xdr.ScVal.scvBool(true)], true],
        ["remove", [xdr.ScVal.scvBool(false)], true],
        ["extend", [
          xdr.ScVal.scvBool(false),
          xdr.ScVal.scvU32(10000),
          xdr.ScVal.scvU32(20000),
        ], true],
        ["get", [xdr.ScVal.scvBool(false)], false],
        ["extend_fail", [
          xdr.ScVal.scvBool(false),
          xdr.ScVal.scvU32(10000),
          xdr.ScVal.scvU32(20000),
        ], false],
      ] as const
    ) {
      const input = residentInput(fn, [...args]),
        before = input.entries.map((e) => e.entry?.toXDR("base64"));
      const result = await hostDelta(input);
      assertEquals(result.success, fn !== "extend_fail");
      assertEquals(result.entries.length > 0, changed);
      assertEquals(input.entries.map((e) => e.entry?.toXDR("base64")), before);
      if (!changed) assertEquals(result.before, result.after);
      if (fn === "put") {
        assert(
          result.entries.some((e) =>
            e.after?.data.type === "contractData" &&
            e.after.data.value.val.value === (args[0] as xdr.ScVal).value
          ),
        );
      }
    }
  });
  it("rejects incomplete reads, absent-data TTLs, expired entries and missing configuration", async () => {
    const input = residentInput();
    await assertRejects(
      () =>
        hostDelta({
          ...input,
          entries: input.entries.filter((e) =>
            e.key.type !== "contractData" ||
            e.key.value.key.type !== "scvSymbol" ||
            e.key.value.durability === xdr.ContractDataDurability.temporary
          ),
        }),
      Error,
      "uncaptured",
    );
    const present = input.entries.find((e) => e.entry && e.ttlEntry)!;
    await assertRejects(
      () => hostDelta({ ...input, entries: [{ ...present, entry: null }] }),
      Error,
      "absent data",
    );
    await assertRejects(
      () => hostDelta({ ...input, entries: [{ ...present, ttlEntry: null }] }),
      Error,
      "TTL required",
    );
    await assertRejects(
      () => hostDelta({ ...input, sequence: 10000000 }),
      Error,
      "expired",
    );
    await assertRejects(
      () => hostDelta({ ...input, settings: [] }),
      Error,
      "configuration",
    );
    await assertRejects(() =>
      hostDelta({ ...input, settings: [present.entry!] })
    );
  });
});
