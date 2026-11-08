/** Run the public package consumer with the repository's real fixture WASM. */
import { runEnvConsumer } from "./smoke.ts";
import { runHistoricalConsumer } from "./historical.ts";

const fixture = new URL(
  "../../_internal/env-engine/fixtures/contract.wasm",
  import.meta.url,
);
const started = performance.now();
const bytes = await Deno.readFile(fixture);
const current = await runEnvConsumer(bytes);
const historical = await runHistoricalConsumer(bytes);
const receipt = {
  testedAt: new Date().toISOString(),
  runtime: Deno.version,
  scope: "Actual source-package Env, SDK adapter and Colibri clients",
  elapsedMs: performance.now() - started,
  current,
  historical,
};
if (Deno.args[0]) {
  await Deno.writeTextFile(
    Deno.args[0],
    JSON.stringify(receipt, null, 2) + "\n",
  );
}
console.log(JSON.stringify(receipt, null, 2));
