/** Actual Core native-state witnesses and original-envelope public Env comparisons. */
import { assert, assertEquals, assertThrows } from "@std/assert";
import { CoreEnv } from "@colibri/test-tooling/env/core";
import { createEngineProfile, Env } from "@colibri/test-tooling/env";
import {
  Asset,
  hash,
  Keypair,
  Operation,
  TransactionBuilder,
  xdr,
} from "stellar-sdk";
import { b64, hex, unb64 } from "colibri-env-internal/engine/codec.ts";
import {
  coreChangeGroups,
  coreMetadata,
} from "colibri-internal/tests/env/core-comparison.ts";

const output = Deno.args[0],
  binary = Deno.env.get("COLIBRI_CORE_BINARY"),
  manifestPath = Deno.env.get("COLIBRI_CORE_MANIFEST"),
  profileRoot = Deno.env.get("COLIBRI_NATIVE_PROFILE_ROOT"),
  worldRoot = Deno.env.get("COLIBRI_NATIVE_WORLD_ROOT");
assert(
  output?.startsWith("/") && binary && manifestPath && profileRoot && worldRoot,
);
const manifest = JSON.parse(await Deno.readTextFile(manifestPath));
assertEquals(
  manifest.sha256,
  "380ab48642bd5ad59f6c3e9fce51413ebc03981c4c4b37917d68104121333e14",
);
const network =
  "Colibri native-state CreateAccount parity; isolated synthetic ledger only";
const identity = (n: number) =>
  Keypair.fromRawEd25519Seed(new Uint8Array(32).fill(n));
const issuer = identity(190), cosigner = identity(191);
const accountKey = (who: Keypair) =>
  xdr.LedgerKey.account(
    new xdr.LedgerKeyAccount({ accountId: who.xdrAccountId() }),
  );
const amount = (n: bigint) =>
  `${n / 10_000_000n}.${String(n % 10_000_000n).padStart(7, "0")}`;
const bytes = (s: string) =>
  Uint8Array.from(s.match(/../g) ?? [], (n) => Number.parseInt(n, 16));
let activeCore: CoreEnv | undefined;
Deno.addSignalListener("SIGTERM", () => {
  void (async () => {
    try {
      await activeCore?.dispose();
    } finally {
      Deno.exit(143);
    }
  })();
});
const rows: Record<string, unknown>[] = [],
  comparisons: Record<string, unknown>[] = [];
