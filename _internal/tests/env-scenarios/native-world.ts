import { NetworkConfig } from "@colibri/core";
import { Server } from "stellar-sdk/rpc";
import { QuickstartRpcFacade } from "colibri-internal/tests/env-scenarios/quickstart-transport.ts";
import type { FixtureWorld } from "colibri-internal/tests/env-scenarios/types.ts";

/**
 * A native lifecycle owner. Implementations must capture settled Core and the RPC state they own
 * together, validate a restored world's network, ledger watermark and actual
 * ledger-entry query readiness before returning it, and dispose only their own
 * resources. A bounded Core facade is distinct from a complete stellar-rpc
 * service; only the latter includes its ingestion cursor and event index. Matching ledger headers alone does not establish query readiness.
 * No ledger behavior is synthesized by this interface or its client adapter.
 */
export interface NativeWorldBackend {
  readonly networkPassphrase: string;
  forward(
    body: Uint8Array,
    signal?: AbortSignal,
  ): Promise<{ body: Uint8Array; status: number }>;
  capture(): Promise<Uint8Array>;
  fork(bytes: Uint8Array): Promise<NativeWorldBackend>;
  dispose(): Promise<void>;
}

function snapshot(bytes: Uint8Array): Uint8Array {
  if (
    !(bytes instanceof Uint8Array) || !bytes.length ||
    bytes.length > 128 * 1024 ** 2
  ) {
    throw new Error("Native world snapshot must contain 1..128 MiB of bytes");
  }
  return bytes.slice();
}

/**
 * Stable Colibri client binding over an explicit native lifecycle backend.
 * Restore prepares a replacement before switching the existing connection.
 * Cloning failure leaves the original active. A cleanup failure after switching
 * is reported explicitly and retained for disposal; it does not roll back the
 * already active replacement. Backends must restore the captured ledger and owned
 * history exactly. Regenerated metadata and physical snapshot bytes may differ
 * after re-execution; this adapter does not promise deterministic replay bytes.
 */
export class NativeFixtureWorld implements FixtureWorld {
  readonly snapshotSemantics = "exact-native-state" as const;
  readonly networkConfig: NetworkConfig;
  private readonly facade: QuickstartRpcFacade;
  private readonly owned = new Set<NativeWorldBackend>();
  private tail: Promise<void> = Promise.resolve();
  private closing?: Promise<void>;
  private closed = false;

  constructor(
    private backend: NativeWorldBackend,
    private readonly timeoutMs = 60_000,
  ) {
    if (
      !backend.networkPassphrase || !Number.isSafeInteger(timeoutMs) ||
      timeoutMs < 1_000
    ) {
      throw new Error(
        "Native world requires a network and a bounded request timeout",
      );
    }
    this.owned.add(backend);
    this.facade = new QuickstartRpcFacade({
      forward: (body, signal) =>
        this.serial(() => this.backend.forward(body, signal)),
      close: async () => {
        await this.tail;
        const results = await Promise.allSettled(
          [...this.owned].map(async (owned) => {
            await owned.dispose();
            this.owned.delete(owned);
          }),
        );
        const failures = results.filter((result) =>
          result.status === "rejected"
        );
        if (failures.length) {
          throw new AggregateError(
            failures.map((result) => result.reason),
            "Native world disposal failed",
          );
        }
      },
    }, timeoutMs);
    this.networkConfig = NetworkConfig.CustomNet({
      networkPassphrase: backend.networkPassphrase,
      rpcUrl: this.facade.rpcUrl,
      allowHttp: true,
      rpcConnection: {
        server: new Server(this.facade.rpcUrl, {
          allowHttp: true,
          timeout: timeoutMs / 1_000,
        }),
        identity: `native-world:${crypto.randomUUID()}`,
      },
    });
  }

  private serial<T>(action: () => Promise<T>): Promise<T> {
    const next = this.tail.then(() => {
      if (this.closed) throw new Error("Native world has been disposed");
      return action();
    });
    this.tail = next.then(() => {}, () => {});
    return next;
  }

  capture(): Promise<Uint8Array> {
    return this.serial(async () => snapshot(await this.backend.capture()));
  }

  private async replacement(bytes: Uint8Array): Promise<NativeWorldBackend> {
    const next = await this.backend.fork(bytes);
    if (next === this.backend) {
      throw new Error("Native world fork reused its parent backend");
    }
    this.owned.add(next);
    if (next.networkPassphrase !== this.backend.networkPassphrase) {
      await next.dispose();
      this.owned.delete(next);
      throw new Error("Native world fork changed the network");
    }
    return next;
  }

  restore(bytes: Uint8Array): Promise<void> {
    const copy = snapshot(bytes);
    return this.serial(async () => {
      const next = await this.replacement(copy);
      const previous = this.backend;
      this.backend = next;
      try {
        await previous.dispose();
        this.owned.delete(previous);
      } catch (cause) {
        throw new Error(
          "Native world replacement is active; prior backend disposal failed",
          { cause },
        );
      }
    });
  }

  fork(bytes: Uint8Array): Promise<NativeFixtureWorld> {
    const copy = snapshot(bytes);
    return this.serial(async () => {
      const next = await this.replacement(copy);
      try {
        const world = new NativeFixtureWorld(next, this.timeoutMs);
        this.owned.delete(next);
        return world;
      } catch (cause) {
        await next.dispose();
        this.owned.delete(next);
        throw cause;
      }
    });
  }

  dispose(): Promise<void> {
    if (this.closing) return this.closing;
    this.closed = true;
    this.closing = this.facade.close();
    return this.closing;
  }
}
