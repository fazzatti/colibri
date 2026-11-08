/** Native account conveniences must follow the actual configured Classic base fee. */
import assert from "node:assert/strict";
import { Keypair, Operation, xdr } from "stellar-sdk";
import {
  CoreEnv,
  type CoreEnvOptions,
  ERROR_TTO_COR,
} from "@colibri/test-tooling/env/core";
import { recordColibriTests } from "colibri-internal/tests/recorder/suite.ts";

const configPath = Deno.args[0];
assert(
  configPath,
  "an explicit synthetic native runtime configuration is required",
);
const config = JSON.parse(await Deno.readTextFile(configPath)) as {
  synthetic: boolean;
  options: Omit<CoreEnvOptions, "protocolVersion">;
  outputPath: string;
};
assert.equal(config.synthetic, true);
const { describe, it, afterAll } = recordColibriTests(import.meta.url);
const results: Record<string, unknown>[] = [];
const accountKey = (account: Keypair) =>
  xdr.LedgerKey.account(
    new xdr.LedgerKeyAccount({ accountId: account.xdrAccountId() }),
  );
async function rootEntry(core: CoreEnv) {
  const entry =
    (await core.readLedgerEntries([accountKey(core.root)])).entries[0];
  assert(entry?.data.type === "account");
  return { encoded: entry.toXDR("base64"), account: entry.data.value };
}
function lastFee(core: CoreEnv, expected: bigint) {
  Deno.writeTextFileSync(
    config.outputPath + ".observations.jsonl",
    JSON.stringify({
      protocol: core.latest().protocolVersion,
      phase: "included-classic-transaction",
      expectedFee: String(expected),
      ledger: core.latest(),
    }) + "\n",
    { append: true },
  );
  const closed = xdr.LedgerCloseMeta.fromXDR(
    core.latest().metadataXdr,
    "base64",
  );
  assert.equal(closed.value.txProcessing.length, 1);
  const processed = closed.value.txProcessing[0];
  assert.equal(processed.result.result.feeCharged, expected);
  assert.equal(processed.result.result.result.type, "txSuccess");
  return processed.result.result.toXDR("base64");
}

