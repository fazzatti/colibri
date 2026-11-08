import { createPendingTransactions } from "@/env/accounts/pending.ts";
import { createContracts } from "@/env/contracts/index.ts";
import { createAssets } from "@/env/assets/index.ts";
import type { Assets } from "@/env/assets/types.ts";
import { authInvocation, hostFunction } from "@/env/contracts/invocation.ts";
export { hostFunction } from "@/env/contracts/invocation.ts";
import { createStorage } from "@/env/storage/index.ts";
import { createTransactions } from "@/env/transactions/index.ts";
import { createAccountTransactions } from "@/env/accounts/transactions.ts";
import { createLedgerBatches } from "@/env/ledger/batches.ts";
import { createAccountBatches } from "@/env/accounts/batches.ts";
import { createTesting } from "@/env/testing/index.ts";
import type { ScopedInvoke } from "@/env/testing/world.ts";
import type { OperationWorld } from "@/env/world/request.ts";
import {
  type AccountFixtureWorld,
  createAccountFixtures,
} from "@/env/accounts/fixtures.ts";
import type { FixtureAccounts } from "@/env/accounts/types.ts";
import { decodeReceipt } from "@/env/contracts/receipt.ts";
import type { Transactions } from "@/env/transactions/types.ts";
import type { ResponseContext } from "@/env/engine/response.ts";
import type {
  LedgerEntry,
  LedgerKey,
  TransactionEnvelope,
} from "@/env/native-types.ts";
import type { HostFunction } from "@/env/native-types.ts";
import {
  Address,
  Keypair,
  nativeToScVal,
  scValToNative,
  xdr,
} from "stellar-sdk";
import { b64, hex, sha, vector } from "@/env/engine/codec.ts";
import { creationOptions } from "@/env/world/creation.ts";
import * as ERROR from "@/env/error.ts";
import {
  verifyEngineBytes,
  verifyEngineMetadata,
} from "@/env/engine/profiles.ts";
import {
  decodeSnapshot,
  defaultSource,
  encodeSnapshot,
  encodeState,
  retainHistory,
} from "@/env/world/snapshot.ts";
import type {
  Call,
  Capabilities,
  Contracts,
  Controls,
  EngineProfile,
  EnvOptions,
  ExecuteOptions,
  HistoryEntry,
  HostConfig,
  Inspection,
  Ledger,
  Receipt,
  Snapshot,
  Snapshots,
  Storage,
  Testing,
} from "@/env/types.ts";
import { pack, type Packet, WasmHost } from "@/env/engine/wire.ts";
import {
  type AccountCommitKind,
  type AccountHistory,
  type AccountHistoryPort,
  appendAccountHistory,
  bindAccountHistory,
  emptyAccountHistory,
  trimAccountHistory,
} from "@/env/world/account-history.ts";

export { Address, Keypair, nativeToScVal, scValToNative, xdr };
export { b64, hex, sha, unb64, vector } from "@/env/engine/codec.ts";
export { HostExecutionError, Unsupported } from "@/env/error.ts";
export type { Call, ExpectedAuth, Receipt, Snapshot } from "@/env/types.ts";

const encoder = new TextEncoder();
/** Prepare the complete proof roles before crossing the native boundary. */
function authorizationRequest(
  envelope: TransactionEnvelope,
  prestate?: LedgerEntry,
  operationPrestate?: LedgerEntry | null,
  feePayerPrestate?: LedgerEntry,
): { blobs: Uint8Array[]; context: string } {
  if (operationPrestate !== undefined && prestate === undefined) {
    throw new ERROR.InvalidArgument(
      "Operation authorization context requires the transaction-source prestate",
    );
  }
  const wrapper = envelope.type === "envelopeTypeTxFeeBump";
  const historical = prestate !== undefined;
  if (wrapper && historical) {
    if (feePayerPrestate === undefined || operationPrestate === undefined) {
      throw new ERROR.InvalidArgument(
        "Historical fee-bump proof requires all three account roles",
      );
    }
  } else if (feePayerPrestate !== undefined) {
    throw new ERROR.InvalidArgument(
      "Unexpected fee-payer authorization prestate",
    );
  }
  const blobs = [new Uint8Array(envelope.toXDR())];
  if (prestate !== undefined) blobs.push(new Uint8Array(prestate.toXDR()));
  if (feePayerPrestate !== undefined) {
    blobs.push(new Uint8Array(feePayerPrestate.toXDR()));
  }
  if (operationPrestate !== undefined) {
    blobs.push(
      operationPrestate === null
        ? new Uint8Array()
        : new Uint8Array(operationPrestate.toXDR()),
    );
  }
  return {
    blobs,
    context: authorizationContext(
      wrapper,
      historical,
      operationPrestate !== undefined,
    ),
  };
}

