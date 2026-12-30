import { clientTestnet } from "colibri-internal/tests/testkit/testnet.ts";
import { disableSanitizeConfig } from "colibri-internal/tests/disable-sanitize-config.ts";
import { loadWasmFile } from "colibri-internal/util/load-wasm-file.ts";
import { assert, assertEquals, assertExists, assertRejects } from "@std/assert";
import { recordColibriTests } from "colibri-internal/tests/recorder/suite.ts";
import { Buffer } from "node:buffer";
import { nativeToScVal, xdr } from "stellar-sdk";
import { Contract } from "@/contract/index.ts";
import { NativeAccount } from "@/account/native/index.ts";
import { LocalSigner } from "@/signer/local/index.ts";
import { initializeWithFriendbot } from "@/tools/friendbot/initialize-with-friendbot.ts";
import { FT_SPEC } from "colibri-internal/tests/specs/fungible-token.ts";
import {
  TYPES_HARNESS_METHOD,
  TYPES_HARNESS_SPEC,
} from "colibri-internal/tests/specs/types-harness.ts";
import { StrKey } from "@/strkeys/index.ts";
import * as ERROR from "@/contract/error.ts";
import type { TransactionConfig } from "@/common/types/transaction-config/types.ts";

const { beforeAll, describe, it, observer: suiteObserver } = recordColibriTests(
  import.meta.url,
);

