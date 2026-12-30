# Set network limits and transaction fees

[Stellar Test Ledger](environment.md) ·
[Install Test Tooling](../../getting-started/installation.md#set-up-the-ledger)

Use `preset: "testnet"` or `preset: "mainnet"` to start from the protocol
settings shipped with the Rust Testkit. The default `"quickstart"` uses
standalone settings. The presets provide cost parameters, resource limits and
[archival policy](ledger-storage.md). They do not fetch live network state. The
public networks can change their settings independently of the package.

## Copy configuration between ledgers

This script changes the instruction cost in a local template and copies the
settings through the same base64 [RPC](ledger-rpc.md) result format a remote
node uses. The receiving ledger keeps its signing domain. A
[fork](ledger-forks.md) then exercises a different inclusion floor and write
cost. Both ledgers release their Wasm handles at scope exit.

<!-- deno-check -->

```typescript
import { StellarTestLedger } from "@colibri/test-tooling/env";

using template = await StellarTestLedger.create({ preset: "mainnet" });
using ledger = await StellarTestLedger.create({
  preset: "testnet",
  passphrase: "Local fee experiments",
});
template.setFees({ instructions: 83 });
const request = ledger.settingsRequest();
const data = template.rpc("getLedgerEntries", request);
ledger.loadSettings(data);
if (
  ledger.fees.instructions !== 83 ||
  ledger.config.passphrase !== "Local fee experiments"
) {
  throw new Error(
    "Expected copied cost settings and the original signing domain.",
  );
}
using expensive = ledger.fork();
expensive.setBaseFee(300);
expensive.setFees({ writeKib: ledger.fees.writeKib * 2 });
console.log("Inclusion floor", ledger.fees.base, "fork", expensive.fees.base);
console.log(
  "Write cost per KiB",
  ledger.fees.writeKib,
  "fork",
  expensive.fees.writeKib,
);
```

`settingsRequest()` produces the required ledger keys. Supply the complete raw
`getLedgerEntries` result to `loadSettings`. The SDK's decoded objects have a
different shape. Incomplete settings are rejected and the existing settings
remain in force. `configure(setting)` applies an individual base64
`ConfigSettingEntry` when the fixture needs to replace a particular limit or
rent rule. Replacing settings does not import accounts or historical ledgers.

## Inclusion and surge pricing

`baseFee` and `setBaseFee(stroops)` control the inclusion floor per operation.
`setFees` changes selected rates and preserves other rates. Read `fees` to see
the effective schedule. The `base` field also controls the inclusion floor. The
[queue and snapshot example](environment.md#save-a-queue-and-compare-clearing-prices)
shows a 500-stroop bid winning a contested close, then a deferred payment
clearing at the base fee.

| Option                      | Unit and purpose                                                                                                 |
| --------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| `mode`                      | `"auto"` closes on admission. `"manual"` lets the test collect competing bids.                                   |
| `capacity`                  | Maximum pending envelopes, from 1 through 4,095. Defaults to 100.                                                |
| `surge.classicOperations`   | Classic operations that can enter a close.                                                                       |
| `surge.dexOperations`       | Exchange operations within the classic allowance.                                                                |
| `surge.sorobanTransactions` | Soroban transactions allowed in a close.                                                                         |
| `baseFee`, `baseReserve`    | Stroops. Default inclusion floor 100 and reserve 5,000,000.                                                      |
| `funding`                   | Local [Friendbot](../../core/tools/friendbot.md) balance in stroops. Defaults to 100,000,000,000, or 10,000 XLM. |
| `seed`                      | An array of 32 bytes for deterministic host randomness. Defaults to all zeros.                                   |
| `passphrase`                | Signing domain. Keep the standalone default for local tests and use disposable keys.                             |

For deterministic comparisons also pin the
[start time and sequence](ledger-time.md). Use integer numbers for
configuration, `bigint` for balances, and decimal strings for SDK amounts. Watch
for [invalid inputs](environment.md#troubleshooting) if the value exceeds
JavaScript's safe integer range.

## Check actual host usage

The [fee schedule](https://jsr.io/@colibri/test-tooling/doc/env/~/FeeSchedule)
quotes `instructions` per 10,000 instructions, `readEntry` and `writeEntry` per
entry, and `readKib`, `writeKib`, `historyKib`, `eventsKib` and `bandwidthKib`
per KiB. All rates are in stroops.

Compare the read-only [simulation](ledger-standalone.md#interpret-the-result)
with `hostMetrics(hash)` on a retained confirmed Soroban transaction. A classic
payment can return an empty counter map. An unknown or evicted hash returns
`undefined`. Decode `resultXdr` for the amount actually charged. Resource
estimates and charged fees answer different questions. Reproducing a network
result also requires matching the protocol, contract code, inputs, relevant live
and archived entries, TTLs and ledger context.