/** Ordinary and wrapped proofs have separate native context namespaces. */
function authorizationContext(
  wrapper: boolean,
  historical: boolean,
  operationContext: boolean,
): string {
  if (wrapper) {
    return historical
      ? "provided-fee-bump-prestates-v1"
      : "current-fee-bump-accounts";
  }
  if (operationContext) return "provided-prestates-v2";
  return historical ? "provided-prestate" : "current-account";
}

/** Native proof matching never changes the instance's authorization policy. */
function authorizationReply(
  packet: Packet,
  context: string,
  policy: "enforce" | "bypass",
): boolean {
  if (
    packet.meta.context !== context ||
    !["verified", "bypassed", "rejected"].includes(String(packet.meta.proof)) ||
    (packet.meta.proof === "bypassed" && policy !== "bypass") ||
    (packet.meta.proof === "verified" && policy !== "enforce")
  ) {
    throw new ERROR.BridgeFailure(
      "Invalid native authorization-context response",
    );
  }
  return packet.meta.proof !== "rejected";
}

const CAPABILITIES = new Set([
  "host-wasm",
  "host-auth",
  "recorded-auth-mock",
  "logical-snapshot",
  "resource-simulation",
  "ledger-info",
  "synthetic-cost-config",
  "storage-inspection",
  "deterministic-archive",
  "storage-restoration",
  "storage-ttl-extension",
  "rent-calculation",
  "captured-network-config",
  "modeled-soroban-transactions",
]);
/** A deterministic, isolated Soroban host world. It executes WASM, not canonical ledger transactions. */
export class HostEnv {
  private closed = false;
  private busy = false;
  private accountCounter = 0;
  private deployCounter = 0;
  private source: string;
  private scope?: symbol;
  private history: HistoryEntry[] = [];
  private accountJournal: AccountHistory | null = null;
  private initial!: Snapshot;
  private accountFixtureGuard?: AccountFixtureWorld["beforeWrite"];
  /** Explicit provider kind used by capability-aware adapters. */
  readonly kind: "portable" = "portable";
  /** Fixed provider capability checks. */
  readonly capabilities: Capabilities = {
    has: (name) => CAPABILITIES.has(name),
    require: (names) => {
      for (const name of names) {
        if (!CAPABILITIES.has(name)) throw new ERROR.Unsupported(name);
      }
    },
  };

  private constructor(
    private host: WasmHost,
    private wasm: Uint8Array,
    /** Signature domain of this isolated test world. */
    readonly networkPassphrase: string,
    private worldSeed: string,
    /** Exact, immutable selected engine tuple. */
    readonly profile: EngineProfile,
    private maxHistoryEntries: number,
    /** Immutable, independent creation-time authorization policies. */
    readonly auth: Readonly<
      { envelope: "enforce" | "bypass"; contract: "enforce" | "bypass" }
    >,
  ) {
    this.source = defaultSource(worldSeed);
  }

