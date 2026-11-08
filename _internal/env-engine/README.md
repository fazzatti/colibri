# Version-pinned Soroban host engine

This private build directory supplies Colibri's portable test engine assets
under `test-tooling/env/engine/artifacts/`. The optional historical package
keeps its artifacts under `test-ledger-engines/engines/`. Portable framing,
decoding and profile loading live together in `test-tooling/env/engine/`.

The engine executes real contract WASM with pinned upstream Soroban host and
simulation crates. The bridge currently reports ABI 9 and world schema 3. It
retains explicit archival state, restore/extension operations, captured network
configuration and fee/sequence settlement for the supported signed envelopes.
Full TTL and configuration LedgerEntry metadata remain independent of contract
data. This is a maintained Rust bridge and port of selected Core rules, not an
embedded Core process, consensus implementation or complete network mempool.

Fee/sequence updates promote only missing native account extension layers and
retain existing liabilities, sponsorship counters, signer sponsorship and other
account/entry fields. The preparation follows pinned Stellar Core
`TransactionUtils.cpp` at `a9d72b0cac3a89ebbcf926af449ac73089e0f8f7`. The
Apache-2.0 attribution and license are distributed in
`test-tooling/env/engine/artifacts/stellar-core-notice.txt` and the historical
catalog's `engines/stellar-core-notice.txt`. This preservation primitive is a
shared foundation for the implemented authorization, reserve and sponsorship
paths. Support is specific to the
[documented envelope and operation boundaries](../../docs/packages/test-tooling/env/transactions.md#supported-envelope-subset);
helper tests alone do not qualify every account or operation combination.

The private [native reserve foundation](accounting.md) ports minimum/available
balances, receiving capacity, liabilities and reserve-unit classification from
the same pinned Core revision. Its read-only `reserve_state` XDR query retains
the original entry and uses the host's current ledger reserve. Admission,
Classic operation transitions and refund settlement consume this shared
authority; their separate phase and rollback tests remain necessary.

The private [Classic creation state component](classic.md) reuses those helpers
and the canonical account initializer for real funding and sponsorship state
changes. Its operation helpers remain private, while the
[supported signed Classic creation path](../../docs/packages/test-tooling/env/accounts.md#create-an-account-with-an-actual-classic-transaction)
enters through transaction authorization, fee/sequence processing, sponsorship
context handling and atomic operation settlement. Earlier component milestones
in `classic.md` are bounded evidence, not a current declaration that all public
Classic support is absent or that every Classic operation is supported.

The current private `native-ledger-batch-v1` candidate adds complete-set planning,
component inclusion fees, canonical application order and post-set refunds.
Its [public RPC boundary and qualification limits](../../docs/packages/test-tooling/env/rpc.md#native-mixed-ledger-close-candidate)
distinguish this candidate from the bundled defaults. Successful native or
private-engine comparisons do not by themselves authorize default adoption or
establish the full task's acceptance.

ABI 5 adds mandatory `operationChanges` XDR blob indices to applied invocation
responses. `operation_metadata.rs` retains intermediate restoration records and
emits create/state/restore/update/remove phases, including independent TTL
records. The older `changes` and `effects` fields still describe final storage
transitions. An operation failure or insufficient refundable allowance clears
all committed-operation fields. TypeScript forwards the operation XDR instead of
deriving invocation metadata from final storage effects. Schema-3 snapshot
structure is unchanged, but the new engine identity rejects ABI-4 snapshots.

The default cost table is an explicit synthetic all-one fixture. Loading a
complete captured `ConfigSettingEntry` set uses the pinned simulation crate's
`NetworkConfig::load_from_snapshot`, including its real cost tables, fee/rent
parameters and state-size inputs. Provenance and a configuration fingerprint
travel with receipts and snapshots. Nonempty freeze/bypass settings are rejected
because the bounded model does not implement their Core behavior.

Configuration loads may additionally provide the complete corresponding
`LedgerEntry` set. These records must match the execution settings byte for
byte; their original timestamps and extensions are preserved for inspection and
RPC. Values-only loads explicitly synthesize fixture records at the current
ledger. The untouched synthetic default profile has no captured configuration
records.

Protocol 29 uses host/simulation 29.0.1, Stellar XDR 28.0.0, and soroban-wasmi
0.31.1-soroban.29.0.0. The optional historical protocol 28 engine uses
host/simulation 28.0.2, Stellar XDR 28.0.0, and soroban-wasmi
0.31.1-soroban.20.0.1. The package release pins these profiles; runtime creation
neither resolves nor downloads a latest version.

Each protocol manifest uses the corresponding
[checksum-pinned host source adaptation](vendor/README.md). The simulation, XDR
and interpreter dependencies remain pinned separately. The local host extension
adds an explicit test authorization mode; the existing enforcing entry point and
footprint remain the normal path.

Enforcing invocation builds a fresh upstream module cache from live contract
code already present in its input footprint. Precompilation uses the configured
cost tables outside the transaction's execution budget, matching the pinned
[recording host's cache-hit assumption](https://github.com/stellar/rs-soroban-env/blob/ff6ae01b3465ac44185d2824876491e62c9a4cc4/soroban-env-host/src/host/frame.rs#L1033-L1088)
and
[enforcing cache fixture](https://github.com/stellar/rs-soroban-env/blob/5061e9c40ce6fc74ade9b9b3b49465b0cf7fdccb/soroban-env-host/src/test/e2e_tests.rs#L432-L455).
Restored code and code uploaded within the current invocation keep their metered
cache-miss path. Optional per-module parse failure leaves that module absent;
the host still validates it if invoked, while an unused malformed footprint
entry does not fail merely during cache preparation. Cache construction failure
remains a bridge error. This does not reproduce Core's cache lifetime or
eviction schedule; see the public
[resource and fee boundary](../../docs/packages/test-tooling/env/fidelity.md#resources-and-fees).

## Build and verification

Use the exact existing compiler and Cargo in
[build-toolchain.json](build-toolchain.json), with the `wasm32-unknown-unknown`
target. Release artifacts, instrumented WASM and native differential binaries
must share that compiler commit: standard-library error formatting can differ
even when host execution and rollback are identical. The build and artifact
emitter reject a mismatched toolchain before writing outputs. `RUSTC` and
`COLIBRI_ENGINE_CARGO` select installed executables explicitly;
`COLIBRI_ENGINE_WASM_SYSROOT` optionally selects an already-installed matching
WASM sysroot. These settings never install or update global tools. For a
task-local sysroot, also set `CARGO_TARGET_WASM32_UNKNOWN_UNKNOWN_LINKER` to the
matching installed `rust-lld`; keep the tested compiler flags and sysroot
identity with the build receipt. Each profile has its own exact Cargo.lock.
Installing a toolchain is a separate setup action. First-time dependency
retrieval is explicit:

```sh
cargo fetch --locked --manifest-path _internal/env-engine/protocol-29/Cargo.toml
cargo fetch --locked --manifest-path _internal/env-engine/protocol-28/Cargo.toml
sh _internal/env-engine/scripts/build.sh 29
sh _internal/env-engine/scripts/build.sh 28
cargo test --offline --locked --manifest-path _internal/env-engine/protocol-29/Cargo.toml --lib
cargo test --offline --locked --manifest-path _internal/env-engine/protocol-28/Cargo.toml --lib
node _internal/env-engine/scripts/differential.mjs 29
node _internal/env-engine/scripts/differential.mjs 28
```

Builds are offline and locked after retrieval. The build script normalizes
source paths and sets SOURCE_DATE_EPOCH=0. `COLIBRI_ENGINE_TARGET_DIR` relocates
compiler outputs; pass its `release/colibri-env-native` path as the differential
script's third argument. An optional fourth argument saves its JSON receipt. The
native binary is a local differential oracle compiled from the same bridge, not
a consumer runtime dependency or a canonical Core oracle.

The generated `.json` records contain raw and deterministic-gzip SHA-256 hashes,
lengths, full compiler commit, profile settings, build-script/source/lock hashes
and upstream crate checksums. Generated `.ts` payloads expose `gzipBase64` for
lazy distribution; invocations still exchange typed binary XDR blobs. The raw
`.wasm` is retained for reproducible native/WASM validation. Package publication
policy can include only the compressed payload and provenance; shipping both
doubles the asset payload.

Reproducibility requires two independent target directories, the same pinned
compiler/sysroot, source and Cargo.lock, and byte equality for both raw WASM and
generated gzip/TypeScript/provenance files. `emit-artifacts.py --destination`
can stage these files for comparison before replacing a bundled artifact. The
optional native provenance marks instrumented comparison executables explicitly.

## Bridge and state invariants

The shared bridge protocol uses a little-endian u32 metadata length, UTF-8 JSON
metadata, and contiguous typed XDR or explicitly tagged UTF-8 blobs with
lengths. It accepts at most 16 MiB per frame, 2 MiB of metadata, and 65,536
blobs. JSON metadata carries indices and small control values; time, balances,
account sequences and the invocation counter preserve their full widths as
decimal strings. Safe legacy numeric counters are accepted, but new snapshots
serialize counters as strings.

`metadata` reports the exact compiled tuple, ABI 9, world schema 3, and the
explicit `single-source-soroban-v1` model. Operations include `init`,
`configure`, `account`, `entries`, `inspect`, `sweep`, `invoke`, `simulate`,
`restore`, `extend_ttl`, their simulation variants, `network_config_get/load`,
and complete transaction-envelope `simulate_transaction`, `validate_transaction`
and `apply_transaction`. `export`, `import`, and dry-run `validate` manage world
snapshots. A profile accepts only its own protocol and rejects older schemas.
All previous unpublished snapshots require recreation; there is no implicit
migration that fabricates their missing ledger metadata. `validate` checks a
proposed snapshot without committing it. Import validates profile/schema/config,
duplicate keys, key-entry identity, contract TTL presence/age, and contract-code
hashes. Every request is staged; validation errors, counter overflow and
unrepresentable responses leave the prior world intact. Before committing, the
bridge also serializes the staged world's snapshot within the same bounds.
Growth that would strand the next export fails with `SNAPSHOT_CAPACITY` and
leaves the prior world usable. Dry-run validation applies this capacity check
too. This is an explicit bridge limit, not a protocol resource or fee failure;
the guard adds a full snapshot serialization to each request. Host failures roll
back their storage and contract events. Simulation does not commit.

Resident and archived maps are disjoint. Inclusive TTL determines logical
liveness; advancing time does not silently run an eviction schedule. Explicit
bounded sweep archives expired persistent entries and discards expired temporary
entries. Restore promotes persistent entries with the pinned minimum lifetime;
extension changes eligible live TTLs. Guest execution can automatically restore
marked persistent footprint entries. Failed operations roll restoration and
storage effects back together. Clock changes/imports reject a retained archived
TTL that would become live again, while permitting rewinds that preserve expiry.
The full TTL record is separate from its contract body: a body write does not
rewrite unchanged TTL metadata, and an extension does not rewrite unchanged
contract-code metadata. Archived state retains the prior TTL record as
provenance; it is not a live TTL entry. Restoration after physical archival
creates a new TTL record; restoration of an expired resident persistent entry
preserves its prior extension. Both stamp the current ledger. Schema 3 checks
TTL key hashes, lifetimes and timestamps and requires these records for both
resident and archived expiring entries.

Direct calls have no implicit payer. The modeled envelope path supports one
unmuxed source and one invoke/restore/extension operation. Rust hashes original
envelope XDR in its network/type domain, verifies real decorated proofs and
performs structural, resource and state preflight at validation/application.
Adapter signature claims are ignored. Rejection changes nothing; included
failure consumes sequence and nonrefundable/inclusion fees while reverting
operation effects and refundable consumption. The fixed model base inclusion fee
defaults to 100 stroops. Admission checks the full submitted bid against
balance; applied debit uses resource allowance plus the capped inclusion charge,
followed by the computed refund. Reserve policy is explicitly zero-fixture.
Multisig, sponsorship, liabilities and unsupported operation shapes require Core
rather than a guessed partial implementation.

Public quotes use the pinned crate's
`SimulationAdjustmentConfig::default_adjustment()`. Raw quote means that
helper's result under the same policy, before the named restore disk-read-entry
correction. That measured correction uses the public Rust fee calculator with
Core's restored-entry resource count. Actual application uses declared
resources, actual envelope/event bytes, `extract_rent_changes`, and the real
resource/rent fee functions. Padding is a quote policy, not a guarantee against
arbitrary later ledger, state or configuration changes. Successful invocation
simulation also replays recording execution into a private clone to report exact
guest TTL effects omitted from the upstream simulation result; that additional
host work is an explicit current performance cost.

The raw WASM ABI tracks live allocation pointer/length pairs and rejects invalid
allocation reads, mismatched frees, double frees, and allocation sizes beyond
the frame bound. The JS caller still owns its instance and may write its linear
memory; this is not a sandbox for mutually untrusted callers sharing one
instance. A separate instance owns a separate world. Source-account
authorization in a direct invocation is trusted context; the transaction facade
must separately verify envelopes. Mock authorization must remain explicit and
scoped by the TypeScript API.

ABI 6 preserves small outer errors as `{ "ok": false, "error": "message" }`.
When that JSON header would exceed 2 MiB, the complete original error becomes
one UTF-8 blob, referenced by
`{ "ok": false, "error": { "encoding": "utf-8", "blob": 0 } }`. Both forms
include ordinary `blobLengths`. The client validates the descriptor, index and
UTF-8 strictly, then throws the same typed error with the complete message. It
performs no truncation, replacement decoding or normalization;
contract-execution diagnostic XDR is unchanged. The pinned validated-input bound
for an outer diagnostic is at most six times the 2 MiB input metadata plus fixed
context, below the 16 MiB frame capacity without JSON escaping. Changing
diagnostic sources, dependency features or compiler formatting requires
reviewing that bound again. Rejected calls leave the complete world unchanged.

The low-level decoder still reads legacy inline errors. Env initialization now
requires ABI 9 with `envelopeAuthorization: rust-signatures-v1` and
`accountInitialization: core-initialization-v1`; it rejects older artifacts
before creating a world. This removes the former trusted adapter
signature-result boundary. The diagnostic transport retains the `test-ledger-v5`
world identity and schema 3. Public snapshots remain pinned to the exact engine
hash and bridge version; restore an older snapshot with its matching Env release
and original profile.

The native matcher implements pinned Core signature primitives; this alone does
not enable every envelope/account shape. Current admission still rejects rich
signer, sponsorship and liability state. The additive `verify_authorization`
operation and `account-prestate-v1` capability verify original proofs against
current ledger accounts or an explicit native prestate without replaying fees or
sequence. RPC persistence uses the pre-reservation state for included
transactions and current state for pending/rejected transactions in the current
bounded model. All proof decisions are Rust-owned. This pure matching operation
does not certify where supplied historical state came from, validate an entire
history chain or grant live ledger authority. Complete state/phase-chain and
richer account qualification remain required; do not infer full history,
multisig or fee-bump parity from this bounded mechanism. Outer snapshots remain
pinned to the exact artifact hash. The account-context operation was additive in
ABI8. ABI9 changes account fixture defaults to Core's creation-ledger
sequence/master/threshold/native extension values and rejects duplicate writes
unless replacement is explicit. Replacement edits balance and explicit sequence
while retaining unrelated native state. The shared Rust initializer is ready for
the separately required Classic CreateAccount operation; a direct fixture does
not execute that operation or its funding/reserve checks. Native world schema3
is unchanged; the breaking fixture-request semantics have their own ABI revision
and capability declaration.

## Fixtures and provenance

`fixtures/contract.wasm` is the retained SDK 28.0.0 contract fixture from the
isolated feasibility prototype, with unchanged methods and source in
`fixtures/guest/`. The only manifest adaptation adds an empty Cargo workspace so
it remains buildable inside this repository. The fixture's SHA-256 is
`76ac2306e8c502f00aec9b14e1c35cdf3430787f7f7db1b03087ea9e0f0bcb36`. Its old
guest protocol deliberately exercises backward-compatible guest execution on
both hosts; it does not qualify new protocol 29 guest-only APIs.

The separate `fixtures/storage-delete/` fixture adds persistent deletion,
write-then-delete failure, and variable-size event methods. Its SDK/toolchain,
source, lockfile and WASM hashes are recorded in its `provenance.json`. Build it
offline with `scripts/build-storage-delete.sh`, which uses the installed Stellar
CLI's supported `wasm32v1-none` build and spec shaking. The original fixture
remains unchanged. The separate `fixtures/lifecycle/` guest exercises persistent
and temporary storage, guest TTL extension, instance/code TTL extension,
authorization, and extension-then-failure rollback. Its adjacent provenance pins
SDK, compiler, source, lock and WASM bytes; `scripts/build-lifecycle.sh`
rebuilds it offline with the existing supported tools.

`fixtures/replay-frames.json` retains the prior 19 host requests and original
responses without editing the frozen prototype. Its old import is a reset to a
preceding export: the differential script verifies that relationship against the
original bytes, then uses the corresponding fresh engine export for the reset.
It does not relabel an old snapshot or invent missing TTL provenance. Complete
native and WASM responses are compared byte for byte. It also rejects older
schemas atomically and adds dry-run snapshot validation, malformed frame cases,
exact metadata/hash checks, and raw allocation ownership tests. It does not
equate different protocol resource costs or claim current Core/Quickstart
differential validation.

Rust unit tests cover real fixture upload/deployment/invocation, write-failure
rollback, simulation isolation, deterministic PRNG replay, resource failure,
integer boundaries, atomic snapshot rejection, TTL/code-hash consistency and
1,024 bounded malformed frames. A 32,769-account fixture verifies that the
public request boundary rejects snapshots beyond its blob cap without changing
the world. Both request and response limits apply before a staged state commit.
Capacity regressions preserve the original failing cases and check account,
configuration, import/validation and invocation-counter growth. The deletion
fixture also verifies committed deletion, rollback, replay and fork isolation.

The preserved **pre-archive ABI 2** native measurements remain historical
qualification, not coverage of these new modules. Stable Rust 1.96.0/LLVM 22.1.2
reported 578/588 mapped bridge lines and 68/73 function groups; stable branch
instrumentation was unavailable. A later approved Rust 1.100.0-nightly/LLVM
23.1.1 measurement reported 580/588 lines, 68/73 functions and official 93/100
branch outcomes. Its 100/100 coordinate-union diagnostic did not replace the
official denominator. Subsequent bounded public-input closure probes, completed
before archive implementation, reached official 100/100 native bridge branch
outcomes, 71/73 function groups, and 583/588 (P28) or 584/588 (P29) mapped
lines. Two invariant-protected decode/budget closures remained unexecuted;
captured configuration changes the budget reachability argument and requires new
coverage.

These LLVM mappings include test-instantiated helpers in `lib.rs`; `tests.rs`
and the native driver are retained separately in unfiltered reports. Unique LCOV
`DA` rows do not reconstruct the official mapped-line denominator. Native
measurements do not instrument the WASM-only allocation ABI, upstream crates or
the guest as part of bridge coverage. No exclusions or threshold changes turn
those limits into a complete all-Rust claim. The earlier tests, raw profiles,
exports and native/WASM corpus remain separate.

The ABI 3 coverage measurements below predate the module-cache integration. They
remain evidence for their recorded sources, not source-matched coverage of the
rebuilt cache-enabled engines. The cache change adds two native regressions per
profile without removing the original 35; cumulative coverage must be measured
again against the adopted source.

The initial **ABI 3** measurement uses 35 native tests per profile and 2,866
captured packet responses from 46 public storage, configuration, RPC and guest
lifecycle test steps across both profiles. Every captured response matches both
the release native binary and the separate nightly instrumented binary. This is
2,866 packet comparisons per native build, not 5,732 distinct cases. An initial
capture adapter retry repeats a 126-frame prefix in the instrumented counters;
the retained reports identify that repetition separately.

A later fixed ordinary-input corpus adds 67 guard cases per profile, including
configuration, snapshot, account-subset and transaction admission rejection. All
rejected requests preserve exact world exports; transaction cases exercise both
validation and application. Its 321 frames per profile match the frozen release
native binary and WASM exactly. The nightly build differs on one standard
library integer-overflow error string per profile; those raw mismatches remain
reported, not normalized or counted as byte-identical.

Both profiles report these official LLVM counts after the combined same-source
raw profiles, retaining all five bridge modules:

| Source                  |    Mapped lines | Function groups | Branch outcomes |
| ----------------------- | --------------: | --------------: | --------------: |
| `lib.rs`                |         695/756 |           75/87 |         123/142 |
| `network.rs`            |         191/202 |           29/32 |           42/48 |
| `lifecycle.rs`          |         372/388 |           27/29 |          99/110 |
| `execution.rs`          |         346/422 |           23/29 |           33/66 |
| `transactions.rs`       |         440/473 |           26/26 |          90/114 |
| **Five bridge modules** | **2,044/2,241** |     **180/203** |     **387/480** |
| Native `main.rs` driver |           23/27 |             2/2 |             3/4 |

These are incomplete readiness measurements. Enforcing resource/entry/event
limits, authorization and deletion, additional account/footprint shapes, and
some host error paths still need meaningful cases. Ten of the 23 unexecuted
function groups have source/state invariant proofs for the pinned
implementation; the other 13 remain missing behavior coverage. All remain in the
denominator. Test files and standard-library mappings remain separately reported
in the unfiltered exports. The 3,508 combined primary frame comparisons and
earlier 126-frame repetition are counted explicitly. No historical exported
summary counters are added to the ABI 3 measurement.

For a fresh offline native unit-test measurement, set
`CARGO_LLVM_COV_TARGET_DIR` to an external output directory and run
`cargo llvm-cov --manifest-path _internal/env-engine/protocol-29/Cargo.toml --offline --locked --all-targets --no-cfg-coverage --lcov --output-path /tmp/colibri-env-unit-coverage.lcov`.
Repeat with protocol 28 and a separate output directory. Reproducing the larger
measured corpus also requires the retained external capture/replay probes and
their per-profile instrumentation environment; the unit-only command does not
reproduce a combined historical or current total. Never combine raw mappings
from different source versions by adding their exported JSON/LCOV summaries.

The engine asset directories retain `third-party-manifest.json` and
`third-party-notices.txt` for the pinned dependency graph, including build-time
crates. License texts missing from eight crate archives are supplemented from
their exact `.cargo_vcs_info.json` commits; source URLs and SHA-256 receipts are
recorded per crate. Preserve these notices with distributed engine assets. A
dependency-lock change requires refreshing this inventory as part of packaging.

### Transaction timeout policy (ABI 7)

World configuration stores `enforce_timeout`, default false, including in
logical snapshots. Finite TimeBounds pass the envelope parser unchanged.
Validation and application receive a canonical unsigned decimal `localTime`
sampled by the JS adapter. With enforcement enabled, Rust checks inclusive
min/max bounds (zero max is unbounded), returning native
`TxTooEarly`/`TxTooLate` before state changes. The local clock is intentionally
different from Core's ledger-close timestamp; this is a test control in our
bridge, not upstream host transaction validation. Simulation remains
execution-only. Authorization expiry and TTL are unchanged. ABI 7 retains ABI
6's diagnostic transport and world schema 3, but older engines cannot provide
this timeout contract and are refused by HostEnv initialization.

Private complete-input candidate: network::capture_complete requires all19
stored P28/P29 setting kinds, fixed profile identity and upstream configuration
normalization. It is separate from legacy ABI9/default paths, and is not the
finished public NetworkSettings API or full Core config-upgrade validator.
scripts/capture-local-settings.ts captures exact native genesis records;
scripts/capture-network-settings.ts captures coherent read-only RPC settings/
header evidence with explicit data-only metadata and actual pricing window.
Neither provides a qualified clean-world Mainnet/Testnet preset. New native
completeness/current-Mainnet tests are pending; actual native/remote/reference/
consumer gates remain explicit.

CAP77 candidate: network/frozen.rs decodes/caches exact frozen LedgerKeys and
canonical contents-hash bypass lists without rewriting input. Shared native
transaction checks, actual fee-bump payer checks and the earlier bounded
signed-Soroban path enforce source/footprint/operation-target predicates at
Core's phases. Canonical bypass does not waive signatures/thresholds/sequence.
The first14 source/unit groups, exact Mainnet29 input and native260/261 suites
passed. A subsequent146-case actual Core governance/admission corpus exposed a
wrapper hash error: Core passes the outer contents hash through the inner freeze
check while still verifying inner signatures over their own contents hash. The
correction now propagates that real outer hash through Classic/Soroban admission
and the owned Classic fee/application phase. Expanded role/proof and fee-phase
regressions are prepared; the unchanged146 witnesses must pass before this
correction qualifies. No witness or strict result assertion is removed. Actual
Core application/simulation, full settings/presets and public consumer
qualification remain required; public ABI9 is unchanged.

The wrapper correction now passes native263/264 and all146 unchanged real Core
admission witnesses (19 PENDING/54 ERROR per protocol); permanent/default
fixture lookup passes. This adds to3260 prior Core cases without proving
application or simulation parity. The next prepared settings candidate adds
production stored value predicates in network/validity.rs, from the exact Core
constants and isValidConfigSettingEntry/isValidCostParams. Three native boundary
groups cover scalar/fee/resource relationships, archival/clusters/timing and
every CPU/memory cost coefficient. These predicates/tests now pass native266/267
with all3406 earlier Core cases. The next prepared matrix executes175 real
governance cases per protocol, checking explicit rejection or actual header
application and exact stored settings against the same Rust predicate and
complete-record loader. This350-case comparison is not yet run; full prepared
settings API/defaults and every public consumer gate remain open. Partial
synthetic fixture loading is distinct from strict complete settings preparation.

Actual350 Core stored-setting governance comparisons now pass with native267/268
and3756 total retained Core cases; default fixture paths are qualified. A new
private pure network_settings_prepare packet operation adds required native
protocol/network/base-fee/reserve context and canonical full-input identity,
exact XDR/settings metadata and shared semantic normalization. Four native
groups are prepared to verify that both success and rejection preserve the
world. This boundary has not yet compiled/run and does not install settings,
qualify clean presets or deliver the public NetworkSettings factory/default
integration. The bundled public WASM remains unchanged; its metadata does not
advertise this new capability. Remaining actual network/runtime/consumer gates
stay open.

## Native pending queue candidate

An unadopted [native pending queue candidate](pending-queue.md) now owns an
explicit Classic generic-lane pool, original pending envelopes, maximum-bid
commitments, replacement, unique-rate eviction, ledger-close aging/bans,
post-close current-state revalidation and versioned logical snapshots. Bounded
Core comparisons cover admission, ledger-bound expiry/source release, exact
pending/ban-depth transitions, unique eviction/floors and the explicit observed
profile's captured production tie context. That context and its future cursor
survive logical snapshots/forks. A separately selected logical-allocation mode
now owns reusable labels for arbitrary future signed inputs and provides
deterministic comparator-valid tie outcomes. It preserves allocator state in
snapshot version3 and does not claim identical Core process heap choices. An
explicit ledger-scaled mode additionally follows Classic capacity changes and
applies typed header upgrades after old-header execution and before pending
revalidation, preserving over-capacity survivors and replay. The complete queue
matrix remains unqualified. It is not integrated with ordinary RPC or bundled
engines. An explicit Soroban admission-only pool now owns seven-dimensional
limits, replacement/eviction, full fee commitments and configuration-bound
snapshot/fork state. Six Core sequences compare58admissions; application,
coordinated close/rebuild, DEX/filter/cross-pool behavior and client migration
remain unfinished and guarded. Protocol upgrade rebuilding and remaining
lifecycle/consumer qualification stay open.
