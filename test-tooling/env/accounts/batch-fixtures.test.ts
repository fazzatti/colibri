import {
  Account,
  Keypair,
  Operation,
  TransactionBuilder,
  xdr,
} from "stellar-sdk";
import { sha } from "@/env/engine/codec.ts";
import { pack } from "@/env/engine/wire.ts";
import type { Packet } from "@/env/engine/packet.ts";
import type { OperationWorld } from "@/env/world/request.ts";

/** Synthetic wire-boundary data only; it is not a native application or replay proof. */
export const batchNetwork = "isolated batch decoder boundary";

/** One structurally valid response with a real signed Classic envelope. */
export function batchFixture() {
  const source = Keypair.fromRawEd25519Seed(new Uint8Array(32).fill(41));
  const destination = Keypair.fromRawEd25519Seed(new Uint8Array(32).fill(42));
  const tx = new TransactionBuilder(new Account(source.publicKey(), "0"), {
    fee: "100",
    networkPassphrase: batchNetwork,
  }).addOperation(Operation.createAccount({
    destination: destination.publicKey(),
    startingBalance: "1",
  })).setTimeout(0).build();
  tx.sign(source);
  // XDR version 1, zero predecessor hash, empty phase vector. This fixture
  // tests the decoder's hash/shape boundary, never canonical set validity.
  const set = new Uint8Array(40);
  new DataView(set.buffer).setUint32(0, 1);
  const witness = pack({
    creationBatch: { kind: "native-creation-batch-v1", envelopes: [0] },
  }, [new Uint8Array(tx.toEnvelope().toXDR())]);
  const result = new xdr.TransactionResult({
    feeCharged: 100n,
    result: xdr.TransactionResultResult.txSuccess([]),
    ext: xdr.TransactionResultExt.v0(),
  });
  const metadata = xdr.TransactionMeta.v4(
    new xdr.TransactionMetaV4({
      ext: xdr.ExtensionPoint.v0(),
      txChangesBefore: [],
      txChangesAfter: [],
      operations: [],
      sorobanMeta: null,
      events: [],
      diagnosticEvents: [],
    }),
  );
  const row: Record<string, unknown> = {
    inputIndex: 0,
    phase: "applied",
    success: true,
    transactionResult: 3,
    transactionMeta: 4,
    feeChanges: 5,
    charged: "100",
    diagnostics: [],
  };
  const packet: Packet = {
    meta: {
      kind: "classic-account-creation-batch",
      sequence: 7,
      timestamp: "100",
      envelopeAuth: "enforce",
      witness: 2,
      transactionSet: 0,
      setHash: 1,
      rows: [row],
    },
    blobs: [
      set,
      sha(set),
      witness,
      result.toXDR(),
      metadata.toXDR(),
      xdr.encodeArray(xdr.LedgerEntryChange, []),
    ],
  };
  return { packet, row, tx, source };
}

/** Read-only plan shape; candidate prices and effects are not simulated here. */
export function planFixture(): Packet {
  const batch = batchFixture().packet;
  return {
    meta: {
      kind: "classic-account-creation-plan",
      sequence: 7,
      timestamp: "100",
      selected: [0],
      deferred: [],
      rejected: [],
      token: 2,
      transactionSet: 0,
      setHash: 1,
      componentBaseFee: "100",
      usedOperations: 1,
      usedBytes: 100,
    },
    blobs: [batch.blobs[0], batch.blobs[1], new Uint8Array(32).fill(9)],
  };
}

/** Controlled transport for adapter error/ownership tests, not Rust/Core parity. */
export function batchWorld(request: OperationWorld["request"]): OperationWorld {
  return {
    atomic<T>(action: () => T): T {
      return action();
    },
    committed<T>(action: () => T): T {
      return action();
    },
    request,
    context: () => ({ engineId: "wire-boundary", protocol: 29, sequence: 6 }),
    keyBlobs: () => [],
    state: () => ({ meta: {}, blobs: [] }),
    networkPassphrase: () => batchNetwork,
    recordTransaction: () => {},
  };
}
