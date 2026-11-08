/** Permanent original-envelope regressions from independent actual Core native state. */
import { assert, assertEquals, assertThrows } from "@std/assert";
import { TransactionBuilder, xdr } from "stellar-sdk";
import { hex, sha, unb64 } from "colibri-env-internal/engine/codec.ts";
import { recordColibriTests } from "colibri-internal/tests/recorder/suite.ts";
import { createAccountEnv } from "colibri-internal/tests/env/account-world.ts";
import {
  coreChangeGroups,
  coreMetadata,
} from "colibri-internal/tests/env/core-comparison.ts";

const { describe, it } = recordColibriTests(import.meta.url);
const network =
  "Colibri native-state CreateAccount parity; isolated synthetic ledger only";
const bytes = (s: string) =>
  Uint8Array.from(s.match(/../g) ?? [], (n) => Number.parseInt(n, 16));
const raw = await Deno.readFile(
  new URL(
    "../../../_internal/env-engine/fixtures/create-account-native-state-core/corpus.json",
    import.meta.url,
  ),
);
assertEquals(
  hex(sha(raw)),
  "929a391c48c324c16a2c4da6092389edc7282d16c6d342daddeaa4a47011e8c0",
);
const corpus = JSON.parse(new TextDecoder().decode(raw)) as {
  schema: number;
  coreSha256: string;
  testingHighLimits: boolean;
  rows: Record<string, unknown>[];
  comparisons: unknown[];
  failures: unknown[];
};
assertEquals(corpus.schema, 1);
assertEquals(
  corpus.coreSha256,
  "380ab48642bd5ad59f6c3e9fce51413ebc03981c4c4b37917d68104121333e14",
);
assertEquals(corpus.testingHighLimits, false);
assertEquals(corpus.rows.length, 14);
assertEquals(corpus.comparisons.length, 14);
assertEquals(corpus.failures, []);
const names = [
  "buying-funding-delta--1",
  "buying-funding-delta-0",
  "buying-funding-delta-1",
  "selling-funding-delta--1",
  "selling-funding-delta-0",
  "selling-funding-delta-1",
  "rich-existing-destination",
];
for (const protocol of [28, 29]) {
  assertEquals(
    corpus.rows.filter((row) => row.protocol === protocol).map((row) =>
      row.name
    ),
    names,
  );
}
const protocol = Number(
  Deno.env.get("COLIBRI_ACCOUNT_CREATION_PROTOCOL") ?? "29",
);
assert(protocol === 28 || protocol === 29);

async function compare(row: Record<string, unknown>) {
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
  const env = await createAccountEnv(r.name, {
    networkPassphrase: network,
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

describe("public CreateAccount matches native Core account-state witnesses", () => {
  for (const name of names) {
    it(`matches original Core ${name}, including fee/state/metadata/persistence`, async () => {
      const row = corpus.rows.find((row) =>
        row.protocol === protocol && row.name === name
      );
      assert(row);
      await compare(row);
    });
  }
});
