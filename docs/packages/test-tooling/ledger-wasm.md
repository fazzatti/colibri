# Build and load a custom ledger Wasm

[Stellar Test Ledger](environment.md) ·
[Install Test Tooling](../../getting-started/installation.md#set-up-the-ledger)

`@colibri/test-tooling` ships
[stellar-test-ledger.wasm](https://github.com/fazzatti/colibri/blob/main/test-tooling/env/generated/stellar-test-ledger.wasm).
Colibri generates it from
[Colibri Rust](https://github.com/fazzatti/colibri-rust/tree/v1.1.0/stellar-colibri-testkit)
using the published
[stellar-colibri-testkit 1.1.0 crate](https://crates.io/crates/stellar-colibri-testkit/1.1.0)
with its `env` feature. This module runs the ledger and its Soroban host. A
contract Wasm belongs in a transaction and cannot supply the ledger bindings.

With Test Tooling 3.1 or later you can test changes to the Rust engine without
rebuilding the TypeScript SDK. Pass `wasm` when creating a ledger. Omit it to
use the packaged engine. Both builds can run in the same process.

## Load a build from disk

In Node or Deno, read the Wasm as bytes. A Node `Buffer`, `Uint8Array` view or
`ArrayBuffer` works directly. Grant Deno read access to the file.

<!-- deno-check -->

```typescript
import { readFile } from "node:fs/promises";
import { StellarTestLedger } from "@colibri/test-tooling/env";

const wasm = await readFile("./dist/stellar_colibri_env_bg.wasm");
using candidate = await StellarTestLedger.create({ wasm, preset: "testnet" });
using reference = await StellarTestLedger.create({ preset: "testnet" });
console.log(candidate.rpc("getVersionInfo"));
console.log(reference.rpc("getVersionInfo"));
```

The file must come from a trusted build. Loading Wasm executes code with access
to the data you pass to the ledger. Keep production keys and sensitive fixtures
out of the test process. Check the [Testkit dependency advisory](environment.md)
before using the packaged build.

## Reuse a module with snapshots and RPC

Compile once if many tests use the same engine. Each call to `create` or
`restore` gives you independent ledger state. A [fork](ledger-forks.md) keeps
the engine of its parent. A [snapshot](environment.md#save-and-restore-state)
saves state only. Pass the module again to restore with the same build.

<!-- deno-check -->

```typescript
import { readFile } from "node:fs/promises";
import { StellarTestLedger } from "@colibri/test-tooling/env";
import { startStellarTestLedger } from "@colibri/test-tooling/env/server";

const bytes = await readFile("./dist/stellar_colibri_env_bg.wasm");
const wasm = await WebAssembly.compile(new Uint8Array(bytes));
using ledger = await StellarTestLedger.create({ wasm, sequence: 20 });
ledger.advanceLedgers(3);
const snapshot = ledger.snapshot();

using copy = await StellarTestLedger.restore(snapshot, { wasm });
copy.advanceLedgers(1);
await using local = await startStellarTestLedger({ snapshot, wasm });
console.log(local.networkConfig.rpcUrl);
console.log(local.ledger.rpc("getLatestLedger").sequence); // 23
console.log(copy.rpc("getLatestLedger").sequence); // 24
```

For a fresh [RPC server](ledger-rpc.md), use
`startStellarTestLedger({ wasm, preset: "mainnet" })`. If you already have a
ledger, use `startStellarTestLedger({ ledger })`. The listener serves that
ledger's engine and rejects a second `wasm` option. The
[executable example](https://github.com/fazzatti/colibri/blob/main/_tools/testkit/examples/custom.ts)
reads its first argument as a file path and checks the result over HTTP.

## Load a build in a browser

Serve your binary as `application/wasm` over HTTPS or on localhost. Pass the
compiled module to the portable entry point. A custom build skips loading the
packaged file.

<!-- deno-check -->

```typescript
import { StellarTestLedger } from "@colibri/test-tooling/env";

const response = await fetch("/fixtures/my-ledger.wasm");
if (!response.ok) throw new Error("Ledger download failed");
const wasm = await WebAssembly.compileStreaming(response);
using ledger = await StellarTestLedger.create({ wasm });
console.log(ledger.rpc("getLatestLedger").sequence); // 1
```

If your server cannot set the Wasm MIME type, pass
`{ wasm: await response.arrayBuffer() }` to `create` instead of using
`compileStreaming`. Check the response status before reading it.

## Compile a compatible engine

Start from the
[Rust WebEnv bindings](https://github.com/fazzatti/colibri-rust/blob/v1.1.0/stellar-colibri-testkit/src/env/web.rs).
Make your changes in your own checkout. These commands use the toolchain of the
packaged release.

```sh
git clone --branch v1.1.0 --depth 1 https://github.com/fazzatti/colibri-rust.git
cd colibri-rust
rustup toolchain install 1.96.0 --profile minimal
rustup target add --toolchain 1.96.0 wasm32-unknown-unknown
cargo +1.96.0 install wasm-bindgen-cli --version 0.2.131 --locked

cargo +1.96.0 rustc --locked -p stellar-colibri-testkit --lib \
  --crate-type cdylib --release --target wasm32-unknown-unknown --features env

wasm-bindgen --target web --out-name stellar_colibri_env --out-dir dist \
  target/wasm32-unknown-unknown/release/stellar_colibri_testkit.wasm
```

Load `dist/stellar_colibri_env_bg.wasm`. The raw Cargo output still needs
wasm-bindgen. Keep `--out-name stellar_colibri_env` because it determines the
import module name. Colibri provides the callbacks for that module. You only
need the resulting Wasm in your test.

Preserve the
[WebEnv interface](https://github.com/fazzatti/colibri/blob/main/test-tooling/env/generated/abi.ts),
including its argument and result types, memory management and JSON formats. The
loader checks the imported callbacks, exported memory, reference table, function
names and argument counts. These checks cannot establish return types, ledger
behavior or snapshot compatibility. Run your client tests against both builds
before relying on a modified host.

## Locate and verify the packaged file

- **Node** reads the binary installed beside the SDK. No Rust toolchain is
  needed.
- **Deno** imports the binary through its module cache when using JSR. Run the
  test once online to cache the engine before using `--cached-only`. A local
  checkout or vendored package needs read access to its Wasm file.
- **Browsers** resolve the asset relative to the JavaScript module. In a Vite
  application build, Vite handles `new URL(..., import.meta.url)` and emits a
  separate Wasm asset. With esbuild, serve `generated/stellar-test-ledger.wasm`
  beside the browser bundle. When every ledger receives a custom build, the SDK
  never requests the default asset.

For example, if esbuild writes `dist/browser.js`, run this after bundling from
the npm project root.

```sh
node --input-type=module <<'JS'
import { copyFile, mkdir } from "node:fs/promises";
const entry = import.meta.resolve("@colibri/test-tooling/env");
const asset = new URL("./generated/stellar-test-ledger.wasm", entry);
await mkdir("dist/generated", { recursive: true });
await copyFile(asset, "dist/generated/stellar-test-ledger.wasm");
JS
```

The
[source record](https://github.com/fazzatti/colibri/blob/main/test-tooling/env/generated/README.md)
lists the Rust revision, crate checksum and Wasm SHA-256. Local files and
browser responses are checked against the packaged digest. Use `wasm` to supply
a different build without changing the package or its checksums. Maintainers can
[reproduce the release build](https://github.com/fazzatti/colibri/tree/main/_tools/testkit#verify-the-wasm)
from the published crate.

## Diagnose a loading failure

- `TTO_ENV_001` on a custom module means compilation or a binding check failed.
  Check the wasm-bindgen version, output name and exported function in the
  error.
- `TTO_ENV_002` while loading the packaged file usually indicates a missing
  asset, a permission problem or a stale cached response. In a browser, check
  the Wasm request. Some development servers return HTML with status 200 for a
  missing file.