describe("[Testnet] Contract", disableSanitizeConfig, () => {
  const networkConfig = clientTestnet;

  const admin = NativeAccount.fromMasterSigner(LocalSigner.generateRandom());

  const config: TransactionConfig = {
    fee: "10000000", // 1 XLM
    timeout: 30,
    source: admin.address(),
    signers: [admin.signer()],
  };

  beforeAll(async () => {
    await initializeWithFriendbot(networkConfig.friendbotUrl, admin.address(), {
      rpcUrl: networkConfig.rpcUrl,
      allowHttp: networkConfig.allowHttp,
    });
  });

  describe("Core features and initialization", () => {
    let wasm: Uint8Array;
    let wasmFt: Uint8Array;
    let wasmHash: string;
    let typesHarnessContractId: string;

    beforeAll(async () => {
      wasm = await loadWasmFile(
        "./_internal/tests/compiled-contracts/types_harness.wasm",
      );

      wasmFt = await loadWasmFile(
        "./_internal/tests/compiled-contracts/fungible_token_contract.wasm",
      );
    });
    it("Initializes with WASM and upload binaries", async () => {
      const contract = suiteObserver.attach(
        new Contract({
          networkConfig,
          contractConfig: {
            wasm: wasm,
          },
        }),
        { name: "contract" },
      );

      await contract.uploadWasm(config);
      assertExists(contract);
      assertExists(contract.getWasmHash());

      wasmHash = contract.getWasmHash() as string;
    });

    it("Initializes with wasm hash and deploys new instance without constructor args", async () => {
      const contract = suiteObserver.attach(
        new Contract({
          networkConfig,
          contractConfig: {
            wasmHash: wasmHash,
          },
        }),
        { name: "contract" },
      );

      await contract.deploy({
        config: config,
      });
      assertExists(contract);
      assertExists(contract.getContractId());
      assert(StrKey.isContractId(contract.getContractId()));

      typesHarnessContractId = contract.getContractId() as string;
    });

    it("Deploys a contract with constructor args", async () => {
      const contract = suiteObserver.attach(
        new Contract({
          networkConfig,
          contractConfig: {
            wasm: wasmFt,
            spec: FT_SPEC,
          },
        }),
        { name: "contract" },
      );

      await contract.uploadWasm(config);

      await contract.deploy({
        config: config,
        constructorArgs: {
          recipient: admin.address(),
          owner: admin.address(),
        },
      });

      assertExists(contract);
      assertExists(contract.getContractId());
      assert(StrKey.isContractId(contract.getContractId()));
    });

    it("Initializes with contract Id and reads from the contract functions", async () => {
      const contract = suiteObserver.attach(
        new Contract({
          networkConfig,
          contractConfig: {
            contractId: typesHarnessContractId,
            spec: TYPES_HARNESS_SPEC,
          },
        }),
        { name: "contract" },
      );

      assertExists(contract);
      assertExists(contract.getContractId());

      const boolValue = await contract.read({
        method: TYPES_HARNESS_METHOD.BOOL,
        methodArgs: { v: true },
      });

      assertExists(boolValue);
      assert(typeof boolValue === "boolean");
      assertEquals(boolValue, true);
    });

    it("Initializes with  contract Id and invokes functions from the contract", async () => {
      const contract = suiteObserver.attach(
        new Contract({
          networkConfig,
          contractConfig: {
            contractId: typesHarnessContractId,
            spec: TYPES_HARNESS_SPEC,
          },
        }),
        { name: "contract" },
      );

      assertExists(contract);
      assertExists(contract.getContractId());

      const result = await contract.invoke({
        method: TYPES_HARNESS_METHOD.STRING,
        methodArgs: {
          v: "test",
        },
        config: config,
      });

      assertExists(result);
      assertExists(result.hash);
      assertExists(result.response);
      assertEquals(
        result.returnValue?.toXdr("base64"),
        nativeToScVal("test", { type: "string" }).toXdr("base64"),
      );
    });

    it("Initializes with  contract Id and invokes functions from the contract without args", async () => {
      const contract = suiteObserver.attach(
        new Contract({
          networkConfig,
          contractConfig: {
            contractId: typesHarnessContractId,
            spec: TYPES_HARNESS_SPEC,
          },
        }),
        { name: "contract" },
      );

      assertExists(contract);
      assertExists(contract.getContractId());

      const result = await contract.invoke({
        method: TYPES_HARNESS_METHOD.VOID,
        config: config,
      });

      assertExists(result);
      assertExists(result.hash);
      assertExists(result.response);
      assertEquals(
        result.returnValue?.toXdr("base64"),
        xdr.ScVal.scvVoid().toXdr("base64"),
      );
    });

    it("Initializes with  contract wasmhash and loads spec the deployed contract", async () => {
      const contract = suiteObserver.attach(
        new Contract({
          networkConfig,
          contractConfig: {
            wasmHash: wasmHash,
          },
        }),
        { name: "contract" },
      );

      assertExists(contract);
      assertExists(contract.getWasmHash());

      await contract.loadSpecFromNetwork();

      assertExists(contract.getSpec());
    });

    it("Initializes with  contract id, loads the wasmhash and loads spec from the deployed contract, then interacts with it", async () => {
      const contract = suiteObserver.attach(
        new Contract({
          networkConfig,
          contractConfig: {
            contractId: typesHarnessContractId,
          },
        }),
        { name: "contract" },
      );

      assertExists(contract);
      assertExists(contract.getContractId());

      await assertRejects(
        async () => await contract.getWasmHash(),
        ERROR.MISSING_REQUIRED_PROPERTY,
      );

      await assertRejects(
        async () => await contract.getSpec(),
        ERROR.MISSING_REQUIRED_PROPERTY,
      );

      await contract.loadSpecFromNetwork();

      assertExists(contract.getWasmHash());
      assertExists(contract.getSpec());
    });

    describe("Errors", () => {
      it("throws FAILED_TO_UPLOAD_WASM for an invalid WASM buffer", async () => {
        const invalidWasm = Buffer.from("invalid wasm");
        const contract = suiteObserver.attach(
          new Contract({
            networkConfig,
            contractConfig: {
              wasm: invalidWasm,
            },
          }),
          { name: "contract" },
        );

        assertExists(contract);

        await assertRejects(
          async () =>
            await contract.uploadWasm({
              fee: "10000000", // 1 XLM
              timeout: 30,
              source: admin.address(),
              signers: [admin.signer()],
            }),
          ERROR.FAILED_TO_UPLOAD_WASM,
        );
      });

      it("throws FAILED_TO_DEPLOY_CONTRACT for an invalid wasmhash buffer", async () => {
        const invalidWasmHash = "invalidwasmhash";
        const contract = suiteObserver.attach(
          new Contract({
            networkConfig,
            contractConfig: {
              wasmHash: invalidWasmHash,
            },
          }),
          { name: "contract" },
        );

        assertExists(contract);

        await assertRejects(
          async () =>
            await contract.deploy({
              config: {
                fee: "10000000", // 1 XLM
                timeout: 30,
                source: admin.address(),
                signers: [admin.signer()],
              },
            }),
          ERROR.FAILED_TO_DEPLOY_CONTRACT,
        );
      });
    });
  });
});