  /** Load a pinned engine and initialize an independent world with empty ledger storage. */
  static async create(options: EnvOptions = {}): Promise<HostEnv> {
    const {
      policy,
      profile,
      installation,
      network,
      enforceTimeout,
      seed,
      maximum,
    } = creationOptions(options);
    const wasm = (options.wasm ?? await profile.load()).slice();
    verifyEngineBytes(profile, wasm);
    const host = await WasmHost.create(wasm);
    try {
      const metadata = host.request({ op: "metadata" });
      verifyEngineMetadata(profile, metadata);
      const supportsAuthPolicy =
        metadata.meta.envelopeAuthPolicy === "explicit-policy-v1";
      const supportsContractAuthPolicy =
        metadata.meta.contractAuthPolicy === "explicit-policy-v1";
      if (policy.envelope === "bypass" && !supportsAuthPolicy) {
        throw new ERROR.Unsupported(
          "Selected engine lacks explicit envelope authorization policy",
        );
      }
      if (policy.contract === "bypass" && !supportsContractAuthPolicy) {
        throw new ERROR.Unsupported(
          "Selected engine lacks explicit contract authorization policy",
        );
      }
      if (
        installation &&
        metadata.meta.networkSettingsInstallation !== "empty-world-v1"
      ) {
        throw new ERROR.Unsupported(
          "Selected engine lacks complete settings installation",
        );
      }
      host.request({ op: "init" });
      host.request({
        op: "configure",
        patch: {
          enforce_timeout: enforceTimeout,
          ...(supportsAuthPolicy ? { envelope_auth: policy.envelope } : {}),
          ...(supportsContractAuthPolicy
            ? { contract_auth: policy.contract }
            : {}),
          network: Array.from(sha(encoder.encode(network))),
          seed: Array.from(sha(encoder.encode(seed))),
        },
      });
      if (supportsContractAuthPolicy) {
        const state = host.request({ op: "export" });
        if (
          (state.meta.config as HostConfig | undefined)?.contract_auth !==
            policy.contract
        ) {
          throw new ERROR.EngineError(
            "Selected engine did not install the contract authorization policy",
          );
        }
      }
      if (installation) {
        const actual = host.request(
          installation.request.meta,
          installation.request.blobs,
        );
        if (
          hex(pack(actual.meta, actual.blobs)) !==
            hex(pack(installation.expected.meta, installation.expected.blobs))
        ) {
          throw new ERROR.BridgeFailure(
            "Installed native settings differ from their prepared inputs",
          );
        }
      }
      const env = new HostEnv(
        host,
        wasm,
        network,
        seed,
        profile,
        maximum,
        policy,
      );
      env.initial = await env.snapshots.capture();
      return env;
    } catch (cause) {
      host.dispose();
      throw cause;
    }
  }

  /** Run a callback in a fresh world and always dispose it, including callback failures. */
  static async use<T>(
    options: EnvOptions,
    callback: (env: HostEnv) => T | Promise<T>,
  ): Promise<T> {
    const env = await HostEnv.create(options);
    try {
      return await callback(env);
    } finally {
      await env.dispose();
    }
  }

