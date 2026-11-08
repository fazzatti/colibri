/** Original Core envelopes through the public Env/RPC route; no replacement actors. */
import { assert, assertEquals, assertThrows } from "@std/assert";
import { TransactionBuilder, xdr } from "stellar-sdk";
import {
  createEngineProfile,
  currentEngine,
  Env,
} from "@colibri/test-tooling/env";
import { b64, hex, sha, unb64 } from "@/env/engine/codec.ts";
import { recordColibriTests } from "colibri-internal/tests/recorder/suite.ts";
import {
  coreChangeGroups as grouped,
  coreMetadata as metadata,
} from "colibri-internal/tests/env/core-comparison.ts";

const { describe, it } = recordColibriTests(import.meta.url);
const network =
  "Colibri CreateAccount transition witnesses; isolated synthetic ledger only";
const bytes = (value: string) =>
  Uint8Array.from(
    value.match(/../g) ?? [],
    (pair) => Number.parseInt(pair, 16),
  );
interface Entry {
  keyHex: string;
  entryHex: string;
}
interface Case {
  protocol: number;
  classicEventsEnabled: boolean;
  name: string;
  ledger: number;
  timestamp: string;
  networkIdHex: string;
  baseReserve: number;
  beforeTransaction: Entry[];
  after: Entry[];
  envelopeHex: string;
  transactionResultHex: string;
  transactionMetaHex: string;
  feeProcessingHex: string[];
}

describe("public CreateAccount matches original actual-Core witnesses", () => {
  it("matches every enabled-event boundary, rich-source, sponsorship and memo case for its pinned profile", async () => {
    const raw = await Deno.readFile(
      new URL(
        "../../../_internal/env-engine/fixtures/create-account-core.json",
        import.meta.url,
      ),
    );
    assertEquals(
      hex(sha(raw)),
      "03ad4499f8ec8cdb1e77dc55942e40235d2857ad9ddd291d64c83e12a5485c85",
    );
    const corpus = JSON.parse(new TextDecoder().decode(raw)) as {
      schema: number;
      coreRevision: string;
      coreSha256: string;
      testingHighLimits: boolean;
      cases: Case[];
    };
    assertEquals(corpus.schema, 1);
    assertEquals(
      corpus.coreRevision,
      "a9d72b0cac3a89ebbcf926af449ac73089e0f8f7",
    );
    assertEquals(
      corpus.coreSha256,
      "380ab48642bd5ad59f6c3e9fce51413ebc03981c4c4b37917d68104121333e14",
    );
    assertEquals(corpus.testingHighLimits, false);
    assertEquals(corpus.cases.length, 84);
    const directory = Deno.env.get("COLIBRI_ACCOUNT_CREATION_ARTIFACT_DIR");
    const protocol = Deno.env.get("COLIBRI_ACCOUNT_CREATION_PROTOCOL") ?? "29";
    assert(protocol === "28" || protocol === "29");
    const stem = directory + "/" +
      (protocol === "28" ? "host-28-0-2" : "host-29-0-1");
    const profile = directory
      ? createEngineProfile(
        JSON.parse(await Deno.readTextFile(stem + ".json")),
        async () => b64(await Deno.readFile(stem + ".wasm.gz")),
      )
      : currentEngine;
    assertEquals(profile.protocol, Number(protocol));
    // The public ingress emits Classic events; the unchanged private native
    // suite separately compares both Core event modes. No case-name exclusions.
    const cases = corpus.cases.filter((row) =>
      row.protocol === profile.protocol && row.classicEventsEnabled
    );
    assertEquals(cases.length, 21);
    for (const row of cases) {
      const env = await Env.create({
        profile,
        networkPassphrase: network,
        seed: row.name,
        rpc: { autoClose: false },
      });
      try {
        assertEquals(
          row.networkIdHex,
          hex(sha(new TextEncoder().encode(network))),
        );
        await env.testing.ledger.set({
          sequence: row.ledger - 1,
          timestamp: BigInt(row.timestamp) - 1n,
        });
        await env.testing.network.configure({
          base_reserve: BigInt(row.baseReserve),
        });
        for (const entry of row.beforeTransaction) {
          const native = xdr.LedgerEntry.fromXDR(bytes(entry.entryHex));
          const imported = await env.accounts.import(native);
          assertThrows(() => imported.account.signer());
          assertEquals(
            (await env.accounts.get(imported.address))?.toXDR(),
            native.toXDR(),
            row.name,
          );
        }
        const original = xdr.TransactionEnvelope.fromXDR(
          bytes(row.envelopeHex),
        );
        const submitted = await env.rpc.server.sendTransaction(
          TransactionBuilder.fromXDR(original, network),
        );
        assertEquals(submitted.status, "PENDING", row.name);
        assertEquals(
          (await env.rpc.close({ timestamp: BigInt(row.timestamp) })).included,
          [submitted.hash],
          row.name,
        );
        const result = await env.rpc.server.getTransaction(submitted.hash);
        assert(result.status !== "NOT_FOUND", row.name);
        assertEquals(result.envelopeXdr.toXDR(), original.toXDR(), row.name);
        assertEquals(
          result.resultXdr.toXDR(),
          bytes(row.transactionResultHex),
          row.name,
        );
        assertEquals(
          metadata(result.resultMetaXdr),
          metadata(xdr.TransactionMeta.fromXDR(bytes(row.transactionMetaHex))),
          row.name,
        );
        const retained =
          (await env.rpc.snapshot()).ledgers[0].transactions[0].classicReplay;
        assert(retained, row.name);
        assertEquals(
          grouped(
            xdr.decodeArray(xdr.LedgerEntryChange, unb64(retained.feeChanges)),
          ),
          grouped(
            row.feeProcessingHex.map((change) =>
              xdr.LedgerEntryChange.fromXDR(bytes(change))
            ),
          ),
          row.name,
        );
        const expected = new Map(
          row.after.map((entry) => [entry.keyHex, entry.entryHex]),
        );
        const keys = [
          ...new Set(
            [...row.beforeTransaction, ...row.after].map((entry) =>
              entry.keyHex
            ),
          ),
        ];
        const actual = await env.storage.inspect(
          keys.map((key) => xdr.LedgerKey.fromXDR(bytes(key))),
        );
        assertEquals(
          actual.map((entry) =>
            entry.state === "missing" ? undefined : entry.entry.toXDR("hex")
          ),
          keys.map((key) => expected.get(key)),
          row.name,
        );
      } finally {
        await env.dispose();
      }
    }
  });
});
