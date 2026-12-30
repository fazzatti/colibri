import { Quickstart } from "@colibri/test-tooling/quickstart";
import type { RunningStellarTestLedger } from "@colibri/test-tooling/env/server";

/** Only share the operations that clients use. Container tests always use Docker. */
export function clientLedger(
  options: ConstructorParameters<typeof Quickstart>[0],
  ledgerIntervalMs?: number,
) {
  if (!Deno.args.includes("--testkit")) return new Quickstart(options);
  let running: RunningStellarTestLedger;
  const details = () => {
    const {
      rpcUrl,
      archiveRpcUrl,
      friendbotUrl,
      networkPassphrase,
      allowHttp,
    } = running.networkConfig;
    return Promise.resolve({
      rpcUrl,
      archiveRpcUrl,
      friendbotUrl,
      networkPassphrase,
      allowHttp,
    });
  };
  const close = () => running.close();
  return {
    async start() {
      const { startClientNetwork } = await import("./network.ts");
      running = await startClientNetwork("quickstart", ledgerIntervalMs);
    },
    getNetworkDetails: details,
    getNetworkConfiguration: details,
    stop: close,
    destroy: close,
  };
}
