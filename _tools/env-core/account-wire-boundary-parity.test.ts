/** Independent native XDR ingress classification for the Classic operation bound. */
import { assert, assertEquals } from "@std/assert";
import { Buffer } from "node:buffer";
import { join } from "node:path";
import {
  Account,
  hash,
  Keypair,
  Operation,
  TransactionBuilder,
  xdr,
} from "stellar-sdk";
import { createEngineProfile, Env } from "@colibri/test-tooling/env";
import { CoreEnv, type CoreEnvOptions } from "@colibri/test-tooling/env/core";
import { b64 } from "colibri-env-internal/engine/codec.ts";
import { recordColibriTests } from "colibri-internal/tests/recorder/suite.ts";

const configPath = Deno.args[0];
assert(
  configPath,
  "explicit isolated native runtime and pinned profile required",
);
const config = JSON.parse(await Deno.readTextFile(configPath)) as {
  synthetic: boolean;
  options: CoreEnvOptions;
  profileManifest: string;
  profileWasm: string;
  outputPath: string;
};
assertEquals(config.synthetic, true);
const profile = createEngineProfile(
  JSON.parse(await Deno.readTextFile(config.profileManifest)),
  async () => b64(await Deno.readFile(config.profileWasm)),
);
assertEquals(config.options.protocolVersion, profile.protocol);
assert(profile.protocol === 28 || profile.protocol === 29);
const network = "Colibri isolated Classic wire-boundary comparison";
const results: Record<string, unknown>[] = [];
const { describe, it, afterAll } = recordColibriTests(import.meta.url);

function uint32(value: number): Uint8Array {
  const bytes = new Uint8Array(4);
  new DataView(bytes.buffer).setUint32(0, value);
  return bytes;
}

function int64(value: bigint): Uint8Array {
  const bytes = new Uint8Array(8);
  new DataView(bytes.buffer).setBigInt64(0, value);
  return bytes;
}

function signature(type: number, body: Uint8Array, signer: Keypair) {
  const payload = hash(Buffer.concat([
    hash(Buffer.from(network)),
    uint32(type),
    body,
  ]));
  const signed = signer.sign(payload);
  assert(signer.verify(payload, signed));
  return new xdr.DecoratedSignature({
    hint: signer.signatureHint(),
    signature: signed,
  }).toXDR();
}

function wire(
  source: Keypair,
  sequence: bigint,
  count: number,
  wrapped: boolean,
) {
  const operations = Array.from(
    { length: count },
    (_, index) =>
      Operation.createAccount({
        destination: Keypair.fromRawEd25519Seed(
          new Uint8Array(32).fill(20 + index),
        ).publicKey(),
        startingBalance: "1",
      }),
  );
  const builder = () =>
    new TransactionBuilder(new Account(source.publicKey(), String(sequence)), {
      fee: "100",
      networkPassphrase: network,
    }).setTimeout(0);
  const one = builder().addOperation(operations[0]).build().toEnvelope();
  assert(one.type === "envelopeTypeTx");
  const operation = operations[0].toXDR();
  const body = one.value.tx.toXDR();
  const prefix = body.slice(0, body.length - operation.length - 8);
  // A normal G-address source occupies 36 bytes before the uint32 fee.
  new DataView(prefix.buffer, prefix.byteOffset, prefix.byteLength)
    .setUint32(36, 100 * count);
  const transaction = Buffer.concat([
    prefix,
    uint32(count),
    ...operations.map((op) => op.toXDR()),
    uint32(0),
  ]);
  const ordinary = Buffer.concat([
    uint32(2),
    transaction,
    uint32(1),
    signature(2, transaction, source),
  ]);
  let encoded: Uint8Array = ordinary;
  if (wrapped) {
    const feeBumpBody = Buffer.concat([
      xdr.MuxedAccount.keyTypeEd25519(source.rawPublicKey()).toXDR(),
      int64(BigInt(100 * (count + 1))),
      ordinary,
      uint32(0),
    ]);
    encoded = Buffer.concat([
      uint32(5),
      feeBumpBody,
      uint32(1),
      signature(5, feeBumpBody, source),
    ]);
  }
  if (count === 100) {
    const expected = builder();
    for (const op of operations) expected.addOperation(op);
    const inner = expected.build();
    inner.sign(source);
    const canonical = wrapped
      ? TransactionBuilder.buildFeeBumpTransaction(
        source,
        "100",
        inner,
        network,
      )
      : inner;
    if (wrapped) canonical.sign(source);
    assertEquals(b64(encoded), canonical.toXDR());
  }
  return b64(encoded);
}

