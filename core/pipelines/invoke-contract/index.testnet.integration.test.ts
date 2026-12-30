import { clientTestnet } from "colibri-internal/tests/testkit/testnet.ts";
import {
  assert,
  assertEquals,
  assertExists,
  assertInstanceOf,
} from "@std/assert";
import { recordColibriTests } from "colibri-internal/tests/recorder/suite.ts";
import { disableSanitizeConfig } from "colibri-internal/tests/disable-sanitize-config.ts";
import { Asset, nativeToScVal, Operation, xdr } from "stellar-sdk";
import { Api, Server } from "stellar-sdk/rpc";
import { createInvokeContractPipeline } from "@/pipelines/invoke-contract/index.ts";
import { initializeWithFriendbot } from "@/tools/friendbot/initialize-with-friendbot.ts";
import type { TransactionConfig } from "@/common/types/transaction-config/types.ts";
import type { Ed25519PublicKey } from "@/strkeys/types.ts";
import { NativeAccount } from "@/account/native/index.ts";
import { LocalSigner } from "@/signer/local/index.ts";
import type { InvokeContractOutput } from "@/pipelines/invoke-contract/types.ts";

const { beforeAll, describe, it, observer: suiteObserver } = recordColibriTests(
  import.meta.url,
);

const assertConfirmedSorobanFee = (
  result: InvokeContractOutput,
  expected: { inclusion?: bigint; max?: bigint },
) => {
  const envelope = result.response.envelopeXdr;
  assertEquals(envelope.type, "envelopeTypeTx");
  if (envelope.type !== "envelopeTypeTx") {
    throw new Error("Expected a v1 transaction envelope");
  }
  const transaction = envelope.v1.tx;
  const totalFee = BigInt(transaction.fee);
  const resourceFee = transaction.ext.type === "sorobanData"
    ? transaction.ext.sorobanData.resourceFee
    : 0n;
  const inclusionFee = totalFee - resourceFee;
  const chargedFee = result.response.resultXdr.feeCharged;

  if (expected.inclusion !== undefined) {
    assertEquals(inclusionFee, expected.inclusion);
  }
  if (expected.max !== undefined) {
    assertEquals(totalFee, expected.max);
  }
  assert(resourceFee > 0n);
  assert(inclusionFee >= 100n);
  assert(chargedFee > 0n);
  assert(chargedFee <= totalFee);
};

