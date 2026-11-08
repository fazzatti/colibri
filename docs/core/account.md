# Account

The Account module provides the `NativeAccount` class for working with Stellar
accounts. It wraps public identity and an optional signer; constructing one does
not create or fund an account on a ledger.

`NativeAccount` and account types are available through the focused
`@colibri/core/accounts` entrypoint and the existing Core root exports. A public
address alone has no signing authority. `fromPublicKey` and `fromAddress` return
an account without a signer; attach a caller-supplied signer explicitly when a
transaction requires one.

This complete example runs offline. It generates a local test signer, wraps its
public identity, then explicitly configures that same signer:

<!-- deno-check -->

```ts
import { NativeAccount } from "@colibri/core/accounts";
import { LocalSigner } from "@colibri/core/signers";

const signer = LocalSigner.generateRandom();
try {
  const account = NativeAccount.fromPublicKey(signer.publicKey());
  console.log(account.address());
  const signable = account.withMasterSigner(signer);
  console.log(signable.signer().publicKey());
} finally {
  signer.destroy();
}
```

`withMasterSigner` configures the same account object. It does not discover a
secret, change ledger signers or establish on-chain authority. Keep the supplied
signer's lifecycle explicit; callers own its cleanup.

## NativeAccount

Create an account instance from an address:

```typescript
import { NativeAccount } from "@colibri/core";

const account = NativeAccount.fromAddress("GABC...XYZ");
```

### Methods

#### address()

Get the account's public key:

```typescript
account.address(); // "GABC...XYZ"
```

#### muxedAddress(id)

Generate a muxed address (M...) for this account:

```typescript
const muxed = account.muxedAddress("12345");
```

#### withMasterSigner(signer)

Attach a [`KeypairSigner`](signer/README.md#signer-capabilities) to the account.
[`LocalSigner`](signer/local-signer.md) implements this complete Ed25519 signer
capability:

```typescript
import { LocalSigner } from "@colibri/core";

const signer = LocalSigner.fromSecret("S...");
const signableAccount = account.withMasterSigner(signer);
```

#### signer()

Get the attached signer (throws if none attached):

```typescript
const signer = signableAccount.signer();
```

### Static Methods

#### fromMasterSigner(signer)

Create an account directly from a
[`KeypairSigner`](signer/README.md#signer-capabilities):

```typescript
import { LocalSigner, NativeAccount } from "@colibri/core";

const signer = LocalSigner.fromSecret("S...");
const account = NativeAccount.fromMasterSigner(signer);
```

## Errors

See [every code for this context](../reference/errors/core-account-native.md)
and the [error-handling guide](../core/error.md). Failures from lower-level
processes can retain their original context and code.
