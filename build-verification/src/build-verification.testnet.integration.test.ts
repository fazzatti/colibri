import { clientTestnet } from "colibri-internal/tests/testkit/testnet.ts";
import { disableSanitizeConfig } from "colibri-internal/tests/disable-sanitize-config.ts";
import { assertEquals } from "@std/assert";
import { recordColibriTests } from "colibri-internal/tests/recorder/suite.ts";
import { Buffer } from "node:buffer";
import {
  Contract,
  initializeWithFriendbot,
  LocalSigner,
  NativeAccount,
  type TransactionConfig,
} from "@colibri/core";
import { ContractBuildVerifier } from "@/verifier/index.ts";

const { beforeAll, describe, it, observer: suiteObserver } = recordColibriTests(
  import.meta.url,
);

const FIXTURE_ROOT = new URL(
  "../../_internal/build-verification/fixtures/",
  import.meta.url,
);
const V1_HASH =
  "5fdf963895895d6f9420b737172087489681eb45725a6bea32b5802a0f17907e";
const networkConfig = clientTestnet;
const account = NativeAccount.fromMasterSigner(LocalSigner.generateRandom());
const transactionConfig: TransactionConfig = {
  fee: "1000000",
  timeout: 60,
  source: account.address(),
  signers: [account.signer()],
};
let sourceArchive: Uint8Array;
let wasmHash: string;
let contractId: string;

const source = () => ({
  type: "archive" as const,
  bytes: sourceArchive,
  name: "upgradeable-source.tar.gz",
});

beforeAll(async () => {
  const [wasm, archive] = await Promise.all([
    Deno.readFile(new URL("upgradeable-v1.wasm", FIXTURE_ROOT)),
    Deno.readFile(new URL("upgradeable-source.tar.gz", FIXTURE_ROOT)),
  ]);
  sourceArchive = archive;
  await initializeWithFriendbot(
    networkConfig.friendbotUrl,
    account.address(),
    { rpcUrl: networkConfig.rpcUrl, allowHttp: networkConfig.allowHttp },
  );

  const contract = suiteObserver.attach(
    new Contract({
      networkConfig,
      contractConfig: { wasm: Buffer.from(wasm) },
    }),
    { name: "contract" },
  );
  await contract.uploadWasm(transactionConfig);
  wasmHash = contract.getWasmHash();
  await contract.deploy({ config: transactionConfig });
  contractId = contract.getContractId();
});

describe(
  "Testnet build-verification conformance",
  disableSanitizeConfig,
  () => {
    it("deploys an ephemeral fixture and verifies NetworkConfig and granular target resolution", async () => {
      assertEquals(wasmHash, V1_HASH);
      const byContract = await new ContractBuildVerifier({
        network: { networkConfig },
        allowBuildNetwork: true,
        limits: { timeoutMs: 5 * 60 * 1000 },
      }).verify({
        target: { contractId },
        source: source(),
      });
      assertEquals(byContract.status, "verified");
      assertEquals(byContract.evidence.network?.input, "networkConfig");
      assertEquals(byContract.evidence.target?.wasmHash, V1_HASH);
      assertEquals(byContract.evidence.execution?.networkEnabled, true);

      const byHash = await new ContractBuildVerifier({
        network: {
          rpcUrl: networkConfig.rpcUrl,
          networkPassphrase: networkConfig.networkPassphrase,
          allowHttp: networkConfig.allowHttp,
        },
        allowBuildNetwork: true,
        limits: { timeoutMs: 5 * 60 * 1000 },
      }).verify({
        target: { wasmHash },
        source: source(),
      });
      assertEquals(byHash.status, "verified");
      assertEquals(byHash.evidence.network?.input, "rpcUrl");
      assertEquals(byHash.evidence.target?.kind, "wasmHash");
      assertEquals(byHash.evidence.artifact?.sha256, V1_HASH);
    });
  },
);
