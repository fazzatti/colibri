import { NetworkConfig } from "@colibri/core";
import { recordColibriTests } from "colibri-internal/tests/recorder/suite.ts";

async function localTestnet() {
  const { startClientNetwork } = await import("./network.ts");
  const local = await startClientNetwork("testnet");
  const { afterAll } = recordColibriTests(import.meta.url);
  afterAll(() => local.close());
  return local.networkConfig;
}

/** Public by default. The environment task confines its worker to loopback. */
export const clientTestnet = Deno.args.includes("--testkit")
  ? await localTestnet()
  : NetworkConfig.TestNet();
