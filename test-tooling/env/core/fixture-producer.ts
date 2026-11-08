import { Keypair, xdr } from "stellar-sdk";
import * as ERROR from "@/env/core/error.ts";
import { copyEntryKeys } from "@/env/core/entries.ts";
import {
  accountDelta,
  hostDelta,
  UncapturedFixtureKeys,
} from "@/env/core/fixture-host.ts";
import { FixtureCandidate } from "@/env/core/fixture-candidate.ts";
import {
  fixtureConfiguration,
  fixtureLatest,
  validateFixtureState,
} from "@/env/core/fixture-state.ts";
import { ledger } from "@/env/core/metadata.ts";
import { validateState } from "@/env/core/state.ts";
import { uint32, validateManifest } from "@/env/core/validation.ts";
import type {
  CoreAccountId,
  CoreEnvOptions,
  CoreHostFunction,
  CoreLedgerKey,
  CoreScAddress,
  CoreSorobanAuthorizationEntry,
  CoreSorobanAuthorizedInvocation,
  CoreStateSnapshot,
} from "@/env/core/types.ts";
import type {
  CoreFixtureSnapshot,
  CoreStorageFixtureResult,
} from "@/env/core/fixture-types.ts";
export type { CoreStorageFixtureResult } from "@/env/core/fixture-types.ts";
/** Exact native XDR inputs for a fee-free, fixed-ledger resident host call. */
export interface CoreFixtureCall {
  /** Caller-selected source identity: explicit fixture impersonation, not signature verification. */
  source: CoreAccountId;
  /** Actual host function executed by the pinned Soroban host. */
  function: CoreHostFunction;
  /** Complete read set including absent keys. Uncaptured access rejects publication. */
  keys: readonly CoreLedgerKey[];
  /** Signed address authorization verified by the actual host; include account/nonce keys in the read set. */
  auth?: readonly CoreSorobanAuthorizationEntry[];
  /** Explicit one-call authorization fixture. Every recorded root must match exactly; no envelope bypass. */
  mockAuth?: readonly {
    /** Exact authorizing account or contract address. */
    address: CoreScAddress;
    /** Exact root and ordered child invocation tree. */
    invocation: CoreSorobanAuthorizedInvocation;
  }[];
}
/** Explicit pinned standalone delta-import runtime, separately from the saved pair. */
export type CoreFixtureProducerOptions = Omit<
  CoreEnvOptions,
  | "rpc"
  | "protocolVersion"
  | "networkPassphrase"
  | "firstCloseTime"
  | "testingHighLimits"
>;

/** Actual host output; metadata indexes the typed XDR blobs. */
export interface CoreFixtureExecution {
  /** Host execution/resource/auth diagnostics, without JSON conversion of XDR values. */
  meta: Record<string, unknown>;
  /** Exact host XDR buffers referenced by metadata. */
  blobs: Uint8Array[];
}
/** Completed direct fixture call; failures and no-ops retain the exact parent snapshot. */
export interface CoreFixtureResult {
  /** Actual host call outcome. */
  success: boolean;
  /** True only when a changed native checkpoint was produced. */
  changed: boolean;
  /** Independent saved revision, or unchanged parent for a failed/no-op call. */
  snapshot: CoreStateSnapshot | CoreFixtureSnapshot;
  /** Actual pinned-host result. */
  result: CoreFixtureExecution;
}
function parentState(value: unknown): CoreStateSnapshot | CoreFixtureSnapshot {
  return (value as { schema?: unknown })?.schema ===
      "colibri.core.fixture-state/1"
    ? validateFixtureState(value)
    : validateState(value).snapshot;
}
function envelope(
  state: CoreStateSnapshot | CoreFixtureSnapshot,
): xdr.LedgerCloseMeta {
  let current = state;
  while (
    !current.recordsXdr.length &&
    current.schema === "colibri.core.fixture-state/1"
  ) current = current.previous;
  return xdr.LedgerCloseMeta.fromXDR(current.recordsXdr.at(-1)!, "base64");
}
function fixtureAuthorization(call: CoreFixtureCall) {
  if (
    (call.auth !== undefined && call.mockAuth !== undefined) ||
    (call.auth !== undefined &&
      (!Array.isArray(call.auth) || call.auth.length > 64)) ||
    (call.mockAuth !== undefined &&
      (!Array.isArray(call.mockAuth) || call.mockAuth.length > 64))
  ) {
    throw new ERROR.INVALID_CONFIGURATION(
      "Supply at most 64 signed auth entries or exact mock trees, never both.",
    );
  }
  const auth = call.auth?.map((entry) =>
    xdr.SorobanAuthorizationEntry.fromXDR(entry.toXDR())
  );
  const mockAuth = call.mockAuth?.map((entry) => ({
    address: xdr.ScAddress.fromXDR(entry.address.toXDR()),
    invocation: xdr.SorobanAuthorizedInvocation.fromXDR(
      entry.invocation.toXDR(),
    ),
  }));
  return { auth, mockAuth };
}
function canCaptureMockNonce(
  error: unknown,
  keys: readonly CoreLedgerKey[],
  mockAuth: CoreFixtureCall["mockAuth"],
): error is UncapturedFixtureKeys {
  if (
    !(error instanceof UncapturedFixtureKeys) || !mockAuth ||
    keys.length + error.keys.length > 200
  ) return false;
  return !error.keys.some((key) =>
    key.type !== "contractData" ||
    key.value.key.type !== "scvLedgerKeyNonce" ||
    key.value.durability !== xdr.ContractDataDurability.temporary ||
    !mockAuth.some((entry) =>
      entry.address.toXDR("base64") === key.value.contract.toXDR("base64")
    )
  );
}

