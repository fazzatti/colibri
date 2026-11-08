import {
  assert,
  assertEquals,
  assertNotEquals,
  assertRejects,
  assertThrows,
} from "@std/assert";
import { stub } from "@std/testing/mock";
import {
  NativeFixtureWorld,
  type NativeWorldBackend,
} from "colibri-internal/tests/env-scenarios/native-world.ts";
import { recordColibriTests } from "colibri-internal/tests/recorder/suite.ts";

const { describe, it } = recordColibriTests(import.meta.url);
const encoder = new TextEncoder();
const decoder = new TextDecoder();

/** Lifecycle double only; these tests make no claim about Stellar execution. */
class Backend implements NativeWorldBackend {
  networkPassphrase = "Native lifecycle fixture";
  value = 7;
  disposed = 0;
  failFork = false;
  failDisposeOnce = false;
  children: Backend[] = [];
  forward(body: Uint8Array) {
    const request = JSON.parse(decoder.decode(body));
    return Promise.resolve({
      status: 200,
      body: encoder.encode(
        JSON.stringify({
          jsonrpc: "2.0",
          id: request.id,
          result: { status: "healthy", value: this.value },
        }),
      ),
    });
  }
  capture() {
    return Promise.resolve(Uint8Array.of(this.value));
  }
  fork(bytes: Uint8Array) {
    if (this.failFork) {
      return Promise.reject(new Error("Invalid native checkpoint"));
    }
    const child = new Backend();
    child.value = bytes[0];
    this.children.push(child);
    return Promise.resolve(child);
  }
  dispose() {
    this.disposed++;
    if (this.failDisposeOnce) {
      this.failDisposeOnce = false;
      return Promise.reject(new Error("Busy native process"));
    }
    return Promise.resolve();
  }
}

