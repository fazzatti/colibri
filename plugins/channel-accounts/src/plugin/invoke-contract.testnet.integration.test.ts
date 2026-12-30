import { clientTestnet } from "colibri-internal/tests/testkit/testnet.ts";
import { disableSanitizeConfig } from "colibri-internal/tests/disable-sanitize-config.ts";
import { assertEquals, assertExists } from "@std/assert";
import { recordColibriTests } from "colibri-internal/tests/recorder/suite.ts";
import {
  createInvokeContractPipeline,
  initializeWithFriendbot,
  LocalSigner,
  NativeAccount,
  type TransactionConfig,
} from "@colibri/core";
import {
  Asset,
  FeeBumpTransaction,
  Operation,
  type Transaction,
  TransactionBuilder,
  type xdr,
} from "stellar-sdk";
import { createFeeBumpPlugin } from "@colibri/plugin-fee-bump";
import { ChannelAccounts, createChannelAccountsPlugin } from "@/index.ts";

const { beforeAll, describe, it, observer: suiteObserver } = recordColibriTests(
  import.meta.url,
);

const asEnvelopeXdr = (
  envelopeXdr: string | xdr.TransactionEnvelope,
): string =>
  typeof envelopeXdr === "string" ? envelopeXdr : envelopeXdr.toXdr("base64");

const parseSubmittedTransaction = (
  envelopeXdr: string | xdr.TransactionEnvelope,
  networkPassphrase: string,
): Transaction | FeeBumpTransaction =>
  TransactionBuilder.fromXdr(
    asEnvelopeXdr(envelopeXdr),
    networkPassphrase,
  ) as Transaction | FeeBumpTransaction;

const getInnerTransaction = (
  transaction: Transaction | FeeBumpTransaction,
): Transaction =>
  transaction instanceof FeeBumpTransaction
    ? transaction.innerTransaction
    : transaction;

describe(
  "[Testnet] InvokeContract channel accounts plugin",
  disableSanitizeConfig,
  () => {
    const networkConfig = clientTestnet;

    const sponsor = NativeAccount.fromMasterSigner(
      LocalSigner.generateRandom(),
    );
    const actor = NativeAccount.fromMasterSigner(LocalSigner.generateRandom());

    const sponsorConfig: TransactionConfig = {
      fee: "10000000",
      timeout: 30,
      source: sponsor.address(),
      signers: [sponsor.signer()],
    };

    const actorConfig: TransactionConfig = {
      fee: "10000000",
      timeout: 30,
      source: actor.address(),
      signers: [actor.signer()],
    };

    beforeAll(async () => {
      await initializeWithFriendbot(
        networkConfig.friendbotUrl,
        sponsor.address(),
        {
          rpcUrl: networkConfig.rpcUrl,
          allowHttp: networkConfig.allowHttp,
        },
      );
      await initializeWithFriendbot(
        networkConfig.friendbotUrl,
        actor.address(),
        {
          rpcUrl: networkConfig.rpcUrl,
          allowHttp: networkConfig.allowHttp,
        },
      );
    });

    it("uses a registered channel account when invoking a contract", async () => {
      const [channel] = await ChannelAccounts.open({
        numberOfChannels: 1,
        sponsor,
        networkConfig,
        config: sponsorConfig,
      });

      const plugin = createChannelAccountsPlugin({
        channels: [channel],
      });
      const feeBumpPlugin = createFeeBumpPlugin({
        networkConfig,
        feeBumpConfig: {
          source: sponsor.address(),
          fee: "20000000",
          signers: [sponsor.signer()],
        },
      });

      const pipeline = suiteObserver.attach(
        createInvokeContractPipeline({ networkConfig }),
        { name: "pipeline" },
      );
      pipeline.use(plugin);
      pipeline.use(feeBumpPlugin);

      const xlmContractId = Asset.native().contractId(
        networkConfig.networkPassphrase,
      );

      const result = await pipeline.run({
        operations: [
          Operation.invokeContractFunction({
            contract: xlmContractId,
            function: "decimals",
            args: [],
          }),
        ],
        config: actorConfig,
      });

      assertExists(result);
      assertExists(result.hash);
      assertExists(result.response);
      assertExists(result.returnValue);

      const transaction = parseSubmittedTransaction(
        result.response.envelopeXdr,
        networkConfig.networkPassphrase,
      );
      const innerTransaction = getInnerTransaction(transaction);

      assertEquals(innerTransaction.source, channel.address());
      assertEquals(plugin.getChannels().map((item) => item.address()), [
        channel.address(),
      ]);
    });
  },
);