const failures: Record<string, unknown>[] = [];
async function entries(core: CoreEnv, keys: xdr.LedgerKey[]) {
  const found = await core.readLedgerEntries(keys);
  return found.entries.flatMap((entry, n) =>
    entry
      ? [{ keyHex: hex(keys[n].toXDR()), entryHex: hex(entry.toXDR()) }]
      : []
  );
}
async function apply(
  core: CoreEnv,
  source: Keypair,
  operations: xdr.Operation[],
) {
  const tx = core.build(source, operations), submitted = await core.submit(tx);
  assertEquals(submitted.status, "PENDING", "setup admission");
  await core.close(BigInt(core.latest().closeTime) + 1n);
  assertEquals(
    core.transaction(submitted.hash).status,
    "SUCCESS",
    "setup application",
  );
}
async function richAccount(
  core: CoreEnv,
  who: Keypair,
  code: string,
  liability: "buying" | "selling",
) {
  await core.createAccount(who, "100");
  const asset = new Asset(code, issuer.publicKey());
  await apply(core, who, [Operation.changeTrust({ asset, limit: "1000" })]);
  await apply(core, issuer, [
    Operation.payment({ destination: who.publicKey(), asset, amount: "1" }),
  ]);
  await apply(core, who, [Operation.manageSellOffer({
    selling: liability === "selling" ? Asset.native() : asset,
    buying: liability === "buying" ? Asset.native() : asset,
    amount: "0.0000500",
    price: "1",
  })]);
  await apply(core, who, [
    Operation.setOptions({ setFlags: 3, homeDomain: "funding.example" }),
  ]);
  const value = core.account(who.publicKey());
  assert(value.ext.type === "v1");
  assertEquals(value.ext.value.liabilities.toXdrObject(), {
    buying: liability === "buying" ? 500n : 0n,
    selling: liability === "selling" ? 500n : 0n,
  });
  assertEquals(value.numSubEntries, 2);
}
async function compare(
  row: typeof rows[number],
  profile: ReturnType<typeof createEngineProfile>,
) {
  const r = row as unknown as {
    name: string;
    protocol: number;
    admission: { sequence: number; closeTime: string };
    closed: { sequence: number; closeTime: string };
    before: { keyHex: string; entryHex: string }[];
    after: { keyHex: string; entryHex: string }[];
    keysHex: string[];
    envelopeHex: string;
    resultHex: string;
    metaHex: string;
    feeChangesHex: string[];
  };
  const env = await Env.create({
    profile,
    networkPassphrase: network,
    seed: r.name,
    rpc: { autoClose: false },
  });
  try {
    await env.testing.ledger.set({
      sequence: r.admission.sequence,
      timestamp: BigInt(r.admission.closeTime),
    });
    await env.testing.network.configure({ base_reserve: 5_000_000n });
    for (const input of r.before) {
      const native = xdr.LedgerEntry.fromXDR(bytes(input.entryHex));
      assert(native.data.type === "account");
      const imported = await env.accounts.import(native);
      assertThrows(() => imported.account.signer());
      assertEquals(
        (await env.accounts.get(imported.address))?.toXDR(),
        native.toXDR(),
      );
    }
    const envelope = xdr.TransactionEnvelope.fromXDR(bytes(r.envelopeHex));
    const submitted = await env.rpc.server.sendTransaction(
      TransactionBuilder.fromXDR(envelope, network),
    );
    assertEquals(submitted.status, "PENDING");
    assertEquals(
      (await env.rpc.close({ timestamp: BigInt(r.closed.closeTime) })).included,
      [submitted.hash],
    );
    const actual = await env.rpc.server.getTransaction(submitted.hash);
    assert(actual.status !== "NOT_FOUND");
    assertEquals(actual.envelopeXdr.toXDR(), envelope.toXDR());
    assertEquals(actual.resultXdr.toXDR(), bytes(r.resultHex));
    assertEquals(
      coreMetadata(actual.resultMetaXdr),
      coreMetadata(xdr.TransactionMeta.fromXDR(bytes(r.metaHex))),
    );
    const snapshot = await env.rpc.snapshot(),
      retained = snapshot.ledgers[0].transactions[0].classicReplay;
    assert(retained);
    assertEquals(
      coreChangeGroups(
        xdr.decodeArray(xdr.LedgerEntryChange, unb64(retained.feeChanges)),
      ),
      coreChangeGroups(
        r.feeChangesHex.map((c) => xdr.LedgerEntryChange.fromXDR(bytes(c))),
      ),
    );
    const wanted = new Map(
      r.after.map((entry) => [entry.keyHex, entry.entryHex]),
    );
    const state = await env.storage.inspect(
      r.keysHex.map((k) => xdr.LedgerKey.fromXDR(bytes(k))),
    );
    assertEquals(
      state.map((v) =>
        v.state === "missing" ? undefined : v.entry.toXDR("hex")
      ),
      r.keysHex.map((k) => wanted.get(k)),
    );
    const saved = await env.snapshots.capture();
    await env.snapshots.restore(saved);
    assertEquals(await env.snapshots.capture(), saved);
    assertEquals(
      (await env.rpc.server.getTransaction(submitted.hash)).status,
      actual.status,
    );
  } finally {
    await env.dispose();
  }
}
for (const protocol of [28, 29]) {
  const stem = `${profileRoot}/artifacts-p${protocol}/host-${
    protocol === 28 ? "28-0-2" : "29-0-1"
  }`;
  const profile = createEngineProfile(
    JSON.parse(await Deno.readTextFile(stem + ".json")),
    async () => b64(await Deno.readFile(stem + ".wasm.gz")),
  );
  assertEquals(profile.protocol, protocol);
  const core = await CoreEnv.create({
    binary,
    manifest,
    protocolVersion: protocol,
    testingHighLimits: false,
    emitClassicEvents: true,
    networkPassphrase: network,
    parentDirectory: worldRoot,
  });
  activeCore = core;
  try {
    await core.upgrade({ baseReserve: 5_000_000 });
    await core.close(BigInt(core.latest().closeTime) + 1n);
    await core.createAccount(issuer, "1000");
    for (let index = 0; index < 7; index++) {
      const liability = index < 3 ? "buying" : "selling",
        delta = BigInt(index % 3) - 1n;
      const owner = identity(100 + index), destination = identity(220 + index);
      const name = index < 6
        ? `${liability}-funding-delta-${delta}`
        : "rich-existing-destination";
      if (index < 6) {
        await richAccount(core, owner, "F" + index, liability);
        const before = core.account(owner.publicKey());
        const desired = BigInt(2 + before.numSubEntries) * 5_000_000n +
          10_000_000n + 100n + (liability === "selling" ? 500n : 0n) + delta;
        await apply(core, owner, [
          Operation.payment({
            destination: core.root.publicKey(),
            asset: Asset.native(),
            amount: amount(before.balance - desired - 100n),
          }),
        ]);
        assertEquals(core.account(owner.publicKey()).balance, desired);
      } else {
        await core.createAccount(owner, "100");
        await richAccount(core, destination, "RICH", "buying");
        await apply(core, destination, [
          Operation.setOptions({
            signer: { ed25519PublicKey: cosigner.publicKey(), weight: 1 },
            lowThreshold: 2,
            medThreshold: 3,
            highThreshold: 4,
            homeDomain: "destination.example",
          }),
        ]);
      }
      const keys = [accountKey(owner), accountKey(destination)],
        before = await entries(core, keys),
        admission = core.latest();
      const tx = core.build(owner, [
        Operation.createAccount({
          destination: destination.publicKey(),
          startingBalance: index < 6 ? "1" : "0",
        }),
      ]);
      const submitted = await core.submit(tx);
      assertEquals(submitted.status, "PENDING");
      const closed = await core.close(BigInt(admission.closeTime) + 1n),
        actual = core.transaction(submitted.hash);
      assert(actual.status !== "NOT_FOUND");
      const metadata = xdr.LedgerCloseMeta.fromXDR(
        closed.metadataXdr,
        "base64",
      );
      assertEquals(metadata.value.txProcessing.length, 1);
      const processing = metadata.value.txProcessing[0];
      const row = {
        name,
        protocol,
        networkIdHex: hex(hash(network)),
        admission,
        closed,
        keysHex: keys.map((k) => hex(k.toXDR())),
        before,
        after: await entries(core, keys),
        envelopeHex: hex(tx.toEnvelope().toXDR()),
        resultHex: hex(
          xdr.TransactionResult.fromXDR(actual.resultXdr, "base64").toXDR(),
        ),
        metaHex: hex(processing.txApplyProcessing.toXDR()),
        feeChangesHex: processing.feeProcessing.map((c) => hex(c.toXDR())),
      };
      // Commit independent observations BEFORE semantic expectations or Env comparisons.
      rows.push(row);
      await Deno.writeTextFile(
        output + ".rows.jsonl",
        JSON.stringify(row) + "\n",
        { append: true },
      );
      try {
        const result = xdr.TransactionResult.fromXDR(
          actual.resultXdr,
          "base64",
        );
        assertEquals(result.feeCharged, 100n);
        assertEquals(
          actual.status,
          index === 6 || delta < 0n ? "FAILED" : "SUCCESS",
        );
        await compare(row, profile);
        comparisons.push({ protocol, name, status: "PASS" });
        console.log(`PASS P${protocol} ${name}`);
      } catch (error) {
        failures.push({
          protocol,
          name,
          error: error instanceof Error ? error.stack : String(error),
        });
        console.error(`FAIL P${protocol} ${name}: ${error}`);
      }
      await Deno.writeTextFile(
        output + ".comparisons.json",
        JSON.stringify({ comparisons, failures }, null, 2),
      );
    }
  } finally {
    await core.dispose();
    activeCore = undefined;
  }
}
await Deno.writeTextFile(
  output,
  JSON.stringify(
    {
      schema: 1,
      coreSha256: manifest.sha256,
      testingHighLimits: false,
      scope:
        "Account read/write footprint, original signed Core envelopes; real offers/trustlines set up native liabilities. Earlier synthetic account cases remain distinct.",
      rows,
      comparisons,
      failures,
      fullTaskAccepted: false,
    },
    null,
    2,
  ),
);
assertEquals(rows.length, 14);
assertEquals(comparisons.length, 14);
assertEquals(failures, []);
