import { assert, assertEquals } from "@std/assert";
import {
  LedgerEntries,
  type LocalSigner,
  NetworkConfig,
  sendTransaction,
} from "@colibri/core";
import { Operation, TransactionBuilder, xdr } from "stellar-sdk";
import { Server } from "stellar-sdk/rpc";
import type {
  CanonicalSetup,
  FixtureControls,
  ProviderFactory,
} from "colibri-internal/tests/env-scenarios/types.ts";

/** Existing owned Core/RPC fixture. This adapter never launches or selects infrastructure. */
export interface RpcScenarioOptions {
  url: string;
  protocol: 28 | 29;
  networkPassphrase: string;
  image: string;
  fundingSigner: LocalSigner;
  /** Only independently qualified controls may be supplied. */
  controls?: FixtureControls;
  canonicalSetup?: (setup: CanonicalSetup) => void;
}

const settingIds = [
  xdr.ConfigSettingId.configSettingContractMaxSizeBytes,
  xdr.ConfigSettingId.configSettingContractComputeV0,
  xdr.ConfigSettingId.configSettingContractLedgerCostV0,
  xdr.ConfigSettingId.configSettingContractLedgerCostExtV0,
  xdr.ConfigSettingId.configSettingContractHistoricalDataV0,
  xdr.ConfigSettingId.configSettingContractEventsV0,
  xdr.ConfigSettingId.configSettingContractBandwidthV0,
  xdr.ConfigSettingId.configSettingStateArchival,
  xdr.ConfigSettingId.configSettingContractCostParamsCpuInstructions,
  xdr.ConfigSettingId.configSettingContractCostParamsMemoryBytes,
  xdr.ConfigSettingId.configSettingLiveSorobanStateSizeWindow,
  xdr.ConfigSettingId.configSettingContractDataKeySizeBytes,
  xdr.ConfigSettingId.configSettingContractDataEntrySizeBytes,
];
const settingKey = (configSettingId: xdr.ConfigSettingId) =>
  xdr.LedgerKey.configSetting(
    new xdr.LedgerKeyConfigSetting({ configSettingId }),
  );

/** Real RPC setup and funding; shared scenario assertions remain provider-independent. */
export function createRpcScenarioProvider(
  options: RpcScenarioOptions,
): ProviderFactory {
  const url = new URL(options.url);
  assert(url.protocol === "http:" && url.hostname === "127.0.0.1" && url.port);
  assert(
    url.username === "" && url.password === "" && url.search === "" &&
      url.hash === "",
  );
  assert(options.networkPassphrase === "Standalone Network ; February 2017");
  assert(/^sha256:[a-f0-9]{64}$/.test(options.image));
  return async (id) => {
    const rpc = new Server(options.url, { allowHttp: true, timeout: 60 });
    const network = await rpc.getNetwork();
    assertEquals(network.passphrase, options.networkPassphrase);
    assertEquals(Number(network.protocolVersion), options.protocol);
    const initialAccounts: CanonicalSetup["initialAccounts"][number][] = [];
    let disposed = false;
    const open = () => assert(!disposed, "RPC scenario provider is disposed");
    const capturedConfiguration = async () => {
      open();
      const response = await rpc.getLedgerEntries(
        ...settingIds.map(settingKey),
      );
      assertEquals(response.entries.length, settingIds.length);
      return {
        entriesXdr: settingIds.map((id) => {
          const entry = response.entries.find((e) =>
            e.val.type === "configSetting" && e.val.value.type === id.name
          )?.val;
          assert(entry?.type === "configSetting");
          return entry.value.toXdr("base64");
        }),
        provenance: {
          label: `owned-Core-RPC-P${options.protocol}`,
          source: options.image,
          ledger: response.latestLedger,
        },
      };
    };
    return {
      identity: {
        kind: "core-rpc",
        name: `Core-RPC-P${options.protocol}-${id}`,
        protocol: options.protocol,
        networkPassphrase: options.networkPassphrase,
        engineOrImage: options.image,
      },
      networkConfig: NetworkConfig.CustomNet({
        networkPassphrase: options.networkPassphrase,
        rpcUrl: options.url,
        allowHttp: true,
        rpcConnection: { server: rpc, identity: `owned-core-rpc-${id}` },
      }),
      controls: options.controls,
      async registerAccount(request) {
        open();
        assert(
          request.sequence === undefined &&
            !initialAccounts.some((a) => a.address === request.address),
        );
        assert(request.balanceStroops > 0n);
        const balance = `${request.balanceStroops / 10000000n}.${
          (request.balanceStroops % 10000000n).toString().padStart(7, "0")
        }`;
        const tx = new TransactionBuilder(
          await rpc.getAccount(options.fundingSigner.publicKey()),
          {
            fee: "100",
            networkPassphrase: options.networkPassphrase,
          },
        ).addOperation(
          Operation.createAccount({
            destination: request.address,
            startingBalance: balance,
          }),
        ).setTimeout(0).build();
        await options.fundingSigner.signTransaction(tx);
        await sendTransaction({
          transaction: tx,
          rpc,
          options: { waitIntervalInMs: 1000, timeoutInSeconds: 60 },
        });
        const created = await new LedgerEntries({
          networkConfig: NetworkConfig.CustomNet({
            networkPassphrase: options.networkPassphrase,
            rpcUrl: options.url,
            allowHttp: true,
            rpcConnection: { server: rpc, identity: `owned-funding-${id}` },
          }),
        }).account({ accountId: request.address });
        assertEquals(created.balance, request.balanceStroops);
        const state = {
          address: request.address,
          sequence: created.sequenceNumber,
          balanceStroops: created.balance,
        };
        initialAccounts.push(state);
        if (initialAccounts.length === 3 && options.canonicalSetup) {
          const configuration = await capturedConfiguration();
          const ledger = await rpc.getLatestLedger();
          const records = await rpc.getLedgers({
            startLedger: ledger.sequence,
            pagination: { limit: 1 },
          });
          assertEquals(records.ledgers.length, 1);
          const header = records.ledgers[0].headerXdr.header;
          assertEquals(header.ledgerSeq, ledger.sequence);
          options.canonicalSetup({
            protocol: options.protocol,
            networkPassphrase: options.networkPassphrase,
            ledger: {
              sequence: ledger.sequence,
              timestamp: header.scpValue.closeTime,
            },
            configuration,
            initialAccounts: structuredClone(initialAccounts),
          });
        }
        return state;
      },
      async prepareConfigurationRead() {
        open();
        const response = await rpc.getLedgerEntries(settingKey(settingIds[0]));
        assertEquals(response.entries.length, 1);
        const value = response.entries[0].val;
        assert(
          value.type === "configSetting" &&
            value.value.type === "configSettingContractMaxSizeBytes",
        );
        return {
          id: "configSettingContractMaxSizeBytes",
          entryXdr: value.toXdr("base64"),
        };
      },
      capturedConfiguration,
      dispose: () => {
        disposed = true;
        return Promise.resolve();
      },
    };
  };
}
