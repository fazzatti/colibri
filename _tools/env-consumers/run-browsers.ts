/** Run a prepared Env consumer bundle in cached browsers and module Workers. */
import { chromium, firefox, webkit } from "npm:playwright@1.61.0";
import { createServer } from "node:http";
import { readFile, writeFile } from "node:fs/promises";
import process from "node:process";
import { Env } from "@colibri/test-tooling/env";
import { RpcModel } from "@colibri/test-tooling/env/rpc";
import { serveRpc } from "@colibri/test-tooling/env/rpc/node";

const [bundle, fixture, output] = typeof Deno !== "undefined"
  ? Deno.args
  : process.argv.slice(2);
if (!bundle || !fixture || !output) {
  throw new Error(
    "Usage: run-browsers.ts bundle.js contract.wasm results.json",
  );
}
const source = new Uint8Array(await readFile(bundle));
const guest = new Uint8Array(await readFile(fixture));
const workerSource =
  `import {runEnvConsumer,runHistoricalConsumer} from './consumer.js';
  try { const bytes = new Uint8Array(await (await fetch('./contract.wasm')).arrayBuffer()); postMessage({status:'passed',current:await runEnvConsumer(bytes),historical:await runHistoricalConsumer(bytes)}); }
  catch(error) { postMessage({status:'failed',error:String(error),stack:error?.stack}); }`;
const httpWorkerSource = `import {runBrowserHttpConsumer} from './consumer.js';
  self.onmessage = async (event) => {
    try { const bytes = new Uint8Array(await (await fetch('./contract.wasm')).arrayBuffer()); postMessage({status:'passed',result:await runBrowserHttpConsumer(bytes,event.data)}); }
    catch(error) { postMessage({status:'failed',error:String(error),stack:error?.stack}); }
  };`;
