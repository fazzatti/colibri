# Accounts and explicit signers

[Env overview](../env.md) ·
[Env API](https://jsr.io/@colibri/test-tooling/doc/env).

## Create a funded test account

Start with the [ordinary Colibri test](../env.md#use-ordinary-colibri-clients):
its generated fixture includes a [NativeAccount](../../../core/account.md) with
a [LocalSigner](../../../core/signer/local-signer.md). The client receives the
account address and signer explicitly. Both generated and registered fixtures
expose `address` as Colibri's [`Ed25519PublicKey`](../../../core/account.md), so
it can be passed directly to
[asset clients](../../../core/asset/stellar-asset-contract.md) and transaction
source fields without a cast.

`accounts.create` inserts a deterministic test fixture directly. Its balance is
in stroops. Rust initializes its sequence from the current fixture ledger as
`ledgerSequence << 32`. Core permits creation ledger sequences through
`2_147_483_647`; the resulting account sequence is a signed 64-bit integer. It
initializes master weight 1, thresholds 0/0/0, empty signers, zero
flags/subentries and native V0 extensions. At ledger 100 the initial sequence is
`429496729600`. An explicit `sequence` remains a nonnegative `bigint` fixture
control. This is not a submitted Classic create-account transaction. It charges
no inclusion fee, does not debit a funding account, submit a transaction or
close a ledger. The returned signer derives from the test seed; use it only in
this isolated world. Use the Classic submission path below for actual account
funding and creation reserve checks. Use [native Core](native-core.md) or
[Quickstart](../quick-start.md) for complete transaction-set and network
behavior beyond this supported subset.

## Create an account with an actual Classic transaction

An engine with `account-creation-v1` accepts `CreateAccount`,
`BeginSponsoringFutureReserves` and `EndSponsoringFutureReserves` through
ordinary SDK/Colibri RPC submission. The original envelope and funding source
are preserved. Rust applies Classic validity, available-balance, reserve,
sponsorship and rollback rules; this path does not execute the Soroban host or
charge Soroban resources. Other Classic operations remain explicitly unsupported
by this public ingress, apart from the separately advertised
[SetOptions capability](#change-signers-and-thresholds-with-setoptions).

<!-- deno-check -->

```ts
import { createClassicTransactionPipeline } from "@colibri/core/classic-transaction";
import type { Ed25519PublicKey } from "@colibri/core";
import type { Env } from "@colibri/test-tooling/env";
import { Operation } from "stellar-sdk";

export async function fundNewAccount(env: Env, destination: Ed25519PublicKey) {
  const funding = await env.accounts.create({ balanceStroops: 1_000_000_000n });
  const create = createClassicTransactionPipeline({
    networkConfig: env.networkConfig,
  });
  return await create({
    operations: [
      Operation.createAccount({ destination, startingBalance: "3" }),
    ],
    config: {
      source: funding.address,
      fee: "1000",
      timeout: 0,
      signers: [funding.signer],
    },
  });
}
```

The configured uncongested base fee defaults to 100 stroops per operation. A
higher signed bid must be affordable but is not fully charged. Destination
funding is a transfer, and reserve is retained balance. New accounts receive
`applicationLedger << 32`; fetch their current account with the SDK before
signing a subsequent transaction. Multiple creation operations commit atomically
at the operation-effects boundary: included failure retains the applicable fee
and sequence effects while rolling back creation/funding effects.

Native V1, legacy V0, permitted muxed sources, alternate operation sources and
fee-bump containers retain their original signatures and bytes. A fee bump uses
the actual outer payer and its container inclusion count. Pending admission is
pure, and closing revalidates against current account/fee state. Selection
capacity and sorting remain model rules; this does not establish transaction-set
auctions, all-fees-first batch settlement, consensus or peer behavior.

Profiles exposing `native-admission-v1` retain a bounded native admission
context with each queued Classic transaction. Snapshot import/restore replays
the original native inputs and binds them to the original envelope bytes,
instead of assuming every pending sequence is `current + 1`. Valid V2 jumps and
queued transactions whose permissions, fees or balances later changed remain
restorable. Close still checks live state; an invalidated transaction gains no
execution permission or fee exemption. This checks consistency with supplied
prestate, not historical provenance or complete mempool parity.

## Configure signing authority for a fixture

Engines with `native-signing-fixture-v1` accept a `signing` option on
`accounts.create` and `accounts.register`, and the explicit
`accounts.configureSigning(address, state)` fixture edit. Older engines reject
these options as unsupported. Generating or attaching a local signing key does
not grant it authority: the native account must contain its key and weight.

<!-- deno-check -->

```ts
import type { Env } from "@colibri/test-tooling/env";
import { Keypair, xdr } from "stellar-sdk";

export async function createMultisigFixture(env: Env) {
  const keys = [71, 72, 73].map((seed) =>
    Keypair.fromRawEd25519Seed(new Uint8Array(32).fill(seed))
  );
  const owner = await env.accounts.create({
    balanceStroops: 1_000_000_000n,
    signing: {
      masterWeight: 0,
      thresholds: { low: 1, medium: 2, high: 2 },
      signers: keys.map((key) => ({
        key: xdr.SignerKey.signerKeyTypeEd25519(key.rawPublicKey()),
        weight: 1,
      })),
    },
  });
  return { owner, keys };
}
```

Master weight and each independent threshold are integers from 0 through 255.
Construction accepts up to 20 unique non-master native signer keys with weights
1–255. Omit a key to remove it; a zero weight is not a constructed signer. Rust
orders construction keys canonically, rejects duplicates and empty signed
payloads, and updates signer subentries. The same complete state can be passed
to `configureSigning` to revoke keys or change weights/thresholds. Omission of
`signing` during ordinary replacement retains existing signing state.

This is synthetic fixture setup, not a submitted SetOptions operation. It
charges no fee and does not establish reserve affordability. Existing keys keep
their sponsor IDs; revoking a sponsored key uses the same native counter/removal
transition as transaction cleanup. New keys are unsponsored. Other account
fields, liabilities, sequence context, unrelated subentries and extensions are
preserved. Missing accounts, malformed values or inconsistent signer metadata
reject atomically. Captured import below remains an exact-byte operation and
does not clamp or rewrite historical weights.

## Change signers and thresholds with SetOptions

Profiles advertising `classicSetOptions: "native-set-options-v1"` additionally
accept original signed `SetOptions` envelopes through the same
[Classic pipeline](../../../core/pipelines/classic-transaction.md) and
[RPC transport](rpc.md). Older profiles reject this capability; fixture signing
configuration does not silently enable it. This capability is currently
qualified in the private P28/P29 profiles, not adopted into bundled defaults.

Rust evaluates the existing account's HIGH threshold before applying changes.
The new master weight, thresholds and signer weights take effect on subsequent
transactions. The full native operation also handles flags, inflation
destination and home domain, preserving the selected protocol's validity,
reserve, sponsorship and operation-source rules. An included operation failure
retains its fee/sequence effects while rolling back operation changes. No
Soroban simulation, footprint or resource declaration is required.

The complete example below uses a generated isolated test account and its
[explicit LocalSigner](../../../core/signer/local-signer.md). The selected
[engine profile](../../test-ledger-engines.md) must advertise this capability.

<!-- deno-check -->

```ts
import { createClassicTransactionPipeline } from "@colibri/core/classic-transaction";
import type { Env } from "@colibri/test-tooling/env";
import { Operation } from "stellar-sdk";

export async function changeSigningThreshold(env: Env) {
  const owner = await env.accounts.create({ balanceStroops: 1_000_000_000n });
  const update = createClassicTransactionPipeline({
    networkConfig: env.networkConfig,
  });
  return await update({
    operations: [Operation.setOptions({ masterWeight: 2, highThreshold: 2 })],
    config: {
      source: owner.address,
      fee: "1000",
      timeout: 0,
      signers: [owner.signer],
    },
  });
}
```

Normal scripted closes retain the individual native replay proof and fee
changes; [native planning closes](rpc.md#native-creation-batches) retain a batch
proof. Both preserve the original envelope through
[snapshot restore and fork](snapshots.md). Neither proof authenticates
historical provenance. For fee-free synthetic setup instead of a submitted
operation, use
[signing fixture configuration](#configure-signing-authority-for-a-fixture).

## Import captured native account state

`accounts.import(entry, { onExists: "replace" })` copies an actual native
account `LedgerEntry`, preserving its sequence, flags, thresholds, signers,
liabilities, sponsorship, extensions and last-modified ledger. Omit `onExists`
to reject a duplicate. Invalid kind, negative balance/sequence or a future
last-modified ledger rejects atomically. Native import and snapshot validation
also reject duplicate/noncanonical signer ordering and a sponsorship-ID vector
whose length does not match the signer list. Captured historical zero and
full-u32 weights remain exact; the selected protocol checker applies its weight
clamp during authorization. These local shape checks do not infer the presence
of other reserve/sponsor entries in a deliberately partial fixture world. Import
grants neither a keypair nor a signer and does not charge, debit another account
or close a ledger. It is existing-state setup, not account creation or proof of
the entry's origin. Bound sequence replacement follows the same whole-world
restore/reset restriction below.

A generated fixture exposes four values:

- `address`: the canonical Colibri `Ed25519PublicKey`.
- `keypair`: the native Stellar SDK keypair for SDK transaction/auth signing.
- `signer`: a [Colibri LocalSigner](../../../core/signer/local-signer.md)
  wrapping that keypair, ready for `config.signers: [fixture.signer]`.
- `account`: a [NativeAccount](../../../core/account.md) configured with the
  same signer instance: `fixture.account.signer() === fixture.signer`.

Use `fixture.keypair` where a native SDK API requires a keypair. Colibri clients
can use `fixture.signer` directly, without wrapping it again.

A named account derives its identity from the world's seed and that name.
Creating the same name again rejects by default. Select `onExists: "replace"`
for an explicit fixture edit; this sets its balance, retains an omitted sequence
and preserves unrelated native flags, signers, liabilities and sponsorship
metadata. It is not an incremental funding request or account re-creation.
Unnamed fixtures use a deterministic success-only counter. Balances and explicit
sequences must be nonnegative signed-64-bit integers. Fixture funding can
deliberately establish an underfunded test account; it does not demonstrate
CreateAccount reserve/funding checks.

## Register a public account

`accounts.register({ address, balanceStroops, sequence? })` inserts an existing
public G-address as fixture ledger data. It returns an unsigned `NativeAccount`
and neither a `keypair` nor a `signer`. It does not derive or borrow a private
key. Duplicate registration rejects unless you explicitly choose
`onExists: "replace"`, which edits the balance and any explicitly supplied
sequence. A new registration uses the same canonical initializer as a generated
fixture; replacement does not reset an omitted historical sequence.

After RPC binding, an existing account's sequence must stay unchanged during
replacement, including when recreating a named fixture. Balance-only replacement
and inserting a new address remain available. Reset or restore the whole world
to replace its sequence history; fixture setters never silently clear retained
transaction records.

When your test already holds a suitable signer, attach it explicitly. This
complete helper registers only its public address; the caller retains ownership
of the supplied signer:

<!-- deno-check -->

```ts
import type { KeypairSigner } from "@colibri/core/signers";
import type { Env } from "@colibri/test-tooling/env";

export async function registerSigner(env: Env, signer: KeypairSigner) {
  const fixture = await env.accounts.register({
    address: signer.publicKey(),
    balanceStroops: 100_000_000n,
  });
  return fixture.account.withMasterSigner(signer);
}
```

Use the returned account's `address()` and `signer()` in an ordinary transaction
configuration. A native SDK signing Keypair can be adapted through
[`LocalSigner.fromKeypair`](../../../core/signer/local-signer.md#from-a-stellar-sdk-keypair).
Public-only registration remains useful for authorization failures and ledger
fixtures; it is not an automatic signature bypass.