  /** Validate lifecycle and exact scope ownership, including stale scope handles. */
  private check(token?: symbol): void {
    if (this.closed) throw new ERROR.Disposed();
    if (this.scope !== token) throw new ERROR.Busy();
  }
  /** Assert direct operation/disposal readiness without changing raw world state. @internal */
  assertAvailable(): void {
    this.check();
    if (this.busy) throw new ERROR.Busy();
  }
  /** Attach a facade's fixture ownership policy without exposing it in the raw RPC port. @internal */
  setAccountFixtureGuard(guard: AccountFixtureWorld["beforeWrite"]): void {
    this.assertAvailable();
    this.accountFixtureGuard = guard;
  }
  /** Native account changes retained for an attached model's history validation. @internal */
  readonly accountHistory: AccountHistoryPort = {
    enable: () =>
      this.atomic(() => {
        this.accountJournal ??= emptyAccountHistory();
      }),
    read: () => this.atomic(() => structuredClone(this.accountJournal)),
    trim: (first) =>
      this.atomic(() => {
        if (this.accountJournal) {
          this.accountJournal = trimAccountHistory(this.accountJournal, first);
        }
      }),
    bind: (id, kind, envelopeSha256, batchSha256) =>
      this.atomic(() => {
        const before = this.accountJournal;
        if (!before) {
          throw new ERROR.Unsupported("Account history is not enabled");
        }
        try {
          this.accountJournal = bindAccountHistory(
            before,
            id,
            kind,
            envelopeSha256,
            batchSha256,
          );
          this.captureSnapshot();
        } catch (cause) {
          this.accountJournal = before;
          throw cause;
        }
      }),
  };
  /** Detached initial world used when a bound facade resets its complete model. @internal */
  initialSnapshot(): Snapshot {
    this.check();
    return { bytes: this.initial.bytes.slice() };
  }
  /** Guard one synchronous world operation and normalize argument failures. */
  private atomic<T>(fn: () => T, token?: symbol): T {
    this.check(token);
    if (this.busy) throw new ERROR.Busy();
    this.busy = true;
    try {
      return fn();
    } catch (cause) {
      if (cause instanceof ERROR.EnvError) throw cause;
      throw new ERROR.InvalidArgument("Invalid HostEnv request", cause);
    } finally {
      this.busy = false;
    }
  }
  /** Roll back an adapter/schema failure after a staged Rust mutation was published. */
  private committed<T>(
    fn: () => T,
    token?: symbol,
    kind: AccountCommitKind = "direct",
  ): T {
    return this.atomic(() => {
      const before = this.rawState();
      const history = this.history.slice();
      const journal = this.accountJournal;
      const counters = [this.accountCounter, this.deployCounter];
      try {
        const result = fn();
        const after = this.rawState();
        this.accountJournal = appendAccountHistory(
          journal,
          before,
          after,
          kind,
        );
        this.captureSnapshot(after);
        return result;
      } catch (cause) {
        this.restoreState(before);
        this.history = history;
        this.accountJournal = journal;
        [this.accountCounter, this.deployCounter] = counters;
        throw cause;
      }
    }, token);
  }
  /** Narrow services for domain adapters; no public facade or RPC ownership here. */
  private operationWorld(kind: AccountCommitKind = "direct"): OperationWorld {
    return {
      atomic: (action) => this.atomic(action),
      committed: (action) => this.committed(action, undefined, kind),
      request: (meta, blobs) => this.host.request(meta, blobs),
      context: () => this.responseContext(),
      keyBlobs: (keys) => this.keyBlobs(keys),
      state: () => this.rawState(),
      networkPassphrase: () => this.networkPassphrase,
      recordTransaction: (receipt) => {
        this.history = retainHistory([...this.history, {
          sequence: receipt.basis.ledger,
          eventXdr: receipt.events.map((event) => b64(event.toXDR())),
        }], this.maxHistoryEntries);
      },
    };
  }
  /** Identity for a decoded response, read under the current exclusive guard. */
  private responseContext(): ResponseContext {
    return {
      engineId: this.profile.id,
      protocol: this.profile.protocol,
      sequence: this.config().sequence,
    };
  }
  /** Detach public native keys before crossing the binary bridge. */
  private keyBlobs(keys: readonly LedgerKey[]): Uint8Array[] {
    if (!Array.isArray(keys)) {
      throw new ERROR.InvalidArgument("Storage keys must be an array");
    }
    return keys.map((key) => new Uint8Array(key.toXDR()));
  }
  /** Export the current Rust world without mutating it. */
  private rawState(): Packet {
    return this.host.request({ op: "export" });
  }
  /** Read detached host configuration from the trusted pinned engine. */
  private config(): HostConfig {
    return this.rawState().meta.config as HostConfig;
  }
  /** Import a prevalidated logical world through the atomic Rust boundary. */
  private restoreState(packet: Packet): void {
    this.validatePolicy(packet);
    this.host.request({ ...packet.meta, op: "import" }, packet.blobs);
  }
  /** Snapshot bytes cannot silently change this instance's creation-time authority. */
  private validatePolicy(packet: Packet): void {
    const config = packet.meta.config as HostConfig | undefined;
    if ((config?.envelope_auth ?? "enforce") !== this.auth.envelope) {
      throw new ERROR.SnapshotError(
        "Snapshot envelope authorization policy differs from this instance",
      );
    }
    if ((config?.contract_auth ?? "enforce") !== this.auth.contract) {
      throw new ERROR.SnapshotError(
        "Snapshot contract authorization policy differs from this instance",
      );
    }
  }
  /** Ask Rust to validate ledger identity, TTL and XDR without committing. */
  private validateState(packet: Packet): void {
    try {
      this.validatePolicy(packet);
      this.host.request({ ...packet.meta, op: "validate" }, packet.blobs);
    } catch (cause) {
      throw new ERROR.SnapshotError("Invalid logical ledger snapshot", cause);
    }
  }
  /** Require a Classic account source for the host boundary. */
  private accountId(address: string): xdr.AccountId {
    const a = Address.fromString(address).toScAddress();
    if (a.type !== "scAddressTypeAccount") {
      throw new ERROR.InvalidArgument("Source must be a Classic G-address");
    }
    return a.value as xdr.AccountId;
  }
  /** Retain the newest committed records within the count and byte limits. */
  private record(receipt: Receipt): void {
    if (this.maxHistoryEntries === 0) return;
    this.history.push({
      sequence: receipt.packet.meta.sequence as number,
      eventXdr: receipt.events.map((e) => b64(e.toXDR())),
    });
    this.history = retainHistory(this.history, this.maxHistoryEntries);
  }

