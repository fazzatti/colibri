/** Execute a fresh installed-package consumer using a configured Node runtime. */
import { resolve } from "node:path";
import { installedFixture } from "../consumers/fixtures.ts";
import { rewriteImports } from "../consumers/declarations/imports.ts";

const [directory, nodeExecutable, npmExecutable] = Deno.args;
if (!directory || !nodeExecutable || !npmExecutable) {
  throw new Error(
    "Usage: run-node.ts artifacts-directory /path/to/node /path/to/npm",
  );
}
const artifacts = resolve(directory);
const manifest = JSON.parse(
  await Deno.readTextFile(resolve(artifacts, "manifest.json")),
);
const consumer = resolve(artifacts, "consumer");
await Deno.mkdir(consumer, { recursive: true });
await Deno.writeTextFile(
  resolve(consumer, "package.json"),
  JSON.stringify(
    {
      private: true,
      type: "module",
      dependencies: {
        "@jsr/fifo__convee": manifest.conveeArchive
          ? `file:${manifest.conveeArchive}`
          : "2.4.1",
      },
      overrides: { "@jsr/fifo__convee": "$@jsr/fifo__convee" },
    },
    null,
    2,
  ),
);
await Deno.writeTextFile(
  resolve(consumer, ".npmrc"),
  "@jsr:registry=https://npm.jsr.io\noffline=true\nignore-scripts=true\naudit=false\nfund=false\n",
);
const commands: unknown[] = [];
async function run(executable: string, args: string[]): Promise<void> {
  const started = performance.now();
  const result = await new Deno.Command(executable, {
    args,
    cwd: consumer,
    stdout: "piped",
    stderr: "piped",
  }).output();
  const stdout = new TextDecoder().decode(result.stdout);
  const stderr = new TextDecoder().decode(result.stderr);
  commands.push({
    executable,
    args,
    elapsedMs: performance.now() - started,
    exitCode: result.code,
    stdout,
    stderr,
  });
  console.log(stdout);
  if (stderr) console.error(stderr);
  await Deno.writeTextFile(
    resolve(consumer, "commands.json"),
    JSON.stringify(commands, null, 2) + "\n",
  );
  if (!result.success) {
    throw new Error(
      `ENV_CONSUMER_COMMAND_FAILED: ${executable} (${result.code})`,
    );
  }
}
await run(nodeExecutable, ["--version"]);
await run(nodeExecutable, [
  npmExecutable,
  "install",
  "--offline",
  "--ignore-scripts",
  "--no-audit",
  "--no-fund",
  ...manifest.packages.map((pkg: { archive: string }) => pkg.archive),
  "@stellar/stellar-sdk@17.2.1",
  "typescript@5.9.3",
  "typescript6@npm:typescript@6.0.3",
  "@types/node@22.20.2",
  "esbuild@0.28.2",
]);
const assetReceipts = [];
for (const pkg of manifest.packages) {
  for (const asset of pkg.assets ?? []) {
    const bytes = await Deno.readFile(
      resolve(consumer, "node_modules", pkg.name, asset.path),
    );
    const sha256 = Array.from(
      new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)),
      (byte) => byte.toString(16).padStart(2, "0"),
    ).join("");
    if (sha256 !== asset.sha256) {
      throw new Error(
        `ENV_CONSUMER_INSTALLED_ASSET: ${pkg.name}/${asset.path}`,
      );
    }
    assetReceipts.push({
      package: pkg.name,
      path: asset.path,
      bytes: bytes.byteLength,
      sha256,
    });
  }
}
await Deno.writeTextFile(
  resolve(consumer, "installed-assets.json"),
  JSON.stringify(assetReceipts, null, 2) + "\n",
);
for (
  const fixture of [
    "smoke.ts",
    "bound-network.ts",
    "account-creation.ts",
    "historical.ts",
    "browser-entry.ts",
    "browser-http.ts",
    "http-smoke.ts",
  ]
) {
  const source = rewriteImports(
    installedFixture(
      await Deno.readTextFile(resolve(artifacts, fixture)),
    ),
    (specifier) =>
      specifier.startsWith("./") && specifier.endsWith(".ts")
        ? specifier.slice(0, -3) + ".js"
        : specifier,
  );
  await Deno.writeTextFile(resolve(consumer, fixture), source);
}
await Deno.writeTextFile(
  resolve(consumer, "run.ts"),
  `import { readFile, writeFile } from 'node:fs/promises';
import { runEnvConsumer } from './smoke.js';
import { runHistoricalConsumer } from './historical.js';
import { runHttpConsumer } from './http-smoke.js';
const started = performance.now();
const bytes = new Uint8Array(await readFile(new URL('../contract.wasm',import.meta.url)));
const current = await runEnvConsumer(bytes);
const historical = await runHistoricalConsumer(bytes);
const http = await runHttpConsumer(bytes);
const receipt = {testedAt:new Date().toISOString(),runtime:process.versions,scope:'Fresh installed scoped npm artifacts, real Env/SDK/Colibri',elapsedMs:performance.now()-started,current,historical,http};
await writeFile(new URL('../node-'+process.argv[2]+'-result.json',import.meta.url),JSON.stringify(receipt,null,2)+'\\n');
console.log(JSON.stringify(receipt,null,2));
`,
);
await Deno.copyFile(
  resolve(artifacts, "contract.wasm"),
  resolve(consumer, "contract.wasm"),
);
for (const compiler of ["typescript", "typescript6"]) {
  await run(nodeExecutable, [`node_modules/${compiler}/bin/tsc`, "--version"]);
  await run(nodeExecutable, [
    `node_modules/${compiler}/bin/tsc`,
    "smoke.ts",
    "historical.ts",
    "run.ts",
    "--outDir",
    "out",
    "--module",
    "nodenext",
    "--target",
    "ES2023",
    "--strict",
    "--types",
    "node",
    "--skipLibCheck",
  ]);
  await run(nodeExecutable, ["out/run.js", compiler]);
}
await run(nodeExecutable, [
  "node_modules/esbuild/bin/esbuild",
  "browser-entry.ts",
  "--bundle",
  "--platform=browser",
  "--format=esm",
  "--outfile=browser.js",
]);
await run(nodeExecutable, [
  npmExecutable,
  "ls",
  "@colibri/core",
  "@colibri/test-tooling",
  "@colibri/test-ledger-engines",
  "@stellar/stellar-sdk",
  "@jsr/fifo__convee",
]);
console.log(`Installed consumer and browser bundle ready at ${consumer}`);
