import { assertExists, assertStrictEquals } from "@std/assert";
import { recordColibriTests } from "colibri-internal/tests/recorder/suite.ts";
import {
  createClassicTransactionPipeline,
  initializeWithFriendbot,
  LocalSigner,
  NativeAccount,
} from "@colibri/core";
import { Asset, Operation } from "stellar-sdk";
import { startStellarTestLedger } from "@/env/server/index.ts";
const { describe, it, observer: suiteObserver } = recordColibriTests(
  import.meta.url,
);
describe("StellarTestLedger client", () => {
  it("supports the Quickstart Friendbot and classic payment workflow through the local network configuration", async () => {
    const local = await startStellarTestLedger();
    const sender = NativeAccount.fromMasterSigner(
      LocalSigner.generateRandom(),
    );
    const recipient = NativeAccount.fromMasterSigner(
      LocalSigner.generateRandom(),
    );

    try {
      const networkDetails = local.networkConfig;
      assertStrictEquals(networkDetails.allowHttp, true);
      const networkConfig = networkDetails;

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
      const result = await pipeline({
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
      await local.close();
    }
  });
});