describe("Native fixture world lifecycle", () => {
  it("rejects invalid limits before opening a listener", () => {
    assertThrows(
      () => new NativeFixtureWorld(new Backend(), 0),
      Error,
      "bounded",
    );
    const backend = new Backend();
    backend.networkPassphrase = "";
    assertThrows(() => new NativeFixtureWorld(backend), Error, "network");
  });

  it("keeps the same SDK connection across restore and isolates a fork", async () => {
    const backend = new Backend();
    const world = new NativeFixtureWorld(backend);
    let child: NativeFixtureWorld | undefined;
    try {
      const connection = world.networkConfig.rpcConnection!;
      const client = connection.server;
      const saved = await world.capture();
      backend.value = 11;
      assertEquals(
        (await client.getHealth() as unknown as { value: number }).value,
        11,
      );
      child = await world.fork(saved);
      assertNotEquals(
        child.networkConfig.rpcConnection!.identity,
        connection.identity,
      );
      assertNotEquals(child.networkConfig.rpcConnection!.server, client);
      await world.restore(saved);
      assertEquals(world.networkConfig.rpcConnection, connection);
      assertEquals(
        (await client.getHealth() as unknown as { value: number }).value,
        7,
      );
      backend.children[1].value = 22;
      assertEquals(
        (await child.networkConfig.rpcConnection!.server
          .getHealth() as unknown as { value: number }).value,
        7,
      );
      assertEquals(
        (await client.getHealth() as unknown as { value: number }).value,
        22,
      );
      assertEquals(backend.disposed, 1);
    } finally {
      await child?.dispose();
      await world.dispose();
    }
    await world.dispose();
    assertEquals(backend.children.map((child) => child.disposed), [1, 1]);
    await assertRejects(() => world.capture(), Error, "disposed");
  });

  it("retains the current world when restoration preparation fails", async () => {
    const backend = new Backend();
    const world = new NativeFixtureWorld(backend);
    try {
      backend.failFork = true;
      await assertRejects(
        () => world.restore(Uint8Array.of(22)),
        Error,
        "Invalid native checkpoint",
      );
      assertEquals(await world.capture(), Uint8Array.of(7));
      assertEquals(backend.disposed, 0);
      assertThrows(() => world.restore(new Uint8Array()), Error, "snapshot");
      backend.failFork = false;
      await world.restore(Uint8Array.of(11));
      assertEquals(await world.capture(), Uint8Array.of(11));
    } finally {
      await world.dispose();
    }
  });

  it("serializes pending RPC work before capture and owns snapshot input bytes", async () => {
    const backend = new Backend();
    const world = new NativeFixtureWorld(backend);
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const forward = backend.forward.bind(backend);
    backend.forward = async (body) => {
      entered.resolve();
      await release.promise;
      backend.value = 11;
      return forward(body);
    };
    try {
      const pending = world.networkConfig.rpcConnection!.server.getHealth();
      await entered.promise;
      let captured = false;
      const capture = world.capture().then((value) => {
        captured = true;
        return value;
      });
      const bytes = Uint8Array.of(22);
      const restore = world.restore(bytes);
      bytes[0] = 99;
      assert(!captured);
      release.resolve();
      await pending;
      assertEquals(await capture, Uint8Array.of(11));
      await restore;
      assertEquals(await world.capture(), Uint8Array.of(22));
    } finally {
      release.resolve();
      await world.dispose();
    }
  });

  it("reports post-switch cleanup failure and retains the old backend for disposal", async () => {
    const backend = new Backend();
    const world = new NativeFixtureWorld(backend);
    backend.failDisposeOnce = true;
    try {
      await assertRejects(
        () => world.restore(Uint8Array.of(22)),
        Error,
        "replacement is active",
      );
      assertEquals(await world.capture(), Uint8Array.of(22));
    } finally {
      await world.dispose();
    }
    assertEquals(backend.disposed, 2);
    assertEquals(backend.children[0].disposed, 1);
  });

  it("rejects an aliased or wrong-network fork without replacing the original", async () => {
    const backend = new Backend();
    const world = new NativeFixtureWorld(backend);
    try {
      backend.fork = () => Promise.resolve(backend);
      await assertRejects(
        () => world.restore(Uint8Array.of(11)),
        Error,
        "reused its parent",
      );
      assertEquals(backend.disposed, 0);
      const invalid = new Backend();
      invalid.networkPassphrase = "Different native network";
      invalid.failDisposeOnce = true;
      backend.fork = () => Promise.resolve(invalid);
      await assertRejects(
        () => world.restore(Uint8Array.of(11)),
        Error,
        "Busy native process",
      );
      assertEquals(await world.capture(), Uint8Array.of(7));
      await assertRejects(
        () => world.restore(Uint8Array.of(11)),
        Error,
        "changed the network",
      );
      assertEquals(invalid.disposed, 2);
    } finally {
      await world.dispose();
    }
  });

  it("disposes a prepared child if its own listener cannot start", async () => {
    const backend = new Backend();
    const world = new NativeFixtureWorld(backend);
    const listener = stub(Deno, "serve", () => {
      throw new Error("Listener unavailable");
    });
    try {
      await assertRejects(
        () => world.fork(Uint8Array.of(11)),
        Error,
        "Listener unavailable",
      );
      assertEquals(backend.children[0].disposed, 1);
      assertEquals(backend.disposed, 0);
    } finally {
      listener.restore();
      await world.dispose();
    }
  });

  it("copies captured bytes and shuts down its listener even when backend disposal fails", async () => {
    const backend = new Backend();
    const world = new NativeFixtureWorld(backend);
    const bytes = Uint8Array.of(7);
    backend.capture = () => Promise.resolve(bytes);
    const captured = await world.capture();
    captured[0] = 99;
    assertEquals(bytes[0], 7);
    backend.capture = () => Promise.resolve(new Uint8Array());
    await assertRejects(() => world.capture(), Error, "snapshot");
    backend.failDisposeOnce = true;
    await assertRejects(
      () => world.dispose(),
      AggregateError,
      "disposal failed",
    );
    await assertRejects(() =>
      world.networkConfig.rpcConnection!.server.getHealth()
    );
  });
});
