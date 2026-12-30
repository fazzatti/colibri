// Execute the real bundle, cryptography, and extension fixture in three engines.
import { chromium, firefox, webkit } from "playwright";
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { runBrowserFixture } from "./browser-fixture.mjs";
import { checkReactBrowser, createReactRpcFixture } from "./react-browser.mjs";

const source = await readFile(new URL("./browser.js", import.meta.url));
const wasm = await readFile(
  new URL(
    "./generated/stellar-test-ledger.wasm",
    import.meta.resolve("@colibri/test-tooling/env"),
  ),
);
let bundledLoads = 0;
let customLoads = 0;
const rpc = createReactRpcFixture();
const server = createServer((request, response) => {
  if (
    request.url === "/generated/stellar-test-ledger.wasm" ||
    request.url === "/custom.wasm"
  ) {
    if (request.url === "/custom.wasm") customLoads++;
    else bundledLoads++;
    response.writeHead(200, { "content-type": "application/wasm" });
    response.end(wasm);
    return;
  }
  if (request.url === "/react-rpc") {
    void rpc.respond(request, response).catch((error) => {
      console.error(error);
      response.writeHead(500);
      response.end(String(error));
    });
    return;
  }
  if (request.url === "/browser.js") {
    response.writeHead(200, { "content-type": "text/javascript" });
    response.end(source);
  } else {
    response.writeHead(200, { "content-type": "text/html" });
    response.end(
      '<!doctype html><script type="module" src="/browser.js"></script>',
    );
  }
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
try {
  for (const engine of [chromium, firefox, webkit]) {
    rpc.reset();
    bundledLoads = 0;
    customLoads = 0;
    const browser = await engine.launch();
    try {
      console.log(`${engine.name()}: ${browser.version()}`);
      await runBrowserFixture(
        browser,
        `http://127.0.0.1:${server.address().port}`,
        30_000,
        (page) => checkReactBrowser(page, rpc),
      );
      if (bundledLoads !== 1 || customLoads !== 1) {
        throw new Error(
          `Unexpected Wasm requests. Bundled ${bundledLoads}, custom ${customLoads}`,
        );
      }
    } finally {
      await browser.close();
    }
  }
} finally {
  await new Promise((resolve) => server.close(resolve));
}