describe(`Actual Core${profile.protocol} Classic operation-vector ingress`, () => {
  afterAll(async () => {
    await Deno.writeTextFile(
      config.outputPath,
      JSON.stringify(
        {
          status: results.length === 2 ? "PASS" : "INCOMPLETE",
          protocol: profile.protocol,
          results,
          nativeSurface: "Core administrative tx ingress, not upstream RPC",
          transactionApplicationQualified: false,
          fullTaskAccepted: false,
        },
        null,
        2,
      ) + "\n",
    );
  });
  for (const wrapped of [false, true]) {
    it(`${wrapped ? "wrapped" : "ordinary"} rejects 101 operations before transaction admission and admits the exact 100-operation control`, async () => {
      const core = await CoreEnv.create({
        ...config.options,
        networkPassphrase: network,
        testingHighLimits: false,
        keepDirectory: false,
      });
      let env: Env | undefined;
      try {
        const before = core.latest();
        assertEquals(before.protocolVersion, profile.protocol);
        const header = xdr.LedgerHeader.fromXDR(before.headerXdr, "base64");
        const key = xdr.LedgerKey.account(
          new xdr.LedgerKeyAccount({
            accountId: core.root.xdrAccountId(),
          }),
        );
        const root = (await core.readLedgerEntries([key])).entries[0];
        assert(root?.data.type === "account");
        const encoded = root.toXDR("base64");
        env = await Env.create({
          profile,
          networkPassphrase: network,
          rpc: { autoClose: false },
        });
        await env.testing.ledger.set({
          sequence: before.sequence,
          timestamp: BigInt(before.closeTime),
        });
        await env.testing.network.configure({
          base_fee: BigInt(header.baseFee),
          base_reserve: BigInt(header.baseReserve),
        });
        await env.accounts.import(root);
        const rpc = env.rpc;
        await rpc.server.getLatestLedger();
        const initial = await env.snapshots.capture();
        const cfg = await Deno.readTextFile(join(core.directory, "core.cfg"));
        const match = /^HTTP_PORT=(\d+)$/m.exec(cfg);
        assert(match);
        const address = `http://127.0.0.1:${match[1]}/tx`;
        const send = async (transaction: string) => {
          const url = new URL(address);
          url.searchParams.set("blob", transaction);
          const response = await fetch(url);
          assertEquals(response.status, 200);
          return await response.json();
        };
        const oversized = wire(core.root, root.data.value.seqNum, 101, wrapped);
        const refused = await send(oversized);
        // Pinned Core decodes its bounded XDR vector before constructing a tx.
        assertEquals(refused, { exception: "xvector overflow" });
        const rejected = await rpc.dispatch({
          jsonrpc: "2.0",
          id: 1,
          method: "sendTransaction",
          params: { transaction: oversized },
        });
        assert(rejected?.error);
        assertEquals(rejected.error.code, -32602);
        assertEquals(await env.snapshots.capture(), initial);
        assertEquals(core.latest(), before);
        assertEquals(
          (await core.readLedgerEntries([key])).entries[0]?.toXDR("base64"),
          encoded,
        );
        const control = wire(core.root, root.data.value.seqNum, 100, wrapped);
        const admitted = await send(control);
        assertEquals(admitted.status, "PENDING");
        const accepted = await rpc.dispatch({
          jsonrpc: "2.0",
          id: 2,
          method: "sendTransaction",
          params: { transaction: control },
        });
        assert(accepted?.result && "status" in accepted.result);
        assertEquals(accepted.result.status, "PENDING");
        assertEquals(core.latest(), before);
        assertEquals(
          (await core.readLedgerEntries([key])).entries[0]?.toXDR("base64"),
          encoded,
        );
        assertEquals(
          (await env.accounts.get(core.root.publicKey()))?.toXDR("base64"),
          encoded,
        );
        results.push({
          wrapped,
          oversized,
          refused,
          rejected,
          control,
          admitted,
          accepted,
          rootUnchanged: true,
          ledgerUnchanged: true,
        });
      } finally {
        await env?.dispose();
        await core.dispose();
      }
    });
  }
});
