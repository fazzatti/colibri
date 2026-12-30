import { assertExists, assertStrictEquals } from "@std/assert";
import { recordColibriTests } from "colibri-internal/tests/recorder/suite.ts";
import { clientLedger } from "colibri-internal/tests/testkit/ledger.ts";
import { Asset, Operation } from "stellar-sdk";
import {
  createClassicTransactionPipeline,
  initializeWithFriendbot,
  LocalSigner,
  NativeAccount,
  NetworkConfig,
} from "@colibri/core";

const { describe, it, observer: suiteObserver } = recordColibriTests(
  import.meta.url,
);

describe("Friendbot and payment client", () => {
  it("returns an arbitrary-tag network config that is immediately usable for Friendbot and classic transactions", async () => {
    const latestLedger = clientLedger({
      containerName: "colibri-stellar-test-ledger-arbitrary-tag",
      containerImageVersion: "v425-latest",
      logLevel: "silent",
    });
    const sender = NativeAccount.fromMasterSigner(
      LocalSigner.generateRandom(),
    );
    const recipient = NativeAccount.fromMasterSigner(
      LocalSigner.generateRandom(),
    );

    try {
      await latestLedger.start();

      const networkDetails = await latestLedger.getNetworkDetails();
      assertStrictEquals(networkDetails.allowHttp, true);
      const networkConfig = NetworkConfig.CustomNet(networkDetails);

      await initializeWithFriendbot(
        networkConfig.friendbotUrl!,
        sender.address(),
        {
          rpcUrl: networkConfig.rpcUrl!,
          allowHttp: networkConfig.allowHttp,
        },
      );
      await initializeWithFriendbot(
        networkConfig.friendbotUrl!,
        recipient.address(),
        {
          rpcUrl: networkConfig.rpcUrl!,
          allowHttp: networkConfig.allowHttp,
        },
      );

      const pipeline = suiteObserver.attach(
        createClassicTransactionPipeline({ networkConfig }),
        { name: "pipeline" },
      );
      const result = await pipeline.run({
        operations: [
          Operation.payment({
            source: sender.address(),
            destination: recipient.address(),
            asset: Asset.native(),
            amount: "1",
          }),
        ],
        config: {
          fee: "10000000",
          timeout: 30,
          source: sender.address(),
          signers: [sender.signer()],
        },
      });

      assertExists(result);
      assertExists(result.hash);
      assertExists(result.response);
    } finally {
      await latestLedger.stop();
      await latestLedger.destroy();
    }
  });
});
