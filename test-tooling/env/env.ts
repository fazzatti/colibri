import type { EnvNetworkConfig } from "@/env/network/types.ts";
import { adaptAccounts } from "@/env/accounts/index.ts";
import type { Accounts } from "@/env/accounts/types.ts";
import type { Assets } from "@/env/assets/types.ts";
import * as ERROR from "@/env/error.ts";
import type { HostFunction } from "@/env/native-types.ts";
import { createNetworkConnection } from "@/env/network/connection.ts";
import { RpcModel } from "@/env/rpc/model.ts";
import { decodeSnapshot as decodeRpcSnapshot } from "@/env/rpc/snapshot.ts";
import type { RpcOptions, RpcSnapshot } from "@/env/rpc/types.ts";
import type { Transactions } from "@/env/transactions/types.ts";
import type {
  Capabilities,
  Contracts,
  EngineProfile,
  EnvOptions,
  ExecuteOptions,
  Inspection,
  Ledger,
  Receipt,
  Snapshot,
  Snapshots,
  Storage,
  Testing,
} from "@/env/types.ts";
import { HostEnv } from "@/env/world/host-env.ts";
import { rpcOwnerAccess, type RpcOwnerHooks } from "@/env/world/port.ts";
import { snapshotKind } from "@/env/world/snapshot-kind.ts";

export {
  Address,
  hostFunction,
  Keypair,
  nativeToScVal,
  scValToNative,
  xdr,
} from "@/env/world/host-env.ts";
export { b64, hex, sha, unb64, vector } from "@/env/engine/codec.ts";
export { HostExecutionError, Unsupported } from "@/env/error.ts";
export type { Call, ExpectedAuth, Receipt, Snapshot } from "@/env/types.ts";

/** @internal Exact public RpcModel identity; the Env does not wrap its SDK client. */
export type EnvRpcController = RpcModel<Env>;

/** An isolated real-host world with one optional model connection for normal Colibri clients. */
export class Env {
  private owner?: RpcModel<Env>;
  private network?: EnvNetworkConfig;
  private readonly connectionIdentity = `colibri-env:${crypto.randomUUID()}`;
  private transition = false;
  private binding = false;
  private disposed = false;
  private readonly rpcOptions: Readonly<RpcOptions>;
  /** Explicit portable provider kind. */
  readonly kind: "portable" = "portable";
  /** Generated and registered account fixtures with normal Colibri conveniences. */
  readonly accounts: Accounts;
  /** Explicit direct-host native/issued SAC deployment, without transaction fee settlement. */
  readonly assets: Assets = {
    deploySAC: async (asset) =>
      await this.direct(() => this.world.assets.deploySAC(asset)),
  };

  private constructor(
    private readonly world: HostEnv,
    rpcOptions: RpcOptions = {},
  ) {
    this.rpcOptions = Object.freeze({ autoClose: true, ...rpcOptions });
    world.setAccountFixtureGuard((address, existingSequence, sequence) => {
      if (
        this.owner && existingSequence !== undefined &&
        existingSequence !== sequence
      ) {
        throw new ERROR.Unsupported(
          `Replacing ${address}'s sequence after RPC binding requires whole-world reset/restore`,
        );
      }
    });
    this.accounts = adaptAccounts(
      world.accounts,
      () => this.assertDirectAccess(),
    );
  }

  /** Create a deterministic host world; no HTTP listener or external network is started. */
  static async create(options: EnvOptions = {}): Promise<Env> {
    return new Env(await HostEnv.create(options), options.rpc);
  }

  /** Run a callback in a new world and dispose it even when the callback rejects. */
  static async use<T>(
    options: EnvOptions,
    callback: (env: Env) => T | Promise<T>,
  ): Promise<T> {
    const env = await Env.create(options);
    try {
      return await callback(env);
    } finally {
      await env.dispose();
    }
  }

  /** Signature domain; identical passphrases do not merge independent worlds. */
  get networkPassphrase(): string {
    return this.world.networkPassphrase;
  }
  /** Fixed integrity-pinned engine tuple. */
  get profile(): EngineProfile {
    return this.world.profile;
  }
  /** Immutable explicit test policies; bypassed proofs are not verified authorizations. */
  get auth(): Readonly<
    { envelope: "enforce" | "bypass"; contract: "enforce" | "bypass" }
  > {
    return this.world.auth;
  }
  /** Explicit real-host and modeled capability boundary. */
  get capabilities(): Capabilities {
    return this.world.capabilities;
  }

  /** Stable lazy model controller; the Env-owned convenience defaults to autoClose. */
  get rpc(): EnvRpcController {
    this.assertReady();
    return this.owner ?? this.bindRpc(this.rpcOptions);
  }