  /** Execute a coarse typed-XDR host request. This deliberately does not charge fees or apply a transaction envelope. */
  execute(
    fn: HostFunction,
    options: ExecuteOptions = {},
    token?: symbol,
  ): Receipt {
    const guard = options.simulate || options.commit === false
      ? this.atomic.bind(this)
      : this.committed.bind(this);
    return guard(() => {
      const blobs = [
        fn.toXDR(),
        this.accountId(options.source ?? this.source).toXDR(),
        vector((options.auth ?? []).map((a) => a.toXDR())),
      ];
      const expectedAuth = options.controls?.expected?.map((e) => ({
        address:
          blobs.push(Address.fromString(e.address).toScAddress().toXDR()) - 1,
        invocation:
          blobs.push(authInvocation(e.invocation, e.children).toXDR()) - 1,
      }));
      const result = this.host.request({
        op: options.simulate ? "simulate" : "invoke",
        authMode: options.controls?.authMode ?? "enforce",
        useUpgradedAuth: options.controls?.useUpgradedAuth ?? false,
        commit: options.commit ?? true,
        ...(expectedAuth === undefined ? {} : { expectedAuth }),
      }, blobs);
      if (!result.meta.success) throw new ERROR.HostExecutionError(result);
      const receipt = decodeReceipt(result);
      if (!options.simulate && options.commit !== false) this.record(receipt);
      return receipt;
    }, token);
  }

  /** Native fixture state; the facade adds normal Colibri account conveniences. */
  readonly accounts: FixtureAccounts = createAccountFixtures({
    atomic: (action) => this.atomic(action),
    committed: (action) => this.committed(action),
    request: (meta, blobs) => this.host.request(meta, blobs),
    accountId: (address) => this.accountId(address),
    seed: () => this.worldSeed,
    counter: () => this.accountCounter,
    setCounter: (value) => {
      this.accountCounter = value;
    },
    beforeWrite: (address, existingSequence, sequence) =>
      this.accountFixtureGuard?.(address, existingSequence, sequence),
  });

  /** Direct SAC setup delegates entirely to the native SDK and pinned host. */
  readonly assets: Assets = createAssets({
    assertAvailable: () => this.assertAvailable(),
    execute: (fn, options) => this.execute(fn, options),
  });

  /** Direct contract adapters share one raw engine and guarded execution path. */
  readonly contracts: Contracts = createContracts({
    execute: (fn, options) => this.execute(fn, options),
    invoke: (call) => this.invoke(call),
    assertAvailable: () => this.assertAvailable(),
    deployCounter: () => this.deployCounter,
    setDeployCounter: (value) => {
      this.deployCounter = value;
    },
    source: () => this.source,
    seed: () => this.worldSeed,
  });
  /** Route direct and scoped calls through one binary execution boundary. */
  private invoke(call: Call, token?: symbol, controls?: Controls): Receipt {
    return this.execute(hostFunction(call), {
      source: call.source,
      auth: call.auth,
      controls,
    }, token);
  }

