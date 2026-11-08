# Pinned historical test engines

`@colibri/test-ledger-engines` contains optional, explicitly supported
historical profiles for [Env](test-tooling/env.md). The main
[`@colibri/test-tooling`](test-tooling.md) package already includes its
release-pinned current profile. You do not need the catalog to start a normal
in-process test.

API reference:
[`@colibri/test-ledger-engines`](https://jsr.io/@colibri/test-ledger-engines/doc).

## Install only when an older profile is needed

```sh
deno add jsr:@colibri/test-tooling
deno add jsr:@colibri/test-ledger-engines
```

For npm, use `npx jsr add @colibri/test-tooling @colibri/test-ledger-engines`.
The catalog is a separate preview package with its own release lifecycle. Adding
it changes the installation footprint even though individual engines load
lazily. It does not download engines at runtime or resolve a moving `latest`
alias.

## Choose a profile

The main package exports `currentEngine`; the historical catalog exports
`host28Engine` and `supportedEngines`. A profile includes its exact host,
simulation, XDR and interpreter versions, protocol number, bridge version,
cost-model implementation identifier, Wasm size and SHA-256 digest. The
environment loads the selected bytes and checks the declared identity.

<!-- deno-check -->

```ts
import { currentEngine, Env } from "@colibri/test-tooling/env";
import { host28Engine, supportedEngines } from "@colibri/test-ledger-engines";

console.log(
  currentEngine.id,
  Object.values(supportedEngines).map((profile) => profile.id),
);
const env = await Env.create({
  profile: host28Engine,
  seed: "compatibility-case",
});
try {
  console.log(env.profile, env.ledger.info());
} finally {
  await env.dispose();
}
```

| Export                          | Host and simulation | Protocol | Intended role                              |
| ------------------------------- | ------------------- | -------- | ------------------------------------------ |
| `currentEngine` from `/env`     | 29.0.1              | 29       | Default pinned profile in the main package |
| `host28Engine` from the catalog | 28.0.2              | 28       | Explicit historical compatibility tests    |

The profile object is the source of truth for the remaining tuple fields and
artifact hash. “Current” means current for the installed package release, not a
claim to follow whichever version a live network uses today. Pin dependency
versions when reproducing a test result.

The ABI4 profiles identify the configurable implementation as
`costModel: "configurable-v1"`. The world starts with synthetic inputs;
[configuration inspection](test-tooling/env/storage.md#configure-ttl-rent-and-resource-inputs)
reports the inputs and fingerprint actually used. The profile identifier alone
does not describe loaded network prices or cost tables.

## Profile compatibility is exact

Compile the guest contract for the selected protocol and retain its Wasm digest
with the test results. A contract targeting newer host functions may fail on an
older engine. Changing a profile's protocol label cannot add those functions.

The shared [Env API](test-tooling/env.md) and
[RPC model](test-tooling/env/rpc.md) let a test run against either selected
profile. They do not make snapshots portable between profiles. A
[snapshot](test-tooling/env/snapshots.md#reset-and-fork-a-world) identifies its
engine, bridge, schema and network; incompatible restores are rejected. ABI4
uses schema-3 host, outer Env and RPC snapshots with exact TTL/configuration
ledger records. All prior unpublished schemas are rejected without implicit
migration. Rebuild a fixture through the selected profile's public setup calls
when comparing versions.

The catalog is a supported set, not an archive of every historic protocol or
host release. It does not silently substitute another profile if the requested
one is absent. Native
[Core executable manifests](test-tooling/env/native-core.md#supply-a-qualified-executable)
are separate: a host profile does not qualify a Core binary.

## Explicit custom engine builds

Integration authors can use
[`createEngineProfile`](https://jsr.io/@colibri/test-tooling/doc/env/~/createEngineProfile)
with a complete `EngineManifest` and a loader for a bundled gzip payload. An
`EngineProfile` can also supply an explicit byte loader. `Env.create` verifies
the byte length, digest and running bridge metadata against that profile before
initializing state. Passing explicit `wasm` bytes does not disable those checks.

This extension point is not automatic qualification of a custom build. The owner
must pin source and dependencies, implement the supported bridge and snapshot
schema, validate the actual runtime targets, and record which
[fidelity claims](test-tooling/env/fidelity.md) have been tested. Use trusted
build artifacts; a matching caller-supplied hash only establishes consistency
with that supplied identity.

## Compare behavior without hiding differences

Use equivalent fresh fixtures for each profile and compare contract results,
events, authorization outcomes and storage changes. Save profile identity with
the result so a change can be attributed to the selected engine. Resource
measurements use the configured cost inputs: synthetic by default, or explicit
[captured configuration](test-tooling/env/storage.md#configure-ttl-rent-and-resource-inputs).
Both supported profiles expose the same
[storage lifecycle](test-tooling/env/storage.md) and
[transaction model](test-tooling/env/transactions.md); follow the
[fidelity guide](test-tooling/env/fidelity.md#resources-and-fees) before making
cross-version fee or performance claims.

Keep a
[Quickstart differential suite](test-tooling/env/fidelity.md#differential-validation-with-quickstart)
for the canonical transaction and service behaviors the portable environment
does not provide.