  /** Stable native Colibri network configuration carrying this world's actual SDK client. */
  get networkConfig(): EnvNetworkConfig {
    this.assertReady();
    this.network ??= createNetworkConnection(
      this.networkPassphrase,
      this.rpc.server,
      this.connectionIdentity,
    );
    return this.network;
  }

  /**
   * Sole-owner instance handshake used by the separate public RpcModel constructor.
   * @internal
   */
  [rpcOwnerAccess](): RpcOwnerHooks<Env, RpcModel<Env>> {
    if (!this.binding) this.assertReady();
    return {
      world: this.world,
      attach: (owner) => {
        if (this.owner) throw new ERROR.Busy();
        if (!this.binding) this.assertReady();
        this.owner = owner;
      },
      forkFacade: async (snapshot) =>
        new Env(await this.world.snapshots.fork(snapshot), this.rpcOptions),
      assertDisposable: () => {
        if (this.transition) throw new ERROR.Busy();
        this.world.assertAvailable();
      },
    };
  }

  /** Bind during a guarded restore without exposing a second external owner. */
  private bindRpc(options: Readonly<RpcOptions>): RpcModel<Env> {
    this.binding = true;
    try {
      return new RpcModel<Env>(this, options);
    } finally {
      this.binding = false;
    }
  }

  /** Lifecycle/scoped readiness without treating queued model work as a second owner. */
  private assertReady(): void {
    if (this.disposed) throw new ERROR.Disposed();
    if (this.transition) throw new ERROR.Busy();
    this.world.assertAvailable();
  }

  /** Direct operations cannot interleave with a model transition or active raw scope. */
  private assertDirectAccess(): void {
    this.assertReady();
    this.owner?.assertDirectAccess();
  }

  /** Execute one immediate raw operation through the public model ownership gate. */
  private direct<T>(action: () => T): T {
    this.assertDirectAccess();
    return action();
  }

  /** Serialize facade persistence while keeping raw model operations independent. */
  private async composite<T>(action: () => Promise<T>): Promise<T> {
    this.assertReady();
    this.transition = true;
    try {
      return await action();
    } finally {
      this.transition = false;
    }
  }

  /** Direct host execution is payerless; signed transaction settlement uses transactions.apply. */
  execute(
    fn: HostFunction,
    options: ExecuteOptions = {},
    token?: symbol,
  ): Receipt {
    return this.direct(() => this.world.execute(fn, options, token));
  }

  /** Actual guest-WASM installation, deployment and direct host calls. */
  readonly contracts: Contracts = {
    install: async (wasm) =>
      await this.direct(() => this.world.contracts.install(wasm)),
    deploy: async (options) =>
      await this.direct(() => this.world.contracts.deploy(options)),
    invoke: async (call) =>
      await this.direct(() => this.world.contracts.invoke(call)),
    simulate: async (call) =>
      await this.direct(() => this.world.contracts.simulate(call)),
  };
  /** Host ledger context, distinct from a canonical Core close. */
  readonly ledger: Ledger = {
    info: () => this.direct(() => this.world.ledger.info()),
    close: async () => await this.direct(() => this.world.ledger.close()),
    upgrade: async (version) =>
      await this.direct(() => this.world.ledger.upgrade(version)),
  };
  /** Native XDR storage and real pinned lifecycle helpers. */
  readonly storage: Storage = {
    entries: async (keys) =>
      await this.direct(() => this.world.storage.entries(keys)),
    inspect: async (keys) =>
      await this.direct(() => this.world.storage.inspect(keys)),
    simulateRestore: async (options) =>
      await this.direct(() => this.world.storage.simulateRestore(options)),
    restore: async (options) =>
      await this.direct(() => this.world.storage.restore(options)),
    simulateExtendTtl: async (options) =>
      await this.direct(() => this.world.storage.simulateExtendTtl(options)),
    extendTtl: async (options) =>
      await this.direct(() => this.world.storage.extendTtl(options)),
    digest: () => this.direct(() => this.world.storage.digest()),
  };
  /** Real Rust admission/application of the documented signed Soroban subset. */
  readonly transactions: Transactions = {
    simulate: async (envelope, options) =>
      await this.direct(() =>
        this.world.transactions.simulate(envelope, options)
      ),
    validate: async (envelope, context) =>
      await this.direct(() =>
        this.world.transactions.validate(envelope, context)
      ),
    apply: async (envelope) =>
      await this.direct(() => {
        if (this.owner) {
          throw new ERROR.Unsupported(
            "Direct transaction application after RPC binding is unsupported; submit through env.rpc.server",
          );
        }
        return this.world.transactions.apply(envelope);
      }),
  };
  /** Explicit world controls; auth scopes never grant ordinary transaction signatures. */
  readonly testing: Testing = {
    ledger: {
      set: async (value) =>
        await this.direct(() => {
          if (this.owner) {
            throw new ERROR.Unsupported(
              "Ledger replacement after RPC binding requires whole-world reset/restore; use rpc.close for explicit time progression",
            );
          }
          return this.world.testing.ledger.set(value);
        }),
    },
    network: {
      configure: async (patch) =>
        await this.direct(() => this.world.testing.network.configure(patch)),
      getConfiguration: async () =>
        await this.direct(() => this.world.testing.network.getConfiguration()),
      loadConfiguration: async (options) =>
        await this.direct(() =>
          this.world.testing.network.loadConfiguration(options)
        ),
    },
    storage: {
      sweepExpired: async (options) =>
        await this.direct(() =>
          this.world.testing.storage.sweepExpired(options)
        ),
    },
    budget: {
      withLimits: async (limits, callback) =>
        await this.direct(() =>
          this.world.testing.budget.withLimits(limits, callback)
        ),
    },
    auth: {
      sign: async (entry, signer, validUntil) =>
        await this.direct(() =>
          this.world.testing.auth.sign(entry, signer, validUntil)
        ),
      withRecordedMock: async (options, callback) =>
        await this.direct(() =>
          this.world.testing.auth.withRecordedMock(options, callback)
        ),
      withImpersonatedAccount: async (options, callback) =>
        await this.direct(() =>
          this.world.testing.auth.withImpersonatedAccount(options, callback)
        ),
    },
  };