  /** Host ledger context; canonical ledger close and protocol upgrades require Core. */
  readonly ledger: Ledger = {
    info: () => {
      this.check();
      const c = this.config();
      return {
        sequence: c.sequence,
        timestamp: BigInt(c.timestamp),
        protocol: c.protocol,
      };
    },
    close: () =>
      Promise.reject(
        new ERROR.Unsupported(
          "Canonical ledger close requires Core; use testing.ledger.set or RpcModel.close for explicit fixtures",
        ),
      ),
    upgrade: (_version) =>
      Promise.reject(
        new ERROR.Unsupported(
          "Portable engines have a fixed protocol; select a separate explicit profile",
        ),
      ),
  };
  /** Native storage/lifecycle adapter; Rust owns every storage transition. */
  readonly storage: Storage = createStorage(this.operationWorld());
  /** Native signed envelope adapter for the selected Soroban subset. */
  readonly transactions: Transactions = createTransactions(
    this.operationWorld("soroban"),
  );
  /** @internal Canonical Classic creation ingress for the normal RPC route. */
  readonly creationTransactions = createAccountTransactions(
    this.operationWorld("classic"),
  );
  /** @internal Rust decisions for the scripted RPC source slot and fee commitments. */
  readonly pendingTransactions = createPendingTransactions(
    this.operationWorld(),
  );
  /** @internal Native preview/commit/replay; requires the explicit engine capability and context. */
  readonly creationBatches = createAccountBatches(
    this.operationWorld("classic-batch"),
  );
  /** @internal Whole native mixed-set planning, settlement and replay. */
  readonly ledgerBatches = createLedgerBatches(
    this.operationWorld("ledger-batch"),
  );
  /** Pure native proof matching for RPC persistence, separate from transaction admission. @internal */
  async verifyAuthorizationProof(
    envelope: TransactionEnvelope,
    prestate?: LedgerEntry,
    operationPrestate?: LedgerEntry | null,
    feePayerPrestate?: LedgerEntry,
  ): Promise<boolean> {
    return await this.atomic(() => {
      const { blobs, context } = authorizationRequest(
        envelope,
        prestate,
        operationPrestate,
        feePayerPrestate,
      );
      const packet = this.host.request({ op: "verify_authorization" }, blobs);
      return authorizationReply(packet, context, this.auth.envelope);
    });
  }
  /** Pure native account-phase replay; it does not certify historical provenance.
   * @internal */
  async verifySignerCleanup(
    envelope: TransactionEnvelope,
    changes: readonly xdr.LedgerEntryChange[],
    context: {
      ledger: number;
      timestamp: bigint;
      source: LedgerEntry;
      payer: LedgerEntry;
      actor: LedgerEntry | null;
    },
  ): Promise<boolean> {
    return await this.atomic(() => {
      // Transport first external STATE entries verbatim; Rust derives exactly
      // which sponsors belong to the original inner/outer signing domains.
      const roles = new Set(
        [context.source, context.payer, context.actor].flatMap((entry) =>
          entry?.data.type === "account"
            ? [b64(entry.data.value.accountId.toXDR())]
            : []
        ),
      );
      const sponsors = new Map<string, LedgerEntry>();
      for (const change of changes) {
        if (
          change.type !== "ledgerEntryState" ||
          change.value.data.type !== "account"
        ) continue;
        const id = b64(change.value.data.value.accountId.toXDR());
        if (!roles.has(id) && !sponsors.has(id)) sponsors.set(id, change.value);
      }
      // Extended role-only histories use a separate bounded native proof.
      // Rust derives sponsorship/roles and replays every transition; length is
      // only a transport selector, never an authority claim.
      const version = sponsors.size ? 2 : changes.length > 8 ? 3 : 1;
      const packet = this.host.request({
        op: "verify_signer_cleanup",
        version,
        ledger: context.ledger,
        timestamp: context.timestamp.toString(),
      }, [
        new Uint8Array(envelope.toXDR()),
        xdr.encodeArray(xdr.LedgerEntryChange, [...changes]),
        new Uint8Array(context.source.toXDR()),
        new Uint8Array(context.payer.toXDR()),
        context.actor === null
          ? new Uint8Array()
          : new Uint8Array(context.actor.toXDR()),
        ...[...sponsors.values()].map((entry) => new Uint8Array(entry.toXDR())),
      ]);
      if (
        packet.meta.proof !== `preapply-accounts-v${version}` ||
        typeof packet.meta.verified !== "boolean" || packet.blobs.length !== 0
      ) {
        throw new ERROR.BridgeFailure("Invalid native signer cleanup response");
      }
      return packet.meta.verified;
    });
  }
  /** Complete JS envelope; Rust owns archive, configuration and payer state within engine bytes. */
  private captureSnapshot(state = this.rawState()): Snapshot {
    return encodeSnapshot({
      schema: 4,
      backend: "portable",
      profile: {
        id: this.profile.id,
        sha256: this.profile.sha256,
        bridgeVersion: this.profile.bridgeVersion,
      },
      networkPassphrase: this.networkPassphrase,
      worldSeed: this.worldSeed,
      accountCounter: this.accountCounter,
      deployCounter: this.deployCounter,
      maxHistoryEntries: this.maxHistoryEntries,
      history: this.history,
      accountHistory: this.accountJournal,
      engine: encodeState(state),
    });
  }
  /** Snapshot persistence validates both JS identity and actual Rust ledger data. */
  readonly snapshots: Snapshots<HostEnv> = {
    capture: async () => await this.atomic(() => this.captureSnapshot()),
    export: async (snapshot) =>
      (await this.snapshots.import(snapshot.bytes)).bytes,
    import: async (bytes) =>
      await this.atomic(() => {
        const { state } = decodeSnapshot(
          bytes,
          this.networkPassphrase,
          this.profile,
        );
        this.validateState(state);
        return { bytes: bytes.slice() };
      }),
    restore: async (snapshot) =>
      await this.atomic(() => {
        const { payload: p, state, defaultSource: source } = decodeSnapshot(
          snapshot.bytes,
          this.networkPassphrase,
          this.profile,
        );
        this.restoreState(state);
        this.worldSeed = p.worldSeed;
        this.source = source;
        this.accountCounter = p.accountCounter;
        this.deployCounter = p.deployCounter;
        this.maxHistoryEntries = p.maxHistoryEntries;
        this.history = p.history;
        this.accountJournal = p.accountHistory;
      }),
    fork: async (snapshot) => {
      this.check();
      const material = decodeSnapshot(
        snapshot.bytes,
        this.networkPassphrase,
        this.profile,
      );
      const detached = { bytes: snapshot.bytes.slice() };
      this.validateState(material.state);
      const env = await HostEnv.create({
        auth: this.auth,
        enforceTimeout:
          (material.state.meta.config as HostConfig).enforce_timeout,
        profile: this.profile,
        wasm: this.wasm,
        seed: material.payload.worldSeed,
        networkPassphrase: this.networkPassphrase,
        maxHistoryEntries: material.payload.maxHistoryEntries,
      });
      try {
        await env.snapshots.restore(detached);
        return env;
      } catch (cause) {
        await env.dispose();
        throw cause;
      }
    },
  };

