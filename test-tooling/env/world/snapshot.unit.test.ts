import { assertEquals, assertThrows } from "@std/assert";
import { xdr } from "stellar-sdk";
import { recordColibriTests } from "colibri-internal/tests/recorder/suite.ts";
import { b64, sha } from "@/env/engine/codec.ts";
import * as ERROR from "@/env/error.ts";
import { currentEngine } from "@/env/engine/profiles.ts";
import {
  decodeSnapshot,
  defaultSource,
  encodeSnapshot,
  encodeState,
  retainHistory,
  type SnapshotPayload,
} from "@/env/world/snapshot.ts";
import { type Packet, unpack } from "@/env/engine/wire.ts";
import { unb64 } from "@/env/engine/codec.ts";

const { describe, it } = recordColibriTests(import.meta.url);
const encoder = new TextEncoder();
const network = "snapshot unit domain";
const seed = "snapshot seed";
function payload(): SnapshotPayload {
  return {
    schema: 4,
    backend: "portable",
    profile: {
      id: currentEngine.id,
      sha256: currentEngine.sha256,
      bridgeVersion: currentEngine.bridgeVersion,
    },
    networkPassphrase: network,
    worldSeed: seed,
    accountCounter: 2,
    deployCounter: 3,
    maxHistoryEntries: 1000,
    history: [],
    accountHistory: null,
    engine: encodeState({
      meta: {
        schema: 3,
        config: {
          protocol: currentEngine.protocol,
          network: Array.from(sha(encoder.encode(network))),
          seed: Array.from(sha(encoder.encode(seed))),
        },
      },
      blobs: [],
    }),
  };
}
function decode(value: SnapshotPayload) {
  return decodeSnapshot(encodeSnapshot(value).bytes, network, currentEngine);
}