describe(
  "[Testnet] InvokeContract Pipeline",
  disableSanitizeConfig,
  () => {
    const networkConfig = clientTestnet;
    const xlmContractId = Asset.native().contractId(
      networkConfig.networkPassphrase,
    );

    const john = NativeAccount.fromMasterSigner(LocalSigner.generateRandom());

    const txConfig: TransactionConfig = {
      fee: "100",
      timeout: 30,
      source: john.address(),
      signers: [john.signer()],
    };

    beforeAll(async () => {
      await initializeWithFriendbot(
        networkConfig.friendbotUrl,
        john.address() as Ed25519PublicKey,
        {
          rpcUrl: networkConfig.rpcUrl,
          allowHttp: networkConfig.allowHttp,
        },
      );
    });

    describe("Basic tests", () => {
      it("should create a pipeline", () => {
        const invokePipe = suiteObserver.attach(
          createInvokeContractPipeline({ networkConfig }),
          { name: "invokePipe" },
        );
        assertInstanceOf(invokePipe, Object);
        assertEquals(invokePipe.id, "InvokeContractPipeline");
      });

      it("should invoke a contract and return the output of the pipeline", async () => {
        const invokePipe = suiteObserver.attach(
          createInvokeContractPipeline({ networkConfig }),
          { name: "invokePipe" },
        );
        const decimalsOp = Operation.invokeContractFunction({
          function: "decimals",
          contract: xlmContractId,
          args: [],
        });

        const result = await invokePipe.run({
          operations: [decimalsOp],
          config: txConfig,
        });

        assertExists(result);
        assertExists(result.hash);
        assertExists(result.response);
        assertEquals(result.returnValue, nativeToScVal("7", { type: "u32" }));
      });

      describe("Confirmed transaction fees", () => {
        const decimalsOperation = () =>
          Operation.invokeContractFunction({
            function: "decimals",
            contract: xlmContractId,
            args: [],
          });

        const runWithFee = (fee: TransactionConfig["fee"]) =>
          suiteObserver.attach(
            createInvokeContractPipeline({ networkConfig }),
            { name: "createInvokeContractPipeline" },
          ).run({
            operations: [decimalsOperation()],
            config: { ...txConfig, fee },
          });

        it("confirms that a string remains the Soroban inclusion fee", async () => {
          const result = await runWithFee("101");

          assertConfirmedSorobanFee(result, { inclusion: 101n });
        });

        it("confirms an explicit Soroban base fee", async () => {
          const result = await runWithFee({ base: "102" });

          assertConfirmedSorobanFee(result, { inclusion: 102n });
        });

        it("confirms an exact Soroban inclusion fee", async () => {
          const result = await runWithFee({ inclusion: "103" });

          assertConfirmedSorobanFee(result, { inclusion: 103n });
        });

        it("confirms the total Soroban transaction fee is capped", async () => {
          const result = await runWithFee({ max: "10000000" });

          assertConfirmedSorobanFee(result, { max: 10000000n });
        });
      });

      it("confirms resource padding in the submitted native envelope", async () => {
        const rpc = new Server(networkConfig.rpcUrl!, {
          allowHttp: networkConfig.allowHttp,
        });
        const simulate = rpc.simulateTransaction.bind(rpc);
        let simulatedData: xdr.SorobanTransactionData | undefined;
        rpc.simulateTransaction = async (...args) => {
          const response = await simulate(...args);
          if (Api.isSimulationSuccess(response)) {
            simulatedData = response.transactionData.build();
          }
          return response;
        };
        const invoke = createInvokeContractPipeline({ networkConfig, rpc });
        const result = await invoke({
          operations: [Operation.invokeContractFunction({
            function: "decimals",
            contract: xlmContractId,
            args: [],
          })],
          config: {
            ...txConfig,
            resources: {
              padding: {
                instructions: { percent: 10 },
                writeBytes: { amount: 10 },
                resourceFee: { amount: "100000" },
              },
            },
          },
        });
        assertExists(simulatedData);
        const envelope = result.response.envelopeXdr;
        assert(envelope.type === "envelopeTypeTx");
        assert(envelope.v1.tx.ext.type === "sorobanData");
        const submitted = envelope.v1.tx.ext.sorobanData;
        assertEquals(
          submitted.resources.instructions,
          simulatedData.resources.instructions +
            Math.ceil(simulatedData.resources.instructions / 10),
        );
        assertEquals(
          submitted.resources.writeBytes,
          simulatedData.resources.writeBytes + 10,
        );
        assertEquals(
          submitted.resourceFee,
          simulatedData.resourceFee + 100000n,
        );
        assertConfirmedSorobanFee(result, { inclusion: 100n });
      });
    });

    describe("Multi-transaction", () => {
      const bob = NativeAccount.fromMasterSigner(LocalSigner.generateRandom());
      const alice = NativeAccount.fromMasterSigner(
        LocalSigner.generateRandom(),
      );

      beforeAll(async () => {
        await initializeWithFriendbot(
          networkConfig.friendbotUrl,
          bob.address() as Ed25519PublicKey,
          {
            rpcUrl: networkConfig.rpcUrl,
            allowHttp: networkConfig.allowHttp,
          },
        );
        await initializeWithFriendbot(
          networkConfig.friendbotUrl,
          alice.address() as Ed25519PublicKey,
          {
            rpcUrl: networkConfig.rpcUrl,
            allowHttp: networkConfig.allowHttp,
          },
        );
      });

      it("should handle envelope and soroban authorization", async () => {
        const invokePipe = suiteObserver.attach(
          createInvokeContractPipeline({ networkConfig }),
          { name: "invokePipe" },
        );
        const transferOp = Operation.invokeContractFunction({
          function: "transfer",
          contract: xlmContractId,
          args: [
            nativeToScVal(bob.address(), { type: "address" }),
            nativeToScVal(alice.address(), { type: "address" }),
            nativeToScVal("10000000", { type: "i128" }), // 1 XLM (7 decimals)
          ],
        });

        const txConfig: TransactionConfig = {
          fee: "10000",
          timeout: 30,
          source: john.address(),
          signers: [john.signer(), bob.signer()],
        };

        const result = await invokePipe.run({
          operations: [transferOp],
          config: txConfig,
        });

        assertExists(result);
        assertExists(result.hash);
        assertExists(result.response);
        assertEquals(result.returnValue, xdr.ScVal.scvVoid());
      });
    });
  },
);