  /** Validate a complete RPC snapshot using an isolated facade before binding this world. */
  private async checkedRpcSnapshot(bytes: Uint8Array): Promise<RpcSnapshot> {
    if (this.owner) return await this.owner.snapshots.import(bytes);
    const decoded = decodeRpcSnapshot(bytes);
    const child = new Env(
      await this.world.snapshots.fork({ bytes: decoded.envBytes }),
      this.rpcOptions,
    );
    try {
      const model = new RpcModel(child, decoded.payload.options as RpcOptions);
      return await model.snapshots.import(bytes);
    } finally {
      await child.dispose();
    }
  }

  /** Validate a snapshot container and every host/model field without committing it. */
  private async importSnapshot(bytes: Uint8Array): Promise<Snapshot> {
    if (snapshotKind(bytes) === "host") {
      return await this.world.snapshots.import(bytes);
    }
    await this.checkedRpcSnapshot(bytes);
    return { bytes: bytes.slice() };
  }

  /** Public persistence captures the complete model once a client is bound. */
  readonly snapshots: Snapshots<Env> = {
    capture: () =>
      this.composite(async () => {
        if (!this.owner) return await this.world.snapshots.capture();
        const captured = await this.owner.snapshots.capture();
        return { bytes: await this.owner.snapshots.export(captured) };
      }),
    import: (bytes) => this.composite(() => this.importSnapshot(bytes)),
    export: (snapshot) =>
      this.composite(async () =>
        (await this.importSnapshot(snapshot.bytes)).bytes
      ),
    restore: (snapshot) =>
      this.composite(async () => {
        if (snapshotKind(snapshot.bytes) === "host") {
          if (this.owner) await this.owner.restoreHost(snapshot);
          else await this.world.snapshots.restore(snapshot);
          return;
        }
        const checked = await this.checkedRpcSnapshot(snapshot.bytes);
        const model = this.owner ?? this.bindRpc(checked.options);
        await model.snapshots.restore(checked);
      }),
    fork: (snapshot) =>
      this.composite(async () => {
        if (snapshotKind(snapshot.bytes) === "host") {
          return new Env(
            await this.world.snapshots.fork(snapshot),
            this.rpcOptions,
          );
        }
        const checked = await this.checkedRpcSnapshot(snapshot.bytes);
        const child = new Env(
          await this.world.snapshots.fork(checked.env),
          this.rpcOptions,
        );
        try {
          const model = new RpcModel(child, checked.options);
          await model.snapshots.restore(checked);
          return child;
        } catch (cause) {
          await child.dispose();
          throw cause;
        }
      }),
  };

  /** Reset both host and derived model state, preserving an existing SDK connection. */
  reset(): Promise<void> {
    return this.composite(async () => {
      const initial = this.world.initialSnapshot();
      if (this.owner) await this.owner.restoreHost(initial);
      else await this.world.snapshots.restore(initial);
    });
  }
  /** Detached host diagnostics, configuration and bounded invocation history. */
  inspect(): Inspection {
    return this.direct(() => this.world.inspect());
  }
  /** Drain the sole model owner and dispose its raw host once; active scopes reject. */
  async dispose(): Promise<void> {
    if (this.disposed) return;
    if (this.transition) throw new ERROR.Busy();
    if (this.owner) await this.owner.dispose();
    else await this.world.dispose();
    this.disposed = true;
  }
}