describe("Env snapshot validation before host import", () => {
  it("retains the newest history suffix at exact byte and count boundaries", () => {
    const row = { sequence: 100, eventXdr: [""] };
    const capacity = 2 * 1024 * 1024;
    row.eventXdr[0] = "A".repeat(capacity - JSON.stringify([row]).length);
    assertEquals(JSON.stringify([row]).length, capacity);
    assertEquals(retainHistory([row], 1000), [row]);
    const small = { sequence: 1, eventXdr: [] };
    assertEquals(retainHistory([row, small], 1000), [small]);
    assertEquals(retainHistory([small, row], 1000), [row]);
    row.eventXdr[0] += "A";
    assertEquals(retainHistory([small, row], 1000), []);
    assertEquals(retainHistory([row, small], 1000), [small]);
    assertEquals(retainHistory([small, small], 1), [small]);
    assertEquals(retainHistory([small], 0), []);
    assertEquals(retainHistory([], 1000), []);
  });

  it("rejects excessive valid event history and refuses to encode an unreadable envelope", () => {
    const source = payload();
    const event = new xdr.ContractEvent({
      ext: xdr.ExtensionPoint.v0(),
      contractId: null,
      type: xdr.ContractEventType.contract,
      body: xdr.ContractEventBody.v0(
        new xdr.ContractEventV0({
          topics: [],
          data: xdr.ScVal.scvBytes(new Uint8Array(2 * 1024 * 1024)),
        }),
      ),
    });
    source.history = [{ sequence: 100, eventXdr: [b64(event.toXDR())] }];
    assertThrows(() => decode(source), ERROR.SnapshotError);
    source.history = [];
    source.engine = "A".repeat(24 * 1024 * 1024);
    assertThrows(() => encodeSnapshot(source), ERROR.SnapshotError);
  });

  it("preserves exact identities, detached history and encoded state", () => {
    const source = payload();
    const event = new xdr.ContractEvent({
      ext: xdr.ExtensionPoint.v0(),
      contractId: null,
      type: xdr.ContractEventType.contract,
      body: xdr.ContractEventBody.v0(
        new xdr.ContractEventV0({
          topics: [xdr.ScVal.scvSymbol("put")],
          data: xdr.ScVal.scvU32(7),
        }),
      ),
    });
    source.history = [{ sequence: 100, eventXdr: [b64(event.toXDR())] }];
    const restored = decode(source);
    assertEquals(restored.payload, source);
    assertEquals(restored.defaultSource, defaultSource(seed));
    assertEquals(restored.state, unpack(unb64(source.engine)));
    source.history[0].eventXdr.length = 0;
    assertEquals(restored.payload.history[0].eventXdr.length, 1);
  });

  it("rejects invalid text, JSON, checksums and oversized persisted snapshots", () => {
    for (
      const bytes of [
        new Uint8Array([255]),
        encoder.encode("{"),
        encoder.encode("null"),
        encoder.encode("{}"),
        new Uint8Array(24 * 1024 * 1024 + 1),
      ]
    ) {
      assertThrows(
        () => decodeSnapshot(bytes, network, currentEngine),
        ERROR.SnapshotError,
      );
    }
    const envelope = JSON.parse(
      new TextDecoder().decode(encodeSnapshot(payload()).bytes),
    );
    envelope.payload.accountCounter++;
    assertThrows(
      () =>
        decodeSnapshot(
          encoder.encode(JSON.stringify(envelope)),
          network,
          currentEngine,
        ),
      ERROR.SnapshotError,
    );
  });

  it("rejects mismatched schema, provider, network and exact engine tuple even with a valid checksum", () => {
    for (
      const change of [
        { schema: 0 },
        { schema: 1 },
        { schema: 2 },
        { schema: 3 },
        { backend: "other" },
        { networkPassphrase: "other network" },
        { profile: null },
        { profile: { ...payload().profile, id: "other" } },
        { profile: { ...payload().profile, sha256: "0".repeat(64) } },
        { profile: { ...payload().profile, bridgeVersion: 999 } },
      ]
    ) {
      assertThrows(
        () => decode({ ...payload(), ...change } as SnapshotPayload),
        ERROR.SnapshotError,
      );
    }
  });

  it("rejects JS-side counters and bounded history before host state can be considered", () => {
    for (
      const change of [
        { worldSeed: { toString: true } },
        { accountCounter: -1 },
        { deployCounter: 0.5 },
        { maxHistoryEntries: 1000001 },
        { history: null },
        { accountHistory: undefined },
        { accountHistory: { version: 1, base: 0, head: 1, commits: [] } },
        { maxHistoryEntries: 0, history: [{ sequence: 100, eventXdr: [] }] },
        { history: [null] },
        { history: [{ sequence: 100, eventXdr: 1 }] },
        { history: [{ sequence: -1, eventXdr: [] }] },
        { history: [{ sequence: 100, eventXdr: [1] }] },
        { history: [{ sequence: 100, eventXdr: ["!"] }] },
        { history: [{ sequence: 100, eventXdr: ["AA=="] }] },
        { engine: "!" },
      ]
    ) {
      assertThrows(
        () => decode({ ...payload(), ...change } as SnapshotPayload),
        ERROR.SnapshotError,
      );
    }
  });

  it("requires host protocol, network and seed to agree with the validated outer identity", () => {
    for (
      const change of [
        undefined,
        { protocol: 30 },
        { network: Array(32).fill(99) },
        { seed: Array(32).fill(99) },
      ]
    ) {
      const source = payload();
      const state = unpack(unb64(source.engine)) as Packet<
        { config?: Record<string, unknown> }
      >;
      state.meta.config = change === undefined
        ? undefined
        : { ...state.meta.config, ...change };
      source.engine = encodeState(state);
      assertThrows(() => decode(source), ERROR.SnapshotError);
    }
  });

  it("rejects every prior inner host schema even when the outer schema and checksum are current", () => {
    for (const schema of [undefined, 0, 1, 2, 4]) {
      const source = payload();
      const state = unpack(unb64(source.engine));
      state.meta.schema = schema;
      source.engine = encodeState(state);
      assertThrows(() => decode(source), ERROR.SnapshotError);
    }
  });
});
