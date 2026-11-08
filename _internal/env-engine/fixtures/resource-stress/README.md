# Resource stress fixture

Last updated: 2026-11-02

Internal SDK28 guest for task1114 CPU, linear-memory, output, storage and nested
value probes. It writes a persistent marker before the tested operation so
failure tests can detect partial state commits. All inputs are synthetic.

`burn` retains its arithmetic loop through `black_box`; `grow` uses actual
65536-byte WebAssembly page growth. `output` and `store` construct actual byte
values with a bounded131072-byte guest buffer. `deep` constructs nested host
vectors. These fixture mechanisms do not define protocol resource ceilings.

Build with the installed Stellar CLI, cached locked SDK28 dependencies and an
explicit build target/config directory:

```sh
stellar contract build --manifest-path _internal/env-engine/fixtures/resource-stress/Cargo.toml \
  --locked --optimize --config-dir "$fixture_config" --no-cache --out-dir "$fixture_artifacts"
```

The optimized guest is1934bytes; adjacent provenance records its hash, locked
sources and actual build command. Both pinned host profiles pass58bounded direct
observations, including budget failures with full snapshot rollback. These are
direct helpers, separate from submitted transaction/Core application evidence.
The [_tools Core comparator](../../../../_tools/env-core/mainnet-resource-execution-reference.test.ts)
has also verified104original signed resource applications across P28/P29, with exact
results, post-refund payer accounts, contract storage and TTL entries.

The [immutable Core corpus](../mainnet-resource-execution-core-reference.json)
retains six separate reference contexts. Its [permanent portable regression](../../../../test-tooling/env/transactions/mainnet-resource-execution-core-reference.integration.test.ts)
replays original signed upload, creation and state preparation before104resource
targets. The companion entry-update and raw-VM corpora extend the normal suite
to160target cases. It
never imports successful code/instance poststate. It also compares Core contract
events and return values and checks that failed operations retain no effects.
Applications explicitly load the exact captured Core configuration, including
the dynamic state-size pricing window. These results do not claim pristine
default application parity, exhaustive resource coverage or whole-task
acceptance. The qualified private engines remain separate from library defaults.
This fixture does not replace existing lifecycle/auth guests or any library
engine.
