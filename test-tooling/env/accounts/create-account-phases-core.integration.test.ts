/** All original creation phase witnesses through normal public submission; no new actors or bypass. */
import { assert, assertEquals, assertThrows } from "@std/assert";
import { stub } from "@std/testing/mock";
import { TransactionBuilder, xdr } from "stellar-sdk";
import { createAccountEnv } from "colibri-internal/tests/env/account-world.ts";
import {
  coreBytes,
  coreChangeGroups,
  coreMetadata,
} from "colibri-internal/tests/env/core-comparison.ts";
import { hex, sha, unb64 } from "@/env/engine/codec.ts";
import { recordColibriTests } from "colibri-internal/tests/recorder/suite.ts";

const { describe, it } = recordColibriTests(import.meta.url);
const network =
  "Colibri original preconditions/phase witnesses; isolated synthetic ledger only";
interface Entry {
  keyHex: string;
  entryHex: string;
}
interface Case {
  protocol: number;
  name: string;
  admitted: boolean;
  included: boolean;
  enforceTimeout: boolean;
  baseFee: number;
  baseReserve: number;
  networkIdHex: string;
  admission: {
    headerSequence: number;
    validationSequence: number;
    timestamp: string;
  };
  closedLedger: { ledger: number; timestamp: string } | null;
  application: { ledger: number; timestamp: string } | null;
  beforeTransaction: Entry[];
  after: Entry[];
  envelopeHex: string;
  transactionResultHex: string | null;
  transactionMetaHex: string | null;
  feeProcessingHex: string[];
}

describe("public account creation preserves actual Core admission and application phases", () => {
  it("compares all74 original V2, sequence, age/gap, signer, malformed and nomination cases for its protocol", async () => {
    const raw = await Deno.readFile(
      new URL(
        "../../../_internal/env-engine/fixtures/preconditions-core.json",
        import.meta.url,
      ),
    );
    assertEquals(
      hex(sha(raw)),
      "cd2da90843f5300000a1954cba00ea6136f50d5b4599df18ba4d285c52245ad4",
    );
    const corpus = JSON.parse(new TextDecoder().decode(raw)) as {
      schema: number;
      coreRevision: string;
      coreSha256: string;
      testingHighLimits: boolean;
      classicEventsEnabled: boolean;
      casesPerProtocol: number;
      caseNames: string[];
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
    assertEquals(corpus.classicEventsEnabled, true);
    assertEquals(corpus.casesPerProtocol, 74);
    assertEquals(corpus.cases.length, 148);
    assertEquals(new Set(corpus.caseNames).size, 74);
    const protocol = Number(
      Deno.env.get("COLIBRI_ACCOUNT_CREATION_PROTOCOL") ?? "29",
    );
    assert(protocol === 28 || protocol === 29);
    const cases = corpus.cases.filter((row) => row.protocol === protocol);
    assertEquals(cases.map((row) => row.name), corpus.caseNames);
    for (const row of cases) {
      // Env's explicit timeout policy uses local time. Align only that test
      // clock with the exact recorded Core phase; never rewrite signed bounds.
      let localTime = BigInt(row.admission.timestamp);
      using clock = stub(Date, "now", () => Number(localTime) * 1000);
      const env = await createAccountEnv(row.name, {
        networkPassphrase: network,
        enforceTimeout: row.enforceTimeout,
        rpc: { autoClose: false },
      });
      try {
        assertEquals(env.profile.protocol, row.protocol);
        assertEquals(env.auth.envelope, "enforce");
        assertEquals(
          row.networkIdHex,
          hex(sha(new TextEncoder().encode(network))),
        );
        assertEquals(
          row.admission.validationSequence,
          row.admission.headerSequence + 1,
        );
        await env.testing.ledger.set({
          sequence: row.admission.headerSequence,
          timestamp: localTime,
        });
        await env.testing.network.configure({
          base_fee: BigInt(row.baseFee),
          base_reserve: BigInt(row.baseReserve),
        });
        for (const entry of row.beforeTransaction) {
          const native = xdr.LedgerEntry.fromXDR(coreBytes(entry.entryHex));
          const imported = await env.accounts.import(native);
          assertThrows(() => imported.account.signer());
          assertEquals(
            (await env.accounts.get(imported.address))?.toXDR(),
            native.toXDR(),
            row.name,
          );
        }
        const original = xdr.TransactionEnvelope.fromXDR(
          coreBytes(row.envelopeHex),
        );
        assert(original.type === "envelopeTypeTx");
        assert(
          original.value.tx.operations.every((op) =>
            op.body.type === "createAccount"
          ),
        );
        const server = env.rpc.server;
        const before = await env.snapshots.capture();
        const sent = await server.sendTransaction(
          TransactionBuilder.fromXDR(original, network),
        );
        if (!row.admitted) {
          assertEquals(sent.status, "ERROR", row.name);
          assert(
            row.transactionResultHex !== null && sent.errorResult,
            row.name,
          );
          assertEquals(
            sent.errorResult.toXDR(),
            coreBytes(row.transactionResultHex),
            row.name,
          );
          assertEquals(await env.snapshots.capture(), before, row.name);
        } else {
          assertEquals(sent.status, "PENDING", row.name);
          const pending = await env.snapshots.capture();
          assertEquals(
            await env.snapshots.export(pending),
            pending.bytes,
            row.name,
          );
          await env.snapshots.restore(pending);
          assertEquals(await env.snapshots.capture(), pending, row.name);
          assert(row.closedLedger !== null, row.name);
          localTime = BigInt(row.closedLedger.timestamp);
          const closed = await env.rpc.close({ timestamp: localTime });
          assertEquals(closed.ledger, row.closedLedger.ledger, row.name);
          assertEquals(
            closed.included,
            row.included ? [sent.hash] : [],
            row.name,
          );
          const result = await server.getTransaction(sent.hash);
          if (!row.included) {
            assertEquals(result.status, "NOT_FOUND", row.name);
            assertEquals(closed.remaining, [sent.hash], row.name);
            const excluded = await env.snapshots.capture();
            const fork = await env.snapshots.fork(excluded);
            try {
              assertEquals(await fork.snapshots.capture(), excluded, row.name);
              await env.snapshots.restore(excluded);
              assertEquals(await env.snapshots.capture(), excluded, row.name);
            } finally {
              await fork.dispose();
            }
          } else {
            assert(result.status !== "NOT_FOUND", row.name);
            assert(
              row.transactionResultHex !== null &&
                row.transactionMetaHex !== null,
              row.name,
            );
            assertEquals(
              result.envelopeXdr.toXDR(),
              original.toXDR(),
              row.name,
            );
            assertEquals(
              result.resultXdr.toXDR(),
              coreBytes(row.transactionResultHex),
              row.name,
            );
            assertEquals(
              coreMetadata(result.resultMetaXdr),
              coreMetadata(
                xdr.TransactionMeta.fromXDR(coreBytes(row.transactionMetaHex)),
              ),
              row.name,
            );
            const retained =
              (await env.rpc.snapshot()).ledgers[0].transactions[0]
                .classicReplay;
            assert(retained, row.name);
            assertEquals(
              coreChangeGroups(
                xdr.decodeArray(
                  xdr.LedgerEntryChange,
                  unb64(retained.feeChanges),
                ),
              ),
              coreChangeGroups(
                row.feeProcessingHex.map((change) =>
                  xdr.LedgerEntryChange.fromXDR(coreBytes(change))
                ),
              ),
              row.name,
            );
          }
        }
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
          keys.map((key) => xdr.LedgerKey.fromXDR(coreBytes(key))),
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
      assert(clock.calls.length > 0);
    }
  });
});
