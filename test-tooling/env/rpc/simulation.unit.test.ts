import { assertEquals, assertRejects } from "@std/assert";
import { recordColibriTests } from "colibri-internal/tests/recorder/suite.ts";
import {
  Account,
  Address,
  Contract,
  Keypair,
  SorobanDataBuilder,
  TransactionBuilder,
  xdr,
} from "stellar-sdk";
import { b64, hex } from "@/env/engine/codec.ts";
import { HostExecutionError } from "@/env/error.ts";
import type { StorageEffect } from "@/env/storage/types.ts";
import type {
  TransactionSimulationOptions,
  TransactionSimulationReceipt,
} from "@/env/transactions/types.ts";
import * as ERROR from "@/env/rpc/error.ts";
import { simulateTransaction } from "@/env/rpc/simulation.ts";

const { describe, it } = recordColibriTests(import.meta.url);
const network = "RPC projection fixture";
const signer = Keypair.fromRawEd25519Seed(new Uint8Array(32).fill(4));
const contract = new Contract(
  Address.contract(new Uint8Array(32).fill(8)).toString(),
);
const tx = new TransactionBuilder(new Account(signer.publicKey(), "0"), {
  networkPassphrase: network,
  fee: "100",
})
  .addOperation(contract.call("get")).setTimeout(0).build();
const key = xdr.LedgerKey.contractData(
  new xdr.LedgerKeyContractData({
    contract: Address.fromString(contract.contractId()).toScAddress(),
    key: xdr.ScVal.scvSymbol("n"),
    durability: xdr.ContractDataDurability.persistent,
  }),
);
function entry(value: number): xdr.LedgerEntry {
  return new xdr.LedgerEntry({
    lastModifiedLedgerSeq: 100,
    data: xdr.LedgerEntryData.contractData(
      new xdr.ContractDataEntry({
        ext: xdr.ExtensionPoint.v0(),
        contract: Address.fromString(contract.contractId()).toScAddress(),
        key: xdr.ScVal.scvSymbol("n"),
        durability: xdr.ContractDataDurability.persistent,
        val: xdr.ScVal.scvU32(value),
      }),
    ),
    ext: xdr.LedgerEntryExt.v0(),
  });
}
const diagnostic = new xdr.DiagnosticEvent({
  inSuccessfulContractCall: true,
  event: new xdr.ContractEvent({
    ext: xdr.ExtensionPoint.v0(),
    contractId: null,
    type: xdr.ContractEventType.diagnostic,
    body: xdr.ContractEventBody.v0(
      new xdr.ContractEventV0({ topics: [], data: xdr.ScVal.scvU32(7) }),
    ),
  }),
});
function fixture() {
  const calls: { envelope: string; options?: TransactionSimulationOptions }[] =
    [];
  const receipt: TransactionSimulationReceipt = {
    operation: "invokeHostFunction",
    basis: {
      engineId: "fixture",
      protocol: 29,
      configFingerprint: "0".repeat(64),
      ledger: 100,
    },
    transactionData: new SorobanDataBuilder().setResourceFee("10").build(),
    resourceFee: 10n,
    quote: {
      basis: "pinned-simulation",
      minimumResourceFee: 10n,
      rawMinimumResourceFee: 10n,
      adjustments: [],
    },
    returnValue: xdr.ScVal.scvU32(7),
    auth: [],
    events: [],
    diagnostics: [diagnostic],
    effects: [],
    changes: [],
    instructions: 500,
    memory: 100,
    packet: { meta: {}, blobs: [] },
  };
  const env: Parameters<typeof simulateTransaction>[0] = {
    networkPassphrase: network,
    ledger: {
      info: () => ({ sequence: 100, timestamp: 1700000000n, protocol: 29 }),
    },
    transactions: {
      simulate: (envelope, options) => {
        calls.push({ envelope: b64(envelope.toXDR()), options });
        return Promise.resolve(receipt);
      },
    },
  };
  return { env, receipt, calls };
}

