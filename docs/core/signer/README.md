# Signer

The Signer module defines independent capabilities for transaction envelopes and
Soroban authorization entries. A Soroban configuration can mix signers that
implement either capability.

The focused `@colibri/core/signers` entrypoint exports `LocalSigner` and shared
signer types, including `KeypairSigner`, `EnvelopeSigner` and `AuthEntrySigner`.
The existing Core root exports remain available for all signer implementations.
A [public account identity](../account.md) or bound
[network connection](../network.md#bind-an-existing-rpc-client) supplies no
signer; each write still selects its required capabilities explicitly.

## Signer Capabilities

```ts
type EnvelopeSigner = {
  signerKey(): ExtraSignerKey;
  signTransaction(
    tx: SignableTransaction,
  ): Promise<TransactionXDRBase64> | TransactionXDRBase64;
  signsFor(target: Ed25519PublicKey | ContractId): boolean;
};

type PreAuthTransactionSigner = {
  signerKey(): PreAuthTx;
  authorizesTransaction(
    tx: SignableTransaction,
  ): Promise<boolean> | boolean;
  signsFor(target: Ed25519PublicKey | ContractId): boolean;
};

type AuthEntrySigner = {
  signSorobanAuthEntry(
    authEntry: SorobanAuthorizationEntryLike,
    validUntilLedgerSeq: number,
    networkPassphrase: string,
    forAddress?: Ed25519PublicKey | ContractId,
  ): Promise<SorobanAuthorizationEntryLike>;
  signsFor(target: Ed25519PublicKey | ContractId): boolean;
};

type Signer =
  | EnvelopeSigner
  | PreAuthTransactionSigner
  | AuthEntrySigner;
```

`KeypairSigner` is the complete Ed25519 interface for implementations that
support detached signatures, envelopes, and authorization entries:

```ts
type KeypairSigner = EnvelopeSigner & AuthEntrySigner & {
  publicKey(): Ed25519PublicKey;
  sign(data: Uint8Array): Uint8Array;
};
```

[`LocalSigner`](local-signer.md) implements `KeypairSigner`, while
[`DelegatedSigner`](delegated-signer.md) implements only `AuthEntrySigner`.
[`HashXSigner`](hash-x-signer.md) and
[`Ed25519SignedPayloadSigner`](signed-payload-signer.md) implement
`EnvelopeSigner`.
[`PreAuthorizedTransactionSigner`](pre-authorized-transaction-signer.md)
verifies a transaction hash without adding a decorated signature.

A native Stellar SDK signing `Keypair` can be adapted explicitly with
[`LocalSigner.fromKeypair(keypair)`](local-signer.md#from-a-stellar-sdk-keypair).
The result implements the same signer capabilities described above; `Signer` and
[`TransactionConfig`](../transaction-config.md) remain unchanged. See
[the Keypair factory](local-signer.md#from-a-stellar-sdk-keypair) for targets
and ownership.

## Using Signers

Pass every signer through the same
[`TransactionConfig.signers`](../transaction-config.md#signers) list:

```ts
import { createInvokeContractPipeline, NetworkConfig } from "@colibri/core";

const networkConfig = NetworkConfig.TestNet();
const invokeContract = createInvokeContractPipeline({ networkConfig });

const result = await invokeContract({
  operations,
  config: {
    source: signer.publicKey(),
    fee: "100000",
    timeout: 30,
    signers: [signer],
  },
});
```

The pipeline carries `Signer[]` unchanged until a process needs a capability.
[`signAuthEntries(...)`](../processes/sign-auth-entries.md) narrows with
`isAuthEntrySigner(...)`, while
[`signEnvelope(...)`](../processes/sign-envelope.md) narrows with
`isEnvelopeSigner(...)` and `isPreAuthTransactionSigner(...)`. A signer
implementing multiple capabilities passes every applicable guard.

Every transaction authorizer exposes an exact `signerKey()`. Colibri uses that
identity to match transaction `extraSigners` and deduplicate a signer selected
through both an account requirement and an exact key requirement.

For each required account, selection is intentional:

- no matching target produces
  [`SIGNER_NOT_FOUND`](../../reference/errors/core-processes-sign-envelope.md);
- one matching signer key is selected;
- multiple instances of one key produce
  [`DUPLICATE_SIGNER_KEY`](../../reference/errors/core-processes-sign-envelope.md);
- multiple distinct keys produce
  [`AMBIGUOUS_ACCOUNT_SIGNERS`](../../reference/errors/core-processes-sign-envelope.md).

Colibri does not select by array order or apply implicit signer precedence.
Weighted multi-signature policy remains an application-level concern.

## Implementing A Custom Authorization-Entry Signer

This complete adapter declaration forwards the full entry to an
application-provided authorizer. Install Core and save it as a TypeScript
module; construct it with your contract address and actual wallet/signature
function. It does not guess or supply a contract's custom authorization policy.

<!-- deno-check -->

```ts
import type {
  AuthEntrySigner,
  ContractId,
  Ed25519PublicKey,
  SorobanAuthorizationEntryLike,
} from "@colibri/core";

class CustomAuthEntrySigner implements AuthEntrySigner {
  constructor(
    private readonly address: ContractId,
    private readonly authorize: AuthEntrySigner["signSorobanAuthEntry"],
  ) {}

  signSorobanAuthEntry(
    authEntry: SorobanAuthorizationEntryLike,
    validUntilLedgerSeq: number,
    networkPassphrase: string,
    forAddress?: Ed25519PublicKey | ContractId,
  ): Promise<SorobanAuthorizationEntryLike> {
    return this.authorize(
      authEntry,
      validUntilLedgerSeq,
      networkPassphrase,
      forAddress,
    );
  }

  signsFor(target: Ed25519PublicKey | ContractId) {
    return target === this.address;
  }
}
```

The method receives and returns the entire authorization entry. This keeps
custom account policy inside the signer implementation. Colibri does not attempt
to interpret custom signature values. Delegated credentials are validated by the
account contract during
[`enforceSimulation`](../processes/enforce-simulation.md); other custom
authorization remains subject to the network's normal execution checks.

## Available Signers

| Signer                                                                 | Description                                               |
| ---------------------------------------------------------------------- | --------------------------------------------------------- |
| [LocalSigner](local-signer.md)                                         | In-memory Ed25519 envelope and authorization-entry signer |
| [HashXSigner](hash-x-signer.md)                                        | Hash-X preimage envelope signer                           |
| [Ed25519SignedPayloadSigner](signed-payload-signer.md)                 | Ed25519 signature over a disclosed payload                |
| [PreAuthorizedTransactionSigner](pre-authorized-transaction-signer.md) | Exact transaction-hash authorizer                         |
| [DelegatedSigner](delegated-signer.md)                                 | Recursive CAP-71 authorization-entry signer               |

## Message signing

[SEP-53 message signing](message-signing.md) is an optional capability separate
from transaction-envelope and authorization-entry signing. See that guide for
message encoding, wallet interoperability and verification.

## Next Steps

- [LocalSigner](local-signer.md) — Built-in signer implementation
- [HashXSigner](hash-x-signer.md) — Hash-X signer and preimage lifecycle
- [Ed25519SignedPayloadSigner](signed-payload-signer.md) — Signed payload flow
- [PreAuthorizedTransactionSigner](pre-authorized-transaction-signer.md) — Exact
  transaction authorization
- [DelegatedSigner](delegated-signer.md) — Recursive delegated authorization
- [Transaction Config](../transaction-config.md) — Where signers are supplied
