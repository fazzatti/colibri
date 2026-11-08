# Test storage expiry, archival and rent

Use [Env](../env.md) to exercise persistent and temporary storage through the
pinned Soroban host, inspect exact entries and control their lifecycle. The
[transaction guide](transactions.md) adds signed envelopes and payer fee
settlement; direct storage operations here have no implicit payer.

API reference: [`/env`](https://jsr.io/@colibri/test-tooling/doc/env).

## Inspect state without changing it

`env.storage.inspect(keys)` accepts native SDK `xdr.LedgerKey` objects and
returns detached views. Inspection does not restore or remove entries. Every
retained contract record exposes its exact native `ttlEntry`, including the TTL
record's own last-modified ledger and extension. Archived records retain the
prior TTL record; ordinary nonexpiring and missing entries omit it.

| State      | Meaning                                                                                  |
| ---------- | ---------------------------------------------------------------------------------------- |
| `live`     | Present and available at the current ledger; non-TTL entries have no lifetime fields.    |
| `expired`  | Retained in resident storage but past its inclusive `liveUntilLedger`.                   |
| `archived` | Expired persistent data or code moved to the model archive. Includes `archivedAtLedger`. |
| `missing`  | No retained entry; it may have been deleted or permanently discarded.                    |

`storage.entries(keys)` remains a live-only raw query. A contract call can
automatically restore persistent storage that this query hides. Contract code
and contract-instance entries are persistent; temporary data and authorization
nonces are never placed in the persistent archive. See the
[fidelity contract](fidelity.md#ttl-and-restoration).

## Expire, archive, restore and extend contract code

This complete helper accepts your compiled contract Wasm. It needs no particular
contract method or external service: installing code creates the persistent
entry used by the test. Use the
[selected engine's supported contract
target](../../test-ledger-engines.md#choose-a-profile).

<!-- deno-check -->

```ts
import { Env } from "@colibri/test-tooling/env";
import { xdr } from "stellar-sdk";

export async function checkCodeLifecycle(wasm: Uint8Array): Promise<void> {
  const env = await Env.create({ seed: "archive-case" });
  try {
    const current = await env.testing.network.getConfiguration();
    const settings = current.configSettingEntries.map((entry) => {
      if (entry.type !== "configSettingStateArchival") return entry;
      return xdr.ConfigSettingEntry.configSettingStateArchival(
        new xdr.StateArchivalSettings({
          ...entry.value.toXdrObject(),
          minPersistentTtl: 16,
          minTemporaryTtl: 16,
          maxEntryTtl: 256,
        }),
      );
    });
    await env.testing.network.loadConfiguration({
      configSettingEntries: settings,
      provenance: { label: "explicit short-TTL lifecycle fixture" },
    });
    const code = await env.contracts.install(wasm);
    const key = xdr.LedgerKey.contractCode(
      new xdr.LedgerKeyContractCode({ hash: code }),
    );
    const baseline = await env.snapshots.capture();
    const [live] = await env.storage.inspect([key]);
    if (live.state !== "live" || live.liveUntilLedger === undefined) {
      throw new Error("Expected live contract code");
    }

    await env.testing.ledger.set({ sequence: live.liveUntilLedger + 1 });
    const quote = await env.storage.simulateRestore({ keys: [key] });
    console.log(quote.minimumResourceFee, quote.quote, quote.effects);

    const maintenance = await env.testing.storage.sweepExpired({ keys: [key] });
    const [archived] = await env.storage.inspect([key]);
    if (archived.state !== "archived") {
      throw new Error("Expected archived code");
    }
    console.log(maintenance.effects, maintenance.remainingEligible);

    const restored = await env.storage.restore({ keys: [key] });
    if (restored.settlement.kind !== "none") {
      throw new Error("Direct restoration must not settle a transaction fee");
    }
    const extended = await env.storage.extendTtl({
      keys: [key],
      extendTo: 64,
    });
    console.log(restored.rentFee, extended.effects, extended.skipped);
    await env.snapshots.restore(baseline);
  } finally {
    await env.dispose();
  }
}
```

A TTL is inclusive: an entry with `liveUntilLedger: 115` is live at ledger 115
and expired at 116. Advancing
[the clock](controls.md#control-time-and-budgets-explicitly) changes logical
expiry. `testing.storage.sweepExpired` performs explicit physical maintenance:
it archives expired persistent entries and permanently discards expired
temporary entries.

The sweep defaults to at most 100 eligible entries, in deterministic XDR-key
order. Pass `keys` to select entries, or omit it to consider all resident
entries. `remainingEligible` reports eligible entries left by the bound; repeat
the sweep when a test needs to finish maintenance. This is a deterministic test
policy, not Core's bucket eviction cursor or schedule.

Moving the clock back cannot undo a completed temporary discard. A rewind that
would make any archived entry logically live is rejected: the new sequence must
remain greater than every retained archived TTL. Other supported fixture rewinds
remain available. Restore a [snapshot](snapshots.md#reset-and-fork-a-world) to
recover a complete earlier world.

## Choose simulation or application

These methods are direct [fixture controls](fidelity.md#capability-matrix). They
validate storage keys and TTL targets before predicting changes. They are
separate from
[transaction preflight](transactions.md#simulate-sign-validate-and-apply-restoration),
which follows RPC estimation and reconstructs the operation's resource
footprint.

| Method                                | Result and state                                                                         |
| ------------------------------------- | ---------------------------------------------------------------------------------------- |
| `simulateRestore({keys})`             | Pure estimate and predicted effects; missing persistent keys produce a simulation error. |
| `restore({keys})`                     | Atomic restoration; missing or already-live persistent keys are skipped.                 |
| `simulateExtendTtl({keys, extendTo})` | Pure estimate; exposing an expired entry to this helper produces an error.               |
| `extendTtl({keys, extendTo})`         | Atomic extension; missing, expired or already-long-enough keys are skipped.              |

Restore accepts persistent contract-data/code keys and sets their lifetime to
`currentSequence + minPersistentEntryTtl - 1`. It preserves their value and
removes the archive copy. Temporary and non-Soroban restore keys are invalid.

`extendTo` is a relative target, not an absolute ledger number or an increment
from the old TTL. The target is `currentSequence + extendTo`; the limit is
`maxEntryTtl - 1`. Extension never shortens a TTL or restores expired storage.

A direct apply receipt contains `effects`, `skipped`, `rentFee`, `basis` and
`settlement: { kind: "none" }`. Effects include exact native entries, prior and
resulting lifetime numbers, `beforeTtlEntry`/`afterTtlEntry` native records and
physical locations. A missing or nonexpiring side omits its TTL record. These
effects are separate from contract events and canonical Core metadata. These
operations calculate rent with the pinned Rust implementation but do not debit
an account. Use [signed transactions](transactions.md) to test fee reservation
and refund.

Successful
[direct contract invocation](host-execution.md#install-deploy-and-invoke-a-contract)
also commits actual host automatic restoration. Simulation predicts it without
committing. Supported P28/P29 invocation uses automatic restoration; there is no
selectable separate-restore-preamble mode in this API.

## Configure TTL, rent and resource inputs

Fresh [Env worlds](../env.md) install complete versioned resource settings
without an RPC request. The bundled dataset is based on the Mainnet protocol 29
capture at ledger 65,073,731 with an explicitly pinned clean-Core state-size
window; the P28 profile uses compatible regression inputs. These settings do not
copy Mainnet accounts, clock, signature domain or future pricing changes.
`testing.network.getConfiguration()` returns a detached normalized view,
configuration fingerprint, exact setting records and provenance.

Use `testing.network.loadConfiguration` to replace resource settings as a
complete set. The lifecycle example above clones the current set, changes its
archival settings explicitly and keeps the remaining resource and fee inputs. It
omits historical ledger records so Rust creates matching fixture metadata; it
does not relabel old records as an authentic capture.

`testing.network.configure` remains for local fixture context, such as the base
fee or reserve. Legacy resource-price, TTL, CPU and memory fields cannot
silently override installed settings: incompatible partial changes reject
atomically. Use complete configuration loading for resource/price changes and
the separate
[scoped execution-budget controls](controls.md#control-time-and-budgets-explicitly)
for intentional execution limits.

| Input                                | Unit and owner                                                                                                                             |
| ------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------ |
| State-archival configuration         | Persistent/temporary minimum and maximum lifetime, in ledgers, plus rent-rate inputs. Replace through the complete native settings set.    |
| Compute and cost-table configuration | Instruction ceiling, memory allowance and native metering coefficients. Complete settings remain authoritative for transaction validation. |
| Ledger/event/bandwidth configuration | Native entry, byte, event/return and signed-transaction ceilings and fee rates. Omission of a required setting rejects.                    |
| `base_fee`                           | Local model inclusion fee in stroops; default `100n`. It does not grant permission to exceed a resource ceiling.                           |
| `base_reserve`                       | Local native reserve input in stroops. Account admission policy is described in the [fee guide](transactions.md#read-the-fee-basis).       |

For captured network inputs, load the exact required native
`xdr.ConfigSettingEntry` values, including cost tables and the live-state-size
window. Pass `ledgerEntries` when your fixture also contains the complete full
`xdr.LedgerEntry` records. Their setting values must match exactly, with one
ledger record per setting; missing, duplicate or mismatched records reject the
load atomically. This helper accepts fixture inputs and does not retrieve
configuration from a network.

<!-- deno-check -->

```ts
import { Env } from "@colibri/test-tooling/env";
import type { xdr } from "stellar-sdk";

export async function useCapturedConfiguration(
  env: Env,
  configSettingEntries: readonly xdr.ConfigSettingEntry[],
  ledgerEntries?: readonly xdr.LedgerEntry[],
): Promise<void> {
  const config = await env.testing.network.loadConfiguration({
    configSettingEntries,
    ledgerEntries,
    provenance: {
      label: "isolated-core-fixture",
      source: "saved configuration",
    },
  });
  console.log(config.kind, config.fingerprint, config.parameters);
  console.log(config.baseFee, config.reservePolicy);
  console.log(config.ledgerMetadata, config.configSettingLedgerEntries);
}
```

`getConfiguration()` returns both `configSettingEntries` and
`configSettingLedgerEntries`. `ledgerMetadata: "captured"` means full supplied
records were retained. If `ledgerEntries` is omitted, Rust creates records with
the current ledger sequence and extension zero and reports `"fixture"`. These
fixture records are queryable, but their metadata is not a historical capture.
Bundled defaults expose the complete setting and fixture-record arrays and their
pinned provenance. `ledgerMetadata: "fixture"` is not historical Mainnet
metadata. Configuration records are accessible through ordinary SDK and Colibri
[ledger-entry queries](sdk-integration.md).

The provenance label describes supplied data; it does not authenticate it.
Loading configuration does not change the pinned protocol or reproduce future
network upgrades, state-size-window evolution, reserves or surge pricing.
Bundled and explicitly replaced settings both use the Rust algorithms with the
selected inputs. The [fee guide](transactions.md#read-the-fee-basis) explains
why simulation estimates and charged amounts differ. Resource accounting for
[restoration](#choose-simulation-or-application) includes the applicable code,
instance and data entries: automatic restoration requires the correct declared
indices, and read/write allowances apply independently. Logical expiry and an
explicit sweep remain test controls, not network archival scheduling.

## Snapshots and failure assertions

[Snapshots](snapshots.md#reset-and-fork-a-world) preserve resident and archived
entries, their exact TTL records, configuration ledger records/metadata
provenance, fee balances, counters and deterministic state. ABI5 host snapshots
use schema 4 with account-transition history; the native engine packet remains
schema 3. Previous unpublished host schemas are rejected without implicit
migration. Forks own independent memory. Reset restores the initial world and
clears its archive; it does not rebuild contract fixtures.

A failed direct operation leaves the world unchanged. A malformed key,
unsupported operation, simulation failure and capacity rejection are separate
[typed errors](../../../reference/errors/test-tooling-env.md). For atomicity
assertions compare complete exported snapshots, not only the live-entry query.
The [bridge and snapshot bounds](failures.md#failures-and-next-steps) count both
resident and archived data; exceeding capacity must not discard archived state.

For application tests, use the [RPC flow](rpc.md) and retain
[Core/Quickstart differential cases](fidelity.md#differential-validation-with-quickstart)
for the exact ledger rules your application relies on.

For a native world, use the separate
[exact resident-entry reader](native-core.md#inspect-exact-resident-entries-and-ttl-records)
to inspect standalone TTL records. It preserves native bytes at one closed
ledger; it does not implement this portable API's archive or maintenance
controls.