/**
 * Produce an independent synthetic revision with real host execution and Core buckets.
 * This producer supports Protocol 29 resident contract/account effects with an explicit complete read set.
 * The supplied Core must implement the qualified colibri-import-delta extension.
 * No live world, transaction, fee, source sequence, ledger or clock is advanced.
 * The saved Core/RPC manifests are retained; fromState verifies the resulting pair.
 */
export async function produceCoreFixture(
  value: unknown,
  call: CoreFixtureCall,
  options: CoreFixtureProducerOptions,
): Promise<CoreFixtureResult> {
  const keys = copyEntryKeys(call.keys),
    source = xdr.AccountId.fromXDR(call.source.toXDR()),
    fn = xdr.HostFunction.fromXDR(call.function.toXDR());
  const { auth, mockAuth } = fixtureAuthorization(call);
  const sourceKey = xdr.LedgerKey.account(
    new xdr.LedgerKeyAccount({ accountId: source }),
  );
  if (!keys.some((key) => key.toXDR("base64") === sourceKey.toXDR("base64"))) {
    keys.push(sourceKey);
  }
  if (
    new Set(keys.map((key) => key.toXDR("base64"))).size !== keys.length ||
    keys.length > 200
  ) {
    throw new ERROR.INVALID_CONFIGURATION(
      "Fixture read keys must be unique and bounded.",
    );
  }
  return await withFixtureCandidate(
    value,
    options,
    async (candidate, previous) => {
      const execute = async () =>
        hostDelta({
          ...await candidate.input(keys, source, fn),
          auth,
          mockAuth,
        });
      let delta;
      try {
        delta = await execute();
      } catch (error) {
        // Recording authorization selects its nonce inside the actual host. Read
        // those exact generated keys from Core, then rerun at the same checkpoint.
        // Other missing dependencies still require an explicit complete read set.
        if (!canCaptureMockNonce(error, keys, mockAuth)) throw error;
        keys.push(...error.keys);
        delta = await execute();
      }
      if (!delta.success || !delta.entries.length) {
        return {
          success: delta.success,
          changed: false,
          snapshot: previous,
          result: delta.result,
        };
      }
      return {
        success: true,
        changed: true,
        snapshot: await candidate.apply(delta),
        result: delta.result,
      };
    },
  );
}

