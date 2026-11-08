/** Env fixtures composed into existing selected-SDK compatibility lanes. */
import { resolve } from "node:path";
import { command, root } from "../consumers/environment.ts";
import { installedFixture } from "../consumers/fixtures.ts";
import { rewriteImports } from "../consumers/declarations/imports.ts";

async function prepareFixtures(directory: string, installed: boolean) {
  await Deno.mkdir(directory, { recursive: true });
  for (
    const file of [
      "smoke.ts",
      "bound-network.ts",
      "account-creation.ts",
      "historical.ts",
      "http-smoke.ts",
      "browser-entry.ts",
      "browser-http.ts",
    ]
  ) {
    const source = await Deno.readTextFile(
      resolve(root, "_tools/env-consumers", file),
    );
    const content = installed
      ? rewriteImports(
        installedFixture(source),
        (specifier) =>
          specifier.startsWith("./") && specifier.endsWith(".ts")
            ? specifier.slice(0, -3) + ".js"
            : specifier,
      )
      : source;
    await Deno.writeTextFile(resolve(directory, file), content);
  }
  await Deno.copyFile(
    resolve(root, "_internal/env-engine/fixtures/contract.wasm"),
    resolve(directory, "contract.wasm"),
  );
}

/** Run both profiles and HTTP against the source graph's selected native SDK. */
export async function checkDenoEnvConsumer(source: string): Promise<void> {
  const directory = resolve(source, "env-consumer");
  await prepareFixtures(directory, false);
  await Deno.writeTextFile(
    resolve(directory, "run.ts"),
    `
import { runEnvConsumer } from './smoke.ts';
import { runHistoricalConsumer } from './historical.ts';
import { runHttpConsumer } from './http-smoke.ts';
const bytes = await Deno.readFile(new URL('./contract.wasm', import.meta.url));
console.log(JSON.stringify({scope:'selected source graph Env consumer',runtime:Deno.version,current:await runEnvConsumer(bytes),historical:await runHistoricalConsumer(bytes),http:await runHttpConsumer(bytes)},null,2));
`,
  );
  await command(Deno.execPath(), [
    "check",
    "--config",
    "deno.json",
    "env-consumer/run.ts",
  ], source);
  await command(Deno.execPath(), [
    "run",
    "-A",
    "--config",
    "deno.json",
    "env-consumer/run.ts",
  ], source);
}

/** Add Env behavior to installed dnt and JSR-declaration consumer directories. */
export async function checkInstalledEnvConsumer(
  consumer: string,
): Promise<void> {
  const directory = resolve(consumer, "env-consumer");
  await prepareFixtures(directory, true);
  await Deno.writeTextFile(
    resolve(directory, "run.ts"),
    `
import { readFile, writeFile } from 'node:fs/promises';
import { runEnvConsumer } from './smoke.js';
import { runHistoricalConsumer } from './historical.js';
import { runHttpConsumer } from './http-smoke.js';
const bytes = new Uint8Array(await readFile(new URL('../contract.wasm', import.meta.url)));
const result = {scope:'installed package Env consumer',runtime:process.versions,current:await runEnvConsumer(bytes),historical:await runHistoricalConsumer(bytes),http:await runHttpConsumer(bytes)};
await writeFile(new URL('../result.json',import.meta.url),JSON.stringify(result,null,2)+'\\n');
console.log(JSON.stringify(result,null,2));
`,
  );
  await command("npx", [
    "--no-install",
    "tsc",
    "env-consumer/run.ts",
    "--outDir",
    "env-consumer/out",
    "--module",
    "nodenext",
    "--target",
    "ES2023",
    "--strict",
    "--types",
    "node",
    "--skipLibCheck",
  ], consumer);
  await command("node", ["env-consumer/out/run.js"], consumer);
}

/** Reuse the lane's installed Playwright and browsers; never install another copy. */
export async function checkEnvBrowsers(consumer: string): Promise<void> {
  const directory = resolve(consumer, "env-consumer");
  const driver = rewriteImports(
    installedFixture(
      await Deno.readTextFile(
        resolve(root, "_tools/env-consumers/run-browsers.ts"),
      ),
    ),
    (specifier) =>
      specifier === "npm:playwright@1.61.0" ? "playwright" : specifier,
  );
  await Deno.writeTextFile(resolve(directory, "browser-driver.ts"), driver);
  await command("npx", [
    "--no-install",
    "esbuild",
    "env-consumer/browser-entry.ts",
    "--bundle",
    "--platform=browser",
    "--format=esm",
    "--outfile=env-consumer/browser.js",
  ], consumer);
  await command("npx", [
    "--no-install",
    "esbuild",
    "env-consumer/browser-driver.ts",
    "--bundle",
    "--platform=node",
    "--format=esm",
    "--external:playwright",
    "--external:@colibri/*",
    "--outfile=env-consumer/browser-driver.mjs",
  ], consumer);
  await command("node", [
    "env-consumer/browser-driver.mjs",
    "env-consumer/browser.js",
    "env-consumer/contract.wasm",
    "env-consumer/browser-result.json",
  ], consumer);
}
