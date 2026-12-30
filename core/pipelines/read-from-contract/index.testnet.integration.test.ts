import { clientTestnet } from "colibri-internal/tests/testkit/testnet.ts";
import { disableSanitizeConfig } from "colibri-internal/tests/disable-sanitize-config.ts";
import { assertEquals, assertExists, assertInstanceOf } from "@std/assert";
import { recordColibriTests } from "colibri-internal/tests/recorder/suite.ts";
import { Asset, nativeToScVal, Operation, xdr } from "stellar-sdk";
import { createReadFromContractPipeline } from "@/pipelines/read-from-contract/index.ts";

const { describe, it, observer: suiteObserver } = recordColibriTests(
  import.meta.url,
);

describe("[Testnet] ReadFromContract Pipeline", disableSanitizeConfig, () => {
  const networkConfig = clientTestnet;
  const xlmContractId = Asset.native().contractId(
    networkConfig.networkPassphrase,
  );

  it("should create a pipeline", () => {
    const readPipe = suiteObserver.attach(
      createReadFromContractPipeline({ networkConfig }),
      { name: "readPipe" },
    );
    assertInstanceOf(readPipe, Object);
    assertEquals(readPipe.id, "ReadFromContractPipeline");
  });
  it("should read from a contract and return the contract returned value", async () => {
    const readPipe = suiteObserver.attach(
      createReadFromContractPipeline({ networkConfig }),
      { name: "readPipe" },
    );
    const decimalsOp = Operation.invokeContractFunction({
      function: "decimals",
      contract: xlmContractId,
      args: [],
    });
    const resultVal = await readPipe.run({
      operations: [decimalsOp],
    });

    assertExists(resultVal);
    assertEquals(resultVal, nativeToScVal("7", { type: "u32" }));
  });

  it("should read from a contract and return 'scvVoid' for no returned value", async () => {
    const readPipe = suiteObserver.attach(
      createReadFromContractPipeline({ networkConfig }),
      { name: "readPipe" },
    );
    const decimalsOp = Operation.invokeContractFunction({
      function: "transfer",
      contract: xlmContractId,
      args: [
        nativeToScVal(xlmContractId, { type: "address" }),
        nativeToScVal(xlmContractId, { type: "address" }),
        nativeToScVal("0", { type: "i128" }),
      ],
    });
    const resultVal = await readPipe.run({
      operations: [decimalsOp],
    });

    assertExists(resultVal);
    assertEquals(resultVal, xdr.ScVal.scvVoid());
  });
});