async function withFixtureCandidate<T>(
  value: unknown,
  options: CoreFixtureProducerOptions,
  action: (
    candidate: FixtureCandidate,
    previous: CoreStateSnapshot | CoreFixtureSnapshot,
  ) => Promise<T>,
): Promise<T> {
  options = structuredClone(options);
  options.manifest = validateManifest(options.manifest);
  const previous = parentState(value);
  const config = previous.schema === "colibri.core.state/1"
    ? previous.checkpoint
    : fixtureConfiguration(previous);
  const before = previous.schema === "colibri.core.state/1"
    ? ledger(envelope(previous))
    : fixtureLatest(previous);
  if (
    before.protocolVersion !== 29 || !options.manifest.protocols.includes(29) ||
    !config.rpcManifest ||
    config.manifest.testRuntime !== "colibri-overlay-v1" ||
    options.manifest.testRuntime !== "colibri-standalone-v1" ||
    options.manifest.provenance.revision !== config.manifest.provenance.revision
  ) {
    throw new ERROR.UNSUPPORTED_CAPABILITY(
      "Fixture production requires a same-source Protocol 29 standalone delta runtime and a paired overlay snapshot.",
    );
  }
  const timeout = uint32(options.startupTimeoutMs ?? 10000, "startupTimeoutMs");
  const requestTimeout = uint32(
    options.requestTimeoutMs ?? 5000,
    "requestTimeoutMs",
  );
  if (
    !timeout || timeout > 0x7fffffff || !requestTimeout ||
    requestTimeout > 0x7fffffff
  ) throw new ERROR.INVALID_CONFIGURATION("Invalid fixture deadlines.");
  const candidate = await FixtureCandidate.create({
    previous,
    config,
    before,
    envelope: envelope(previous),
  }, {
    ...options,
    protocolVersion: 29,
    networkPassphrase: config.networkPassphrase,
    startupTimeoutMs: timeout,
    requestTimeoutMs: requestTimeout,
  });
  try {
    return await action(candidate, previous);
  } finally {
    await candidate.dispose();
  }
}

/** New public-only funded identity; no key is discovered or generated. */
export interface CoreAccountFixtureOptions {
  /** Canonical G-address for an account which must not already exist. */
  address: string;
  /** Exact nonnegative signed-64-bit stroop balance. */
  balanceStroops: bigint;
  /** Explicit fixture override; omission uses the captured ledger's canonical starting sequence. */
  sequence?: bigint;
}

/** Insert a new account using the Rust fixture constructor and native Core persistence. */
export async function produceCoreAccountFixture(
  value: unknown,
  account: CoreAccountFixtureOptions,
  options: CoreFixtureProducerOptions,
): Promise<CoreFixtureResult> {
  const identity = Keypair.fromPublicKey(account.address).xdrAccountId();
  const balance = account.balanceStroops, sequence = account.sequence;
  for (
    const number of [balance, ...(sequence === undefined ? [] : [sequence])]
  ) {
    if (
      typeof number !== "bigint" || number < 0n || number > 0x7fffffffffffffffn
    ) {
      throw new ERROR.INVALID_CONFIGURATION(
        "Account fixtures require nonnegative signed-64-bit balance and sequence.",
      );
    }
  }
  const key = xdr.LedgerKey.account(
    new xdr.LedgerKeyAccount({ accountId: identity }),
  );
  return await withFixtureCandidate(value, options, async (candidate) => {
    const state = await candidate.capture([key]);
    if (state.entries[0].entry) {
      throw new ERROR.INVALID_CONFIGURATION("Account fixture already exists.");
    }
    const delta = await accountDelta(state, identity, balance, sequence);
    return {
      success: true,
      changed: true,
      snapshot: await candidate.apply(delta),
      result: delta.result,
    };
  });
}

/** Explicit selective native fixture maintenance, without transaction settlement. */
export interface CoreStorageFixtureOptions {
  /** Expired persistent entries archive; expired temporary entries are discarded. Restore accepts persistent entries only. */
  operation: "archiveExpired" | "restore";
  /** One to 32 unique contract data/code keys. */
  keys: readonly CoreLedgerKey[];
}
/** Archive or restore selected native storage at exactly the saved ledger/time. */
export async function produceCoreStorageFixture(
  value: unknown,
  storage: CoreStorageFixtureOptions,
  options: CoreFixtureProducerOptions,
): Promise<CoreStorageFixtureResult> {
  const keys = copyEntryKeys(storage.keys), operation = storage.operation;
  if (
    !["archiveExpired", "restore"].includes(operation) || !keys.length ||
    keys.length > 32 ||
    new Set(keys.map((k) => k.toXDR("base64"))).size !== keys.length ||
    keys.some((k) => k.type !== "contractData" && k.type !== "contractCode")
  ) {
    throw new ERROR.INVALID_CONFIGURATION(
      "Expected a native storage operation and 1 to 32 unique contract keys.",
    );
  }
  return await withFixtureCandidate(
    value,
    options,
    async (candidate) => await candidate.maintain(operation, keys),
  );
}