  /** Keep scope tokens and rollback state with the raw world that owns them. */
  private async withScope<T>(
    callback: (invoke: ScopedInvoke) => T | Promise<T>,
    rollbackOnError = false,
  ): Promise<T> {
    this.check();
    const before = rollbackOnError ? this.rawState() : undefined;
    const history = this.history.slice();
    const journal = this.accountJournal;
    const token = Symbol();
    this.scope = token;
    try {
      return await callback((call, controls) =>
        this.invoke(call, token, controls)
      );
    } catch (cause) {
      if (before) {
        this.restoreState(before);
        this.history = history;
        this.accountJournal = journal;
      }
      throw cause;
    } finally {
      this.scope = undefined;
    }
  }

  /** Explicit test policies share the same world guard and rollback boundary. */
  readonly testing: Testing = createTesting({
    ...this.operationWorld(),
    check: () => this.check(),
    config: () => this.config(),
    withScope: (callback, rollbackOnError) =>
      this.withScope(callback, rollbackOnError),
  });

  /** Restore the original empty world, counters and configuration for repeatable test setup. */
  async reset(): Promise<void> {
    await this.snapshots.restore(this.initial);
  }
  /** Obtain detached inspection data; modifications cannot mutate the running world. */
  inspect(): Inspection {
    this.check();
    return {
      engine: this.profile,
      host: this.host.timings,
      memoryBytes: this.host.memoryBytes,
      history: structuredClone(this.history),
      config: this.config(),
    };
  }
  /** Release the instance and retained state. Idempotent, but rejects inside an active scope. */
  dispose(): Promise<void> {
    if (this.scope || this.busy) return Promise.reject(new ERROR.Busy());
    this.host.dispose();
    this.wasm = new Uint8Array(0);
    this.history = [];
    this.accountJournal = null;
    this.initial = { bytes: new Uint8Array(0) };
    this.closed = true;
    return Promise.resolve();
  }
}
