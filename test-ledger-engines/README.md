# @colibri/test-ledger-engines

Optional pinned historical engines for
[`@colibri/test-tooling/env`](https://jsr.io/@colibri/test-tooling/doc/env). The
main Test Tooling package includes its release-pinned current engine. Add this
preview package only when a test needs one of the catalog's explicitly supported
older profiles.

```sh
deno add jsr:@colibri/test-tooling
deno add jsr:@colibri/test-ledger-engines
```

For npm: `npx jsr add @colibri/test-tooling @colibri/test-ledger-engines`. Use
the same compatible Stellar SDK version as Test Tooling.

## Choose an engine

<!-- deno-check -->

```ts
import { Env } from "@colibri/test-tooling/env";
import { host28Engine, supportedEngines } from "@colibri/test-ledger-engines";

console.log(Object.values(supportedEngines).map((profile) => profile.id));
const env = await Env.create({
  profile: host28Engine,
  seed: "protocol-28-case",
});
try {
  console.log(env.profile, env.ledger.info());
} finally {
  await env.dispose();
}
```

`host28Engine` pins host/simulation 28.0.2 and protocol 28. Each `EngineProfile`
describes the exact XDR schema, interpreter, bridge, cost-model implementation,
Wasm size and digest. The selected bytes are verified before instantiation. The
catalog imports the main package's public profile type; the main package does
not depend on the catalog.

Engine loading is lazy, but adding a package still increases its installed size.
There is no floating `latest` download, silent substitute, or promise to cover
all historical Stellar releases. Profile versions and package versions have
different meanings. Pin the package and record the selected profile when
reproducing results.

Snapshots require compatible engine and network identity. Create a fresh fixture
for each profile; do not edit a snapshot's version fields to move it between
protocols or incompatible schemas. Current ABI5 worlds use schema-3 snapshots
including exact TTL/configuration ledger records, archive and payer state. All
previous unpublished schemas are rejected without implicit migration. Compile
the guest contract for the chosen target.

These engines execute actual contract Wasm through the Rust Soroban host. They
support the shared
[storage lifecycle](https://fifo-docs.gitbook.io/colibri/packages/test-tooling/env/storage)
and
[modeled Soroban transactions](https://fifo-docs.gitbook.io/colibri/packages/test-tooling/env/transactions),
including rent and payer settlement. They do not add general Classic operations,
a full RPC service, canonical Core bucket scheduling or consensus. Default cost
inputs remain synthetic unless explicit captured configuration is loaded.

From a Colibri checkout, `deno task test:env` runs the supported bundled-engine
and catalog regressions alongside Test Tooling's local Env/RPC tests. It does
not require Docker or a native Core executable.

See the
[historical-engine guide](https://fifo-docs.gitbook.io/colibri/packages/test-ledger-engines),
[fidelity matrix](https://fifo-docs.gitbook.io/colibri/packages/test-tooling/env/fidelity)
and [API reference](https://jsr.io/@colibri/test-ledger-engines/doc).
