# Experimental native host-delta fixtures

This repository-only adapter executes actual contract Wasm with the pinned
Protocol 29 Soroban host. It imports exact resident Core entries and
configuration, requires a complete captured read set, and emits standard XDR
entry changes. The accompanying patch adds a private standalone Core import
command. This is used by the separate public fixture producer; it is not a
canonical Stellar transaction.

The host owns execution, authorization enforcement, rollback and TTL effects.
TypeScript transports XDR and checks the captured boundary. Core checks prior
entry bytes, updates its buckets and persists a new checkpoint. Fixture calls
charge no payer and do not increment account sequence, ledger sequence or time.
Ordinary signed transactions after restart still use Core's transaction engine.

## Current supported boundary

The
[public fixture controls](../../../docs/packages/test-tooling/env/native-core.md#native-fixture-producer-and-controls)
include resident host effects, explicit new-account construction, signed auth
and exact one-call mocks, plus selective persistent archive/restoration. The
focused Protocol 29 native happy path passes; broader parity and
crash/concurrency qualification remain open. The host adapter rejects uncaptured
dependencies and archived inputs. All mutations occur in a disposable candidate
and require restart before publication. Changed checkpoints retain ledger/time
and exact ancestry.

## History and archive boundary

Paired database/bucket snapshots can restore the new revision immediately.
Archive catch-up has a separate readiness boundary. A mutation in the middle of
an archive checkpoint window invalidates that window's historical chain; it must
not be repaired by fabricating canonical transaction history. A later complete
window produced by Core can support fresh catch-up with an explicit trusted
checkpoint hash. For the verified mutation at ledger 69, catch-up at 127 failed
verification and fresh catch-up at 191 succeeded with value 77. This is a
qualified example, not a generalized checkpoint readiness algorithm. Immediate
publication now uses the separate synthetic fixture snapshot format. It does not
claim canonical archive catch-up readiness.

## Build and validation

Apply `host-delta.patch` only after the pinned standalone clock/query extensions
in the owning Core build. Its manifest records the exact pre-patch source hash.
Then apply `storage-fixture.patch` for account/code/trustline delta support and
selective live/hot-archive maintenance. Its exact before/after hashes are
recorded separately in the manifest. Recompile `CommandHandler.cpp` and relink
the existing pinned Core objects. Never modify a shared binary or infer
compatibility from the version string alone. The extension retains the normal
transaction application objects unchanged and rejects non-private topology.

`hostDelta(input)` requires exact entries (including explicit absence), their
TTL records, the complete captured network settings, source account ID, current
ledger sequence/time/network and the native XDR host function. It returns host
results and an XDR change vector; callers must check `success` before importing.
Inputs currently describe one direct call and cannot restore archived state.

The separate RPC qualification passes all four resident-entry cases: update,
create, delete and TTL extension. Each preserves the previous revision's
history, rejects injected publication failures, survives paired restart and then
applies an ordinary signed transaction. Direct RPC queries for TTL keys remain
rejected; the associated contract entry supplies `liveUntilLedgerSeq`.

The metadata field `totalByteSizeOfLiveSorobanState` is Core's sampled average
from network configuration, despite its name. Preserve that captured average
when importing data/TTL fixtures; do not add an instantaneous entry-size delta.
The checkpoint changes neither configuration nor its sampling window. The next
real ledger's metadata verifies this boundary in the qualified cases.

No package version bump, browser/runtime exception, publication or production
readiness is implied. Protocol generalization, concurrent/crash publication,
general archive readiness, full fixture parity and complete coverage remain.