describe("RPC simulation projection", () => {
  it("preserves invocation values, controls, restore preamble and precise created/updated/deleted state differences", async () => {
    const f = fixture();
    const before = entry(7), after = entry(8);
    const effect = (
      kind: StorageEffect["kind"],
      previous?: xdr.LedgerEntry,
      next?: xdr.LedgerEntry,
    ): StorageEffect => ({
      kind,
      key,
      before: previous,
      after: next,
      beforeLocation: previous ? "resident" : "missing",
      afterLocation: next ? "resident" : "missing",
    });
    Object.assign(f.receipt, {
      effects: [
        effect("created", undefined, after),
        effect("updated", before, after),
        effect("deleted", before),
        effect("extended", before, before),
        effect("discarded"),
      ],
      restorePreamble: {
        transactionData: f.receipt.transactionData,
        minimumResourceFee: 3n,
      },
    });
    const result = await simulateTransaction(f.env, {
      transaction: tx.toXDR(),
      authMode: "enforce",
      useUpgradedAuth: true,
      resourceConfig: {},
    });
    assertEquals(f.calls, [{
      envelope: tx.toXDR(),
      options: { authMode: "enforce", useUpgradedAuth: true },
    }]);
    assertEquals(result.id, hex(tx.hash()));
    assertEquals(result.latestLedger, 100);
    assertEquals(result.minResourceFee, "10");
    assertEquals(result.results, [{
      xdr: b64(xdr.ScVal.scvU32(7).toXDR()),
      auth: [],
    }]);
    assertEquals(result.events, [b64(diagnostic.toXDR())]);
    assertEquals(result.restorePreamble, {
      transactionData: b64(f.receipt.transactionData.toXDR()),
      minResourceFee: "3",
    });
    assertEquals(result.stateChanges, [
      {
        type: 0,
        key: b64(key.toXDR()),
        before: null,
        after: b64(after.toXDR()),
      },
      {
        type: 1,
        key: b64(key.toXDR()),
        before: b64(before.toXDR()),
        after: b64(after.toXDR()),
      },
      {
        type: 2,
        key: b64(key.toXDR()),
        before: b64(before.toXDR()),
        after: null,
      },
    ]);
    Object.assign(f.receipt, {
      operation: "restoreFootprint",
      returnValue: undefined,
      restorePreamble: undefined,
      effects: [],
    });
    const ttl = await simulateTransaction(f.env, {
      transaction: tx.toXDR(),
      authMode: "record_allow_nonroot",
      useUpgradedAuth: false,
    });
    assertEquals(ttl.results, undefined);
    assertEquals(ttl.restorePreamble, undefined);
    assertEquals(ttl.stateChanges, []);
    await simulateTransaction(f.env, {
      transaction: tx.toXDR(),
      authMode: "record",
    });
  });

  it("returns host diagnostics for ordinary simulation failure and preserves infrastructure rejection", async () => {
    const f = fixture();
    f.env.transactions.simulate = () =>
      Promise.reject(
        new HostExecutionError({
          meta: { error: "guest failure", diagnostics: [0] },
          blobs: [diagnostic.toXDR()],
        }),
      );
    assertEquals(
      await simulateTransaction(f.env, { transaction: tx.toXDR() }),
      {
        id: hex(tx.hash()),
        latestLedger: 100,
        error: "guest failure",
        events: [b64(diagnostic.toXDR())],
      },
    );
    f.env.transactions.simulate = () =>
      Promise.reject(new HostExecutionError({ meta: {}, blobs: [] }));
    assertEquals(
      (await simulateTransaction(f.env, { transaction: tx.toXDR() })).events,
      [],
    );
    f.env.transactions.simulate = () =>
      Promise.reject(new Error("engine unavailable"));
    await assertRejects(
      () => simulateTransaction(f.env, { transaction: tx.toXDR() }),
      Error,
      "engine unavailable",
    );
  });

  it("rejects unsupported or malformed controls before entering the engine", async () => {
    const f = fixture();
    for (
      const controls of [{ authMode: "invalid" }, { useUpgradedAuth: 1 }, {
        other: true,
      }, { resourceConfig: null }]
    ) {
      await assertRejects(
        () =>
          simulateTransaction(f.env, { transaction: tx.toXDR(), ...controls }),
        ERROR.INVALID_PARAMS,
      );
    }
    await assertRejects(
      () =>
        simulateTransaction(f.env, {
          transaction: tx.toXDR(),
          resourceConfig: { instructionLeeway: 1 },
        }),
      ERROR.UNSUPPORTED_CAPABILITY,
    );
    assertEquals(f.calls, []);
  });
});
