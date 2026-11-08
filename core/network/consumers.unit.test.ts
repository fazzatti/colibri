import { assert, assertStrictEquals } from "@std/assert";
import { recordColibriTests } from "colibri-internal/tests/recorder/suite.ts";
import {
  Contract,
  createClassicTransactionPipeline,
  createInvokeContractPipeline,
  createReadFromContractPipeline,
  LedgerEntries,
  NativeLiquidityPool,
  NetworkConfig,
  StellarAsset,
} from "@colibri/core";
import { Asset, Keypair } from "stellar-sdk";
import { Server } from "stellar-sdk/rpc";

const { describe, it } = recordColibriTests(import.meta.url);

describe("Core consumers of a bound network connection", () => {
  it("constructs normal clients without a URL and retains explicit overrides", () => {
    const server = new Server("http://127.0.0.1:1", { allowHttp: true });
    const override = new Server("http://127.0.0.1:2", { allowHttp: true });
    const networkConfig = NetworkConfig.CustomNet({
      networkPassphrase: "isolated client test",
      rpcConnection: { server, identity: "client-world" },
    });
    const contractConfig = { wasm: new Uint8Array([0, 97, 115, 109]) };
    assertStrictEquals(
      new Contract({ networkConfig, contractConfig }).rpc,
      server,
    );
    assertStrictEquals(
      new Contract({ networkConfig, contractConfig, rpc: override }).rpc,
      override,
    );
    assertStrictEquals(new LedgerEntries({ networkConfig }).rpc, server);
    assertStrictEquals(new LedgerEntries({ rpc: override }).rpc, override);
    assertStrictEquals(
      new StellarAsset({ networkConfig, asset: Asset.native() }).rpc,
      server,
    );
    assertStrictEquals(
      new StellarAsset({ networkConfig, asset: Asset.native(), rpc: override })
        .rpc,
      override,
    );
    const issued = new Asset(
      "USD",
      Keypair.fromRawEd25519Seed(new Uint8Array(32).fill(1)).publicKey(),
    );
    assertStrictEquals(
      new NativeLiquidityPool({
        networkConfig,
        assets: [Asset.native(), issued],
      }).rpc,
      server,
    );
    assertStrictEquals(
      new NativeLiquidityPool({
        networkConfig,
        assets: [Asset.native(), issued],
        rpc: override,
      }).rpc,
      override,
    );
    for (
      const create of [
        createClassicTransactionPipeline,
        createInvokeContractPipeline,
        createReadFromContractPipeline,
      ]
    ) {
      assert(typeof create({ networkConfig }) === "function");
      assert(typeof create({ networkConfig, rpc: override }) === "function");
    }
  });
});
