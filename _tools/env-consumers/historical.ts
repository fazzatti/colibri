/** Run the same real client flow with an explicitly installed historical engine. */
import { host28Engine, supportedEngines } from "@colibri/test-ledger-engines";
import { type ConsumerResult, runEnvConsumer } from "./smoke.ts";

export async function runHistoricalConsumer(
  guestWasm: Uint8Array,
): Promise<ConsumerResult> {
  if (supportedEngines[host28Engine.id] !== host28Engine) {
    throw new Error(
      "Historical catalog identity differs from exported profile",
    );
  }
  const result = await runEnvConsumer(guestWasm, { profile: host28Engine });
  if (result.protocol !== 28 || result.engine.id !== "host-28.0.2") {
    throw new Error("Historical profile silently selected a different engine");
  }
  return result;
}