describe("Actual Core account creation uses configured Classic inclusion fees", () => {
  afterAll(async () => {
    await Deno.writeTextFile(
      config.outputPath,
      JSON.stringify(
        {
          status: results.length === 2 ? "PASS" : "INCOMPLETE",
          results,
          fullTaskAccepted: false,
        },
        null,
        2,
      ) + "\n",
    );
  });
  for (const protocol of [28, 29]) {
    it(`P${protocol} preserves explicit bids and uses the observed fee before and after state restoration`, async () => {
      let core = await CoreEnv.create({
        ...config.options,
        protocolVersion: protocol,
        testingHighLimits: false,
        emitClassicEvents: true,
        networkPassphrase:
          "Colibri configured account fee test; isolated synthetic ledger only",
      });
      const identity = (n: number) =>
        Keypair.fromRawEd25519Seed(new Uint8Array(32).fill(150 + protocol + n));
      const operation = (n: number) =>
        Operation.createAccount({
          destination: identity(n).publicKey(),
          startingBalance: "1",
        });
      try {
        await core.upgrade({ baseFee: 137 });
        await core.close(BigInt(core.latest().closeTime) + 1n);
        assert.equal(core.latest().baseFee, 137);
        const originalFeePool = BigInt(core.latest().feePool);
        const underbidBefore = await rootEntry(core), ledger = core.latest();
        // The former implicit 100-stroop choice is a genuinely invalid bid here.
        const underbid = core.build(core.root, [operation(1)], "100");
        assert.equal(underbid.fee, "100");
        const refused = await core.submit(underbid);
        assert.equal(refused.status, "ERROR");
        assert(refused.error);
        assert.equal(
          xdr.TransactionResult.fromXDR(refused.error, "base64").result.type,
          "txInsufficientFee",
        );
        assert.equal((await rootEntry(core)).encoded, underbidBefore.encoded);
        assert.deepEqual(core.latest(), ledger);

        // Keep the original one-XLM input: at Core's genesis reserve it must fail.
        let reserveError: unknown;
        try {
          await core.createAccount(identity(1), "1");
        } catch (error) {
          reserveError = error;
        }
        const rejectedClose = xdr.LedgerCloseMeta.fromXDR(
          core.latest().metadataXdr,
          "base64",
        );
        await Deno.writeTextFile(
          config.outputPath + ".observations.jsonl",
          JSON.stringify({
            protocol,
            phase: "genesis-reserve-rejection",
            ledger: core.latest(),
            rootBeforeXdr: underbidBefore.encoded,
            rootAfterXdr: (await rootEntry(core)).encoded,
            errorCause: reserveError instanceof Error
              ? reserveError.cause
              : null,
          }) + "\n",
          { append: true },
        );
        assert(reserveError instanceof ERROR_TTO_COR.ADMIN_FAILURE);
        const cause = reserveError.cause;
        assert(
          cause && typeof cause === "object" && "resultXdr" in cause &&
            typeof cause.resultXdr === "string",
        );
        const rejectedResult = xdr.TransactionResult.fromXDR(
          cause.resultXdr,
          "base64",
        );
        assert.equal(
          rejectedClose.value.ledgerHeader.header.baseReserve,
          100_000_000,
        );
        assert.equal(rejectedResult.feeCharged, 137n);
        assert(rejectedResult.result.type === "txFailed");
        const rejectedOperation = rejectedResult.result.value[0];
        assert(
          rejectedOperation.type === "opInner" &&
            rejectedOperation.value.type === "createAccount",
        );
        assert.equal(
          rejectedOperation.value.value.type,
          "createAccountLowReserve",
        );
        const afterReserveFailure = await rootEntry(core);
        assert.equal(
          afterReserveFailure.account.balance,
          underbidBefore.account.balance - 137n,
        );
        assert.equal(
          afterReserveFailure.account.seqNum,
          underbidBefore.account.seqNum + 1n,
        );
        assert.equal(
          (await core.readLedgerEntries([accountKey(identity(1))])).entries[0],
          null,
        );

        // An actual Core upgrade supplies the explicit positive-test reserve context.
        await core.upgrade({ baseReserve: 5_000_000 });
        await core.close(BigInt(core.latest().closeTime) + 1n);
        assert.equal(
          xdr.LedgerHeader.fromXDR(core.latest().headerXdr, "base64")
            .baseReserve,
          5_000_000,
        );
        const initialFeePool = BigInt(core.latest().feePool);
        const before = await rootEntry(core);
        const created = await core.createAccount(identity(1), "1");
        assert.equal(created.balance, 10_000_000n);
        const defaultResult = lastFee(core, 137n);
        const afterFirst = await rootEntry(core);
        assert.equal(
          afterFirst.account.balance,
          before.account.balance - 10_000_000n - 137n,
        );
        assert.equal(afterFirst.account.seqNum, before.account.seqNum + 1n);

        const multiple = core.build(core.root, [operation(2), operation(3)]);
        assert.equal(multiple.fee, "274");
        const sent = await core.submit(multiple);
        assert.equal(sent.status, "PENDING");
        await core.close(BigInt(core.latest().closeTime) + 1n);
        assert.equal(core.transaction(sent.hash).status, "SUCCESS");
        const multipleResult = lastFee(core, 274n);
        const afterMultiple = await rootEntry(core);
        assert.equal(
          afterMultiple.account.balance,
          afterFirst.account.balance - 20_000_000n - 274n,
        );
        assert.equal(
          afterMultiple.account.seqNum,
          afterFirst.account.seqNum + 1n,
        );

        const higher = core.build(core.root, [operation(4)], "1000");
        assert.equal(higher.fee, "1000");
        const highSent = await core.submit(higher);
        assert.equal(highSent.status, "PENDING");
        await core.close(BigInt(core.latest().closeTime) + 1n);
        const higherResult = lastFee(core, 137n);
        const state = await core.captureState();
        await core.dispose();
        core = await CoreEnv.fromState(state, config.options);
        assert.equal(core.latest().baseFee, 137);
        const beforeRestoredCreation = await rootEntry(core);
        await core.createAccount(identity(5), "1");
        const restoredResult = lastFee(core, 137n);
        const afterRestoredCreation = await rootEntry(core);
        assert.equal(
          afterRestoredCreation.account.balance,
          beforeRestoredCreation.account.balance - 10_000_000n - 137n,
        );
        assert.equal(
          afterRestoredCreation.account.seqNum,
          beforeRestoredCreation.account.seqNum + 1n,
        );
        assert.equal(BigInt(core.latest().feePool) - initialFeePool, 685n);
        assert.equal(BigInt(core.latest().feePool) - originalFeePool, 822n);
        const destinations = await core.readLedgerEntries(
          [1, 2, 3, 4, 5].map((n) => accountKey(identity(n))),
        );
        assert(
          destinations.entries.every((entry) =>
            entry?.data.type === "account" &&
            entry.data.value.balance === 10_000_000n
          ),
        );
        results.push({
          protocol,
          configuredBaseFee: 137,
          ordinaryDefaultFee: "137",
          twoOperationFee: "274",
          explicitBid: "1000",
          explicitBidCharge: "137",
          genesisReserveFailureFee: "137",
          explicitPositiveReserve: 5_000_000,
          underbidRejectedWithoutFeeOrSequence: true,
          restoredDefaultFee: "137",
          feePoolDelta: "685",
          allContextsFeePoolDelta: "822",
          resultXdr: [
            defaultResult,
            multipleResult,
            higherResult,
            restoredResult,
          ],
        });
      } finally {
        await core.dispose();
      }
    });
  }
});