const server = createServer((request, response) => {
  const path = new URL(request.url ?? "/", "http://127.0.0.1").pathname;
  if (path === "/consumer.js") {
    response.writeHead(200, { "content-type": "text/javascript" });
    response.end(source);
    return;
  }
  if (path === "/worker.js") {
    response.writeHead(200, { "content-type": "text/javascript" });
    response.end(workerSource);
    return;
  }
  if (path === "/http-worker.js") {
    response.writeHead(200, { "content-type": "text/javascript" });
    response.end(httpWorkerSource);
    return;
  }
  if (path === "/contract.wasm") {
    response.writeHead(200, { "content-type": "application/wasm" });
    response.end(guest);
    return;
  }
  if (path === "/") {
    response.writeHead(200, { "content-type": "text/html" });
    response.end("<!doctype html><title>Colibri Env consumer</title>");
    return;
  }
  response.writeHead(404);
  response.end("Not found");
});
await new Promise<void>((resolve, reject) => {
  server.once("error", reject);
  server.listen(0, "127.0.0.1", resolve);
});
const address = server.address();
if (!address || typeof address === "string") {
  throw new Error("Missing loopback listener");
}
const results: unknown[] = [];
let failed = false;
try {
  for (const [name, engine] of Object.entries({ chromium, firefox, webkit })) {
    let browser;
    let model: RpcModel | undefined;
    let listener: Awaited<ReturnType<typeof serveRpc>> | undefined;
    const start = performance.now();
    try {
      browser = await engine.launch({
        headless: true,
        executablePath: engine.executablePath(),
        timeout: 20_000,
      });
      const page = await browser.newPage();
      const errors: string[] = [];
      page.on("pageerror", (error) => errors.push(String(error)));
      await page.goto(`http://127.0.0.1:${address.port}`, {
        timeout: 15_000,
      });
      const mainRun = page.evaluate(async () => {
        // The URL identifies the bundle prepared by the caller, never a registry import.
        const { runEnvConsumer, runHistoricalConsumer } = await import(
          `${location.origin}/consumer.js`
        );
        const bytes = new Uint8Array(
          await (await fetch("/contract.wasm")).arrayBuffer(),
        );
        return {
          current: await runEnvConsumer(bytes),
          historical: await runHistoricalConsumer(bytes),
        };
      });
      let mainTimer: ReturnType<typeof setTimeout> | undefined;
      const main = await Promise.race([
        mainRun,
        new Promise<never>((_resolve, reject) => {
          mainTimer = setTimeout(
            () => reject(new Error("Env main-thread consumer timeout")),
            30_000,
          );
        }),
      ]).finally(() => clearTimeout(mainTimer));
      const worker = await page.evaluate(() =>
        new Promise((resolve, reject) => {
          const instance = new Worker("/worker.js", { type: "module" });
          const stop = () => {
            clearTimeout(timer);
            instance.terminate();
          };
          const timer = setTimeout(() => {
            stop();
            reject(new Error("Env module Worker timeout"));
          }, 30_000);
          instance.onmessage = (event) => {
            stop();
            resolve(event.data);
          };
          instance.onerror = (event) => {
            stop();
            reject(new Error(event.message));
          };
        })
      );
      const env = await Env.create({ seed: `browser-http-${name}` });
      model = new RpcModel(env, { autoClose: true });
      listener = await serveRpc(model);
      const fixtures = await Promise.all(
        ["main", "worker"].map(async (name) => {
          const account = await env.accounts.create({
            name,
            balanceStroops: 100_0000000n,
          });
          return {
            rpcUrl: listener!.url,
            networkPassphrase: env.networkPassphrase,
            sourceSeed: Array.from(account.keypair.rawSecretKey()),
          };
        }),
      );
      if (new URL(listener.url).port === String(address.port)) {
        throw new Error("Browser HTTP regression requires a distinct origin");
      }
      const httpMainRun = page.evaluate(async (fixture) => {
        const { runBrowserHttpConsumer } = await import(
          `${location.origin}/consumer.js`
        );
        const bytes = new Uint8Array(
          await (await fetch("/contract.wasm")).arrayBuffer(),
        );
        return await runBrowserHttpConsumer(bytes, fixture);
      }, fixtures[0]);
      let httpTimer: ReturnType<typeof setTimeout> | undefined;
      const httpMain = await Promise.race([
        httpMainRun,
        new Promise<never>((_resolve, reject) => {
          httpTimer = setTimeout(
            () => reject(new Error("Env HTTP main-thread consumer timeout")),
            30_000,
          );
        }),
      ]).finally(() => clearTimeout(httpTimer));
      const httpWorker = await page.evaluate(
        (fixture) =>
          new Promise((resolve, reject) => {
            const instance = new Worker("/http-worker.js", { type: "module" });
            const stop = () => {
              clearTimeout(timer);
              instance.terminate();
            };
            const timer = setTimeout(() => {
              stop();
              reject(new Error("Env HTTP module Worker timeout"));
            }, 30_000);
            instance.onmessage = (event) => {
              stop();
              resolve(event.data);
            };
            instance.onerror = (event) => {
              stop();
              reject(new Error(event.message));
            };
            instance.postMessage(fixture);
          }),
        fixtures[1],
      );
      const passed = (worker as { status: string }).status === "passed" &&
        (httpWorker as { status: string }).status === "passed" &&
        errors.length === 0;
      failed ||= !passed;
      results.push({
        name,
        version: browser.version(),
        status: passed ? "passed" : "failed",
        elapsedMs: performance.now() - start,
        main,
        worker,
        http: { distinctOrigin: true, main: httpMain, worker: httpWorker },
        pageErrors: errors,
      });
    } catch (error) {
      failed = true;
      results.push({
        name,
        status: "failed",
        elapsedMs: performance.now() - start,
        error: String(error),
        stack: error instanceof Error ? error.stack : undefined,
      });
    } finally {
      await browser?.close();
      await listener?.close();
      await model?.dispose();
    }
  }
} finally {
  await new Promise<void>((resolve, reject) => {
    server.close((error) => error ? reject(error) : resolve());
    server.closeAllConnections();
  });
}
const inputs = await Promise.all(
  [["bundle", source], ["guestWasm", guest]].map(async ([name, bytes]) => ({
    name,
    bytes: (bytes as Uint8Array).byteLength,
    sha256: Array.from(
      new Uint8Array(
        await crypto.subtle.digest(
          "SHA-256",
          new Uint8Array(bytes as Uint8Array),
        ),
      ),
      (byte) => byte.toString(16).padStart(2, "0"),
    ).join(""),
  })),
);
const receipt = {
  testedAt: new Date().toISOString(),
  runtime: typeof Deno !== "undefined" ? Deno.version : process.versions,
  playwright: "1.61.0",
  scope:
    "Real complete Env + SDK adapter and cross-origin HTTP + Colibri consumers in browser main threads and module Workers",
  inputs,
  results,
};
await writeFile(output, JSON.stringify(receipt, null, 2) + "\n");
console.log(JSON.stringify(receipt, null, 2));
if (failed) {
  if (typeof Deno !== "undefined") Deno.exitCode = 1;
  else process.exitCode = 1;
}
