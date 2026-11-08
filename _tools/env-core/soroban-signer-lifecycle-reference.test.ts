/** Actual Core signer lifecycle witnesses before removing Soroban application guards. */
import { assert, assertEquals, assertRejects } from "@std/assert";
import { CoreEnv, type CoreEnvOptions } from "@colibri/test-tooling/env/core";
import {
  createEngineProfile,
  type EngineManifest,
  Env,
} from "@colibri/test-tooling/env";
import { b64, hex } from "colibri-env-internal/engine/codec.ts";
import * as ENV_ERROR from "colibri-env-internal/error.ts";
import { Asset, hash, Keypair, Operation, xdr } from "stellar-sdk";
import { recordColibriTests } from "colibri-internal/tests/recorder/suite.ts";
interface Config {
  synthetic: true;
  caseSet?:
    | "ordinary-preauth"
    | "persistent-sponsorship"
    | "persistent-liabilities"
    | "liability-roles"
    | "liability-preauth"
    | "sponsored-preauth"
    | "account-sponsorship"
    | "multiple-sponsors"
    | "sponsor-role-aliases"
    | "multi-owner-sponsors"
    | "combined-account-state"
    | "post-removal-followup";
  protocol: 28 | 29;
  options: CoreEnvOptions;
  profileManifest: string;
  profileWasm: string;
  outputPath: string;
  clockOracle?: string;
  referenceOnly?: true;
}
const config = JSON.parse(await Deno.readTextFile(Deno.args[0])) as Config;
assertEquals(config.synthetic, true);
assert(
  config.caseSet === undefined || config.caseSet === "ordinary-preauth" ||
    config.caseSet === "persistent-sponsorship" ||
    config.caseSet === "persistent-liabilities" ||
    config.caseSet === "liability-roles" ||
    config.caseSet === "liability-preauth" ||
    config.caseSet === "sponsored-preauth" ||
    config.caseSet === "account-sponsorship" ||
    config.caseSet === "multiple-sponsors" ||
    config.caseSet === "sponsor-role-aliases" ||
    config.caseSet === "multi-owner-sponsors" ||
    config.caseSet === "combined-account-state" ||
    config.caseSet === "post-removal-followup",
);
assert(
  config.referenceOnly === undefined ||
    (config.referenceOnly === true &&
      (config.caseSet === "multiple-sponsors" ||
        config.caseSet === "sponsor-role-aliases" ||
        config.caseSet === "multi-owner-sponsors" ||
        config.caseSet === "combined-account-state" ||
        config.caseSet === "post-removal-followup")),
);
const liabilityRoleFamily = config.caseSet === "liability-roles" ||
  config.caseSet === "liability-preauth" ||
  config.caseSet === "combined-account-state";
assertEquals(config.options.protocolVersion, config.protocol);
assertEquals(
  config.options.manifest.provenance?.revision,
  "a9d72b0cac3a89ebbcf926af449ac73089e0f8f7",
);
assertEquals(
  config.options.manifest.sha256,
  "1555378719cc9688a781fd40a749b027a6d3a0316a7bbd2cbe9aa74a80c91ab0",
);
const manifest = JSON.parse(
  await Deno.readTextFile(config.profileManifest),
) as EngineManifest;
assertEquals(manifest.protocol, config.protocol);
const compressed = await Deno.readFile(config.profileWasm);
const profile = createEngineProfile(
  manifest,
  () => Promise.resolve(b64(compressed)),
);
const network =
  "Colibri isolated Soroban signer application and cleanup reference";
const allowance = 1_000_000n;
const guest = await Deno.readFile(
  new URL(
    import.meta.resolve("colibri-internal/env-engine/fixtures/contract.wasm"),
  ),
);
const codeKey = xdr.LedgerKey.contractCode(
  new xdr.LedgerKeyContractCode({ hash: hash(guest) }),
);
const ttlKey = xdr.LedgerKey.ttl(
  new xdr.LedgerKeyTtl({ keyHash: hash(codeKey.toXDR()) }),
);
const identity = (n: number) =>
  Keypair.fromRawEd25519Seed(new Uint8Array(32).fill(n));
type Mechanism = "preauth" | "hashx" | "payload" | "ed25519";
interface Case {
  name: string;
  mechanism: Mechanism;
  role: "inner" | "outer" | "actor" | "same";
  failure: boolean;
  ordinary?: boolean;
  missingActor?: boolean;
  rich?: "sponsored-signer" | "sponsoring";
  liability?: "buying" | "selling";
  sponsoredPreauth?: true;
  accountSponsored?: true;
  externalSponsors?: 2 | 3;
  multipleOwners?: true;
  combinedState?: true;
  persistentFallback?: true;
  signerSponsorRole?: "inner" | "outer";
}
const cases: Case[] = [];
for (const role of ["inner", "outer", "actor", "same"] as const) {
  for (const failure of [false, true]) {
    cases.push({
      name: `preauth-${role}-${failure ? "write-failure" : "restore-success"}`,
      mechanism: "preauth",
      role,
      failure,
    });
  }
}
for (
  const [mechanism, role] of [["hashx", "inner"], ["payload", "outer"]] as const
) {
  for (const failure of [false, true]) {
    cases.push({
      name: `${mechanism}-${role}-${
        failure ? "write-failure" : "restore-success"
      }`,
      mechanism,
      role,
      failure,
    });
  }
}
if (config.caseSet === "ordinary-preauth") {
  cases.length = 0;
  for (const role of ["inner", "actor", "missing-actor"] as const) {
    for (const failure of [false, true]) {
      cases.push({
        name: `ordinary-preauth-${role}-${
          failure ? "write-failure" : "restore"
        }`,
        mechanism: "preauth",
        role: role === "inner" ? "inner" : "actor",
        ordinary: true,
        missingActor: role === "missing-actor",
        failure,
      });
    }
  }
}
if (config.caseSet === "persistent-sponsorship") {
  cases.length = 0;
  for (const rich of ["sponsored-signer", "sponsoring"] as const) {
    for (const failure of [false, true]) {
      cases.push({
        name: `ordinary-ed25519-${rich}-${
          failure ? "write-failure" : "restore"
        }`,
        mechanism: "ed25519",
        role: "inner",
        ordinary: true,
        rich,
        failure,
      });
    }
  }
}
if (config.caseSet === "persistent-liabilities") {
  cases.length = 0;
  for (const liability of ["buying", "selling"] as const) {
    for (const failure of [false, true]) {
      cases.push({
        name: `ordinary-ed25519-${liability}-liabilities-${
          failure ? "write-failure" : "restore"
        }`,
        mechanism: "ed25519",
        role: "inner",
        ordinary: true,
        liability,
        failure,
      });
    }
  }
}
if (liabilityRoleFamily) {
  cases.length = 0;
  const mechanism = config.caseSet === "liability-preauth"
    ? "preauth"
    : "ed25519";
  for (const role of ["inner", "outer", "actor", "same"] as const) {
    for (const liability of ["buying", "selling"] as const) {
      for (const failure of [false, true]) {
        cases.push({
          name: `wrapped-${mechanism}-${role}-${liability}-liabilities-${
            failure ? "write-failure" : "restore"
          }`,
          mechanism,
          role,
          liability,
          failure,
        });
      }
    }
  }
}
if (config.caseSet === "sponsored-preauth") {
  cases.length = 0;
  for (const role of ["inner", "outer", "actor", "same"] as const) {
    for (const failure of [false, true]) {
      cases.push({
        name: `sponsored-preauth-${role}-${
          failure ? "write-failure" : "restore"
        }`,
        mechanism: "preauth",
        role,
        failure,
        sponsoredPreauth: true,
      });
    }
  }
}
if (config.caseSet === "account-sponsorship") {
  cases.length = 0;
  for (const role of ["inner", "outer", "actor", "same"] as const) {
    for (const failure of [false, true]) {
      cases.push({
        name: `sponsored-account-${role}-${
          failure ? "write-failure" : "restore"
        }`,
        mechanism: "ed25519",
        role,
        failure,
        accountSponsored: true,
      });
    }
  }
}
if (config.caseSet === "multiple-sponsors") {
  cases.length = 0;
  for (const failure of [false, true]) {
    cases.push({
      name: `two-external-sponsors-same-${
        failure ? "write-failure" : "restore"
      }`,
      mechanism: "preauth",
      role: "same",
      failure,
      sponsoredPreauth: true,
      externalSponsors: 2,
    });
  }
}
if (config.caseSet === "sponsor-role-aliases") {
  cases.length = 0;
  for (
    const [role, signerSponsorRole] of [
      ["inner", "outer"],
      ["outer", "inner"],
      ["actor", "inner"],
      ["actor", "outer"],
    ] as const
  ) {
    for (const failure of [false, true]) {
      cases.push({
        name: `preauth-${role}-sponsored-by-${signerSponsorRole}-${
          failure ? "write-failure" : "restore"
        }`,
        mechanism: "preauth",
        role,
        signerSponsorRole,
        sponsoredPreauth: true,
        failure,
      });
    }
  }
}
if (config.caseSet === "multi-owner-sponsors") {
  cases.length = 0;
  for (const owners of [2, 3] as const) {
    for (const failure of [false, true]) {
      cases.push({
        name: `preauth-${owners}-owners-${owners}-external-${
          failure ? "write-failure" : "restore"
        }`,
        mechanism: "preauth",
        role: owners === 3 ? "actor" : "inner",
        failure,
        sponsoredPreauth: true,
        externalSponsors: owners,
        multipleOwners: true,
      });
    }
  }
}
if (config.caseSet === "combined-account-state") {
  cases.length = 0;
  for (const liability of ["buying", "selling"] as const) {
    for (const failure of [false, true]) {
      cases.push({
        name: `combined-same-${liability}-${
          failure ? "write-failure" : "restore"
        }`,
        mechanism: "preauth",
        role: "same",
        failure,
        liability,
        accountSponsored: true,
        sponsoredPreauth: true,
        combinedState: true,
      });
    }
  }
}
if (config.caseSet === "post-removal-followup") {
  cases.length = 0;
  cases.push({
    name: "post-removal-failure-then-persistent-success",
    mechanism: "preauth",
    role: "same",
    failure: true,
    sponsoredPreauth: true,
    persistentFallback: true,
  });
}
const expectedCases = config.caseSet === "multiple-sponsors"
  ? 2
  : config.caseSet === "post-removal-followup"
  ? 1
  : config.caseSet === "multi-owner-sponsors" ||
      config.caseSet === "combined-account-state"
  ? 4
  : config.caseSet === "sponsored-preauth" ||
      config.caseSet === "account-sponsorship" ||
      config.caseSet === "sponsor-role-aliases"
  ? 8
  : config.caseSet === "ordinary-preauth"
  ? 6
  : liabilityRoleFamily
  ? 16
  : config.caseSet === "persistent-sponsorship" ||
      config.caseSet === "persistent-liabilities"
  ? 4
  : 12;
assertEquals(cases.length, expectedCases);
const accountKey = (key: Keypair) =>
  xdr.LedgerKey.account(
    new xdr.LedgerKeyAccount({ accountId: key.xdrAccountId() }),
  );
const muxed = (key: Keypair) =>
  xdr.MuxedAccount.keyTypeEd25519(key.rawPublicKey());
function domain(tx: xdr.Transaction | xdr.FeeBumpTransaction, outer: boolean) {
  return hash(new xdr.TransactionSignaturePayload({
    networkId: hash(network),
    taggedTransaction: outer
      ? xdr.TransactionSignaturePayloadTaggedTransaction.envelopeTypeTxFeeBump(
        tx as xdr.FeeBumpTransaction,
      )
      : xdr.TransactionSignaturePayloadTaggedTransaction.envelopeTypeTx(
        tx as xdr.Transaction,
      ),
  }).toXDR());
}
function authorization(mechanism: Mechanism, contents: Uint8Array) {
  const payload = new Uint8Array([17, 23, 42]);
  const signer = identity(241);
  const preimage = new Uint8Array([11, 22, 33, 44, 55]);
  const digest = hash(preimage);
  if (mechanism === "preauth") {
    return {
      key: xdr.SignerKey.signerKeyTypePreAuthTx(contents),
      signatures: [] as xdr.DecoratedSignature[],
    };
  }
  if (mechanism === "hashx") {
    return {
      key: xdr.SignerKey.signerKeyTypeHashX(digest),
      signatures: [
        new xdr.DecoratedSignature({
          hint: digest.slice(-4),
          signature: preimage,
        }),
      ],
    };
  }
  const hint = signer.signatureHint();
  for (let n = 0; n < payload.length; n++) hint[n] ^= payload[n];
  return {
    key: xdr.SignerKey.signerKeyTypeEd25519SignedPayload(
      new xdr.SignerKeyEd25519SignedPayload({
        ed25519: signer.rawPublicKey(),
        payload,
      }),
    ),
    signatures: [
      new xdr.DecoratedSignature({ hint, signature: signer.sign(payload) }),
    ],
  };
}
function original(
  c: Case,
  source: Keypair,
  payer: Keypair,
  actor: Keypair,
  seq: bigint,
) {
  const tx = new xdr.Transaction({
    sourceAccount: muxed(source),
    fee: c.ordinary ? Number(allowance + 100n) : 100,
    seqNum: seq + 1n,
    cond: xdr.Preconditions.precondNone(),
    memo: xdr.Memo.memoNone(),
    operations: [
      new xdr.Operation({
        sourceAccount: c.role === "actor" ? muxed(actor) : null,
        body: c.failure
          ? xdr.OperationBody.invokeHostFunction(
            new xdr.InvokeHostFunctionOp({
              hostFunction: xdr.HostFunction.hostFunctionTypeUploadContractWasm(
                guest,
              ),
              auth: [],
            }),
          )
          : xdr.OperationBody.restoreFootprint(
            new xdr.RestoreFootprintOp({ ext: xdr.ExtensionPoint.v0() }),
          ),
      }),
    ],
    ext: xdr.TransactionExt.sorobanData(
      new xdr.SorobanTransactionData({
        ext: xdr.SorobanTransactionDataExt.v0(),
        resources: new xdr.SorobanResources({
          footprint: new xdr.LedgerFootprint({
            readOnly: [],
            readWrite: c.failure ? [codeKey] : [],
          }),
          instructions: c.failure ? 25_000_000 : 0,
          diskReadBytes: c.failure ? 8192 : 0,
          writeBytes: 0,
        }),
        resourceFee: allowance,
      }),
    ),
  });
  const innerHash = domain(tx, false);
  if (
    c.rich || (c.accountSponsored && !c.combinedState) ||
    (c.liability && c.mechanism === "ed25519")
  ) {
    const signatures = [
      new xdr.DecoratedSignature({
        hint: source.signatureHint(),
        signature: source.sign(innerHash),
      }),
    ];
    if (c.role === "actor") {
      signatures.push(
        new xdr.DecoratedSignature({
          hint: actor.signatureHint(),
          signature: actor.sign(innerHash),
        }),
      );
    }
    const inner = new xdr.TransactionV1Envelope({ tx, signatures });
    if (!c.ordinary) {
      const outer = new xdr.FeeBumpTransaction({
        feeSource: muxed(payer),
        fee: allowance + 200n,
        innerTx: xdr.FeeBumpTransactionInnerTx.envelopeTypeTx(inner),
        ext: xdr.FeeBumpTransactionExt.v0(),
      });
      return {
        envelope: xdr.TransactionEnvelope.envelopeTypeTxFeeBump(
          new xdr.FeeBumpTransactionEnvelope({
            tx: outer,
            signatures: [
              new xdr.DecoratedSignature({
                hint: payer.signatureHint(),
                signature: payer.sign(domain(outer, true)),
              }),
            ],
          }),
        ),
        assignments: [] as { account: Keypair; key: xdr.SignerKey }[],
      };
    }
    return {
      envelope: xdr.TransactionEnvelope.envelopeTypeTx(inner),
      assignments: [] as { account: Keypair; key: xdr.SignerKey }[],
    };
  }
  const innerProof = authorization(c.mechanism, innerHash);
  if (c.ordinary) {
    const proof = authorization("preauth", innerHash);
    const signatures = c.role === "actor"
      ? [
        new xdr.DecoratedSignature({
          hint: actor.signatureHint(),
          signature: actor.sign(innerHash),
        }),
      ]
      : [];
    return {
      envelope: xdr.TransactionEnvelope.envelopeTypeTx(
        new xdr.TransactionV1Envelope({ tx, signatures }),
      ),
      assignments: [{ account: source, key: proof.key }],
    };
  }
  const innerUses = c.role === "inner" || c.role === "same" ||
    c.multipleOwners === true;
  const signatures = innerUses ? innerProof.signatures : [
    new xdr.DecoratedSignature({
      hint: source.signatureHint(),
      signature: source.sign(innerHash),
    }),
  ];
  if (c.role === "actor") signatures.push(...innerProof.signatures);
  const outer = new xdr.FeeBumpTransaction({
    feeSource: muxed(payer),
    fee: allowance + 200n,
    innerTx: xdr.FeeBumpTransactionInnerTx.envelopeTypeTx(
      new xdr.TransactionV1Envelope({ tx, signatures }),
    ),
    ext: xdr.FeeBumpTransactionExt.v0(),
  });
  const outerHash = domain(outer, true);
  const outerProof = authorization(c.mechanism, outerHash);
  const outerUses = c.role === "outer" || c.role === "same" ||
    c.multipleOwners === true;
  const envelope = xdr.TransactionEnvelope.envelopeTypeTxFeeBump(
    new xdr.FeeBumpTransactionEnvelope({
      tx: outer,
      signatures: outerUses ? outerProof.signatures : [
        new xdr.DecoratedSignature({
          hint: payer.signatureHint(),
          signature: payer.sign(outerHash),
        }),
      ],
    }),
  );
  const assignments: { account: Keypair; key: xdr.SignerKey }[] = [];
  if (innerUses) assignments.push({ account: source, key: innerProof.key });
  if (c.role === "actor") {
    assignments.push({ account: actor, key: innerProof.key });
  }
  if (outerUses) assignments.push({ account: payer, key: outerProof.key });
  return { envelope, assignments };
}
/** Same account identities, fresh sequence and the real surviving signer in both domains. */
function persistentFollowup(
  c: Case,
  source: Keypair,
  payer: Keypair,
  actor: Keypair,
  seq: bigint,
) {
  const prepared = original(
    { ...c, mechanism: "ed25519", failure: false },
    source,
    payer,
    actor,
    seq,
  ).envelope;
  assert(prepared.type === "envelopeTypeTxFeeBump");
  const fallback = identity(241), inner = prepared.value.tx.innerTx.value;
  const signed = new xdr.TransactionV1Envelope({
    tx: inner.tx,
    signatures: [
      new xdr.DecoratedSignature({
        hint: fallback.signatureHint(),
        signature: fallback.sign(domain(inner.tx, false)),
      }),
    ],
  });
  const outer = new xdr.FeeBumpTransaction({
    feeSource: prepared.value.tx.feeSource,
    fee: prepared.value.tx.fee,
    innerTx: xdr.FeeBumpTransactionInnerTx.envelopeTypeTx(signed),
    ext: prepared.value.tx.ext,
  });
  return xdr.TransactionEnvelope.envelopeTypeTxFeeBump(
    new xdr.FeeBumpTransactionEnvelope({
      tx: outer,
      signatures: [
        new xdr.DecoratedSignature({
          hint: fallback.signatureHint(),
          signature: fallback.sign(domain(outer, true)),
        }),
      ],
    }),
  );
}
function options(account: Keypair, key: xdr.SignerKey | null) {
  return new xdr.Operation({
    sourceAccount: muxed(account),
    body: xdr.OperationBody.setOptions(
      new xdr.SetOptionsOp({
        inflationDest: null,
        clearFlags: null,
        setFlags: null,
        masterWeight: key ? null : 0,
        lowThreshold: 1,
        medThreshold: 1,
        highThreshold: 1,
        homeDomain: null,
        signer: key ? new xdr.Signer({ key, weight: 1 }) : null,
      }),
    ),
  });
}
/** Test expectation for Core's source sequence clock, preserving every existing layer. */
function expectedSequenceExtension(
  before: xdr.AccountEntry,
  header: xdr.LedgerHeader,
) {
  const v1 = before.ext.type === "v1" ? before.ext.value.toXdrObject() : {
    liabilities: { buying: 0n, selling: 0n },
    ext: { v: 0 as const },
  };
  const v2 = v1.ext.v === 2 ? v1.ext.v2 : {
    numSponsored: 0,
    numSponsoring: 0,
    signerSponsoringIDs: before.signers.map(() => null),
    ext: { v: 0 as const },
  };
  return xdr.AccountEntryExt.fromXdrObject({
    v: 1,
    v1: {
      ...v1,
      ext: {
        v: 2,
        v2: {
          ...v2,
          ext: {
            v: 3,
            v3: {
              ext: { v: 0 },
              seqLedger: header.ledgerSeq,
              seqTime: header.scpValue.closeTime,
            },
          },
        },
      },
    },
  });
}
/** Native Classic creation sponsors the two account-entry reserve units. */
function sponsoredAccountSetup(
  owner: Keypair,
  sponsor: Keypair,
): xdr.Operation[] {
  assert(owner.publicKey() !== sponsor.publicKey());
  return [
    new xdr.Operation({
      sourceAccount: muxed(sponsor),
      body: xdr.OperationBody.beginSponsoringFutureReserves(
        new xdr.BeginSponsoringFutureReservesOp({
          sponsoredId: owner.xdrAccountId(),
        }),
      ),
    }),
    new xdr.Operation({
      sourceAccount: null,
      body: xdr.OperationBody.createAccount(
        new xdr.CreateAccountOp({
          destination: owner.xdrAccountId(),
          startingBalance: 10_000_000_000n,
        }),
      ),
    }),
    new xdr.Operation({
      sourceAccount: muxed(owner),
      body: xdr.OperationBody.endSponsoringFutureReserves(),
    }),
  ];
}
/** Actual sponsored preauth creation; master disabling follows sponsorship completion. */
function sponsoredSignerSetup(
  assignments: { account: Keypair; key: xdr.SignerKey }[],
  sponsor: Keypair,
  secondSponsor?: Keypair,
): xdr.Operation[] {
  assert(assignments.length === 1 || assignments.length === 2);
  const owner = assignments[0].account;
  assert(assignments.every((a) => a.account.publicKey() === owner.publicKey()));
  assert(owner.publicKey() !== sponsor.publicKey());
  if (secondSponsor) {
    assertEquals(assignments.length, 2);
    assert(secondSponsor.publicKey() !== owner.publicKey());
    assert(secondSponsor.publicKey() !== sponsor.publicKey());
    return [
      ...sponsoredSignerSetup([assignments[0]], sponsor).slice(0, -1),
      ...sponsoredSignerSetup([assignments[1]], secondSponsor).slice(0, -1),
      options(owner, null),
    ];
  }
  return [
    new xdr.Operation({
      sourceAccount: muxed(sponsor),
      body: xdr.OperationBody.beginSponsoringFutureReserves(
        new xdr.BeginSponsoringFutureReservesOp({
          sponsoredId: owner.xdrAccountId(),
        }),
      ),
    }),
    ...assignments.map((a) => options(a.account, a.key)),
    new xdr.Operation({
      sourceAccount: muxed(owner),
      body: xdr.OperationBody.endSponsoringFutureReserves(),
    }),
    options(owner, null),
  ];
}
/** Isolated multi-owner setup: each owner has its own external sponsor and one matching key. */
function distinctSponsoredSignerSetup(
  assignments: { account: Keypair; key: xdr.SignerKey }[],
  sponsors: Keypair[],
): xdr.Operation[] {
  assert(assignments.length === 2 || assignments.length === 3);
  assertEquals(sponsors.length, assignments.length);
  const owners = assignments.map((a) => a.account.publicKey());
  assertEquals(new Set(owners).size, owners.length);
  assertEquals(
    new Set(sponsors.map((a) => a.publicKey())).size,
    sponsors.length,
  );
  assert(sponsors.every((a) => !owners.includes(a.publicKey())));
  return assignments.flatMap((assignment, index) =>
    sponsoredSignerSetup([assignment], sponsors[index])
  );
}
/** Real Classic setup creates the native liabilities; no imported counter edits. */
function liabilitySetup(
  source: Keypair,
  issuer: Keypair,
  kind: "buying" | "selling",
): xdr.Operation[] {
  const asset = new Asset("COLIBRIL", issuer.publicKey());
  return [
    Operation.changeTrust({
      asset,
      limit: "1000",
      source: source.publicKey(),
    }),
    Operation.payment({
      destination: source.publicKey(),
      asset,
      amount: "0.0001000",
      source: issuer.publicKey(),
    }),
    Operation.manageSellOffer({
      selling: kind === "selling" ? Asset.native() : asset,
      buying: kind === "buying" ? Asset.native() : asset,
      amount: "0.0000500",
      price: "1",
      source: source.publicKey(),
    }),
  ];
}
if (Deno.args[1] === "preflight") {
  for (const c of cases) {
    const a = identity(81),
      b = c.ordinary || c.role === "same" ? a : identity(82);
    const input = original(c, a, b, identity(83), 42n);
    assertEquals(
      xdr.TransactionEnvelope.fromXDR(input.envelope.toXDR()).toXDR(),
      input.envelope.toXDR(),
    );
    assert(
      c.rich || (c.accountSponsored && !c.combinedState) ||
        (c.liability && c.mechanism === "ed25519")
        ? input.assignments.length === 0
        : input.assignments.length > 0,
    );
    if (
      c.rich || (c.accountSponsored && !c.combinedState) ||
      (c.liability && c.mechanism === "ed25519")
    ) {
      const envelope = input.envelope;
      assert(
        envelope.type === "envelopeTypeTx" ||
          envelope.type === "envelopeTypeTxFeeBump",
      );
      const inner = envelope.type === "envelopeTypeTx"
        ? envelope.value
        : envelope.value.tx.innerTx.value;
      assertEquals(inner.signatures.length, c.role === "actor" ? 2 : 1);
      assert(
        a.verify(
          domain(inner.tx, false),
          inner.signatures[0].signature,
        ),
      );
      if (c.role === "actor") {
        assert(
          identity(83).verify(
            domain(inner.tx, false),
            inner.signatures[1].signature,
          ),
        );
      }
      if (config.caseSet === "liability-roles" || c.accountSponsored) {
        assert(envelope.type === "envelopeTypeTxFeeBump");
        assertEquals(envelope.value.tx.fee, allowance + 200n);
        assert(
          b.verify(
            domain(envelope.value.tx, true),
            envelope.value.signatures[0].signature,
          ),
        );
      } else assertEquals(envelope.type, "envelopeTypeTx");
      if (c.accountSponsored) {
        const owner = c.role === "outer"
          ? b
          : c.role === "actor"
          ? identity(83)
          : a;
        const setup = sponsoredAccountSetup(owner, identity(84));
        assertEquals(input.assignments.length, 0);
        assertEquals(setup.map((op) => op.body.type), [
          "beginSponsoringFutureReserves",
          "createAccount",
          "endSponsoringFutureReserves",
        ]);
        for (const op of setup) {
          assertEquals(xdr.Operation.fromXDR(op.toXDR()).toXDR(), op.toXDR());
        }
      }
      if (c.liability) {
        const owner = c.role === "outer"
          ? b
          : c.role === "actor"
          ? identity(83)
          : a;
        const issuer = liabilityRoleFamily ? identity(84) : identity(83);
        const setup = liabilitySetup(owner, issuer, c.liability);
        assertEquals(
          setup.map((operation) => operation.body.type),
          ["changeTrust", "payment", "manageSellOffer"],
        );
        for (const operation of setup) {
          assertEquals(
            xdr.Operation.fromXDR(operation.toXDR()).toXDR(),
            operation.toXDR(),
          );
        }
      }
    } else if (c.multipleOwners) {
      const envelope = input.envelope;
      assert(envelope.type === "envelopeTypeTxFeeBump");
      const inner = envelope.value.tx.innerTx.value;
      assertEquals(inner.signatures.length, 0);
      assertEquals(envelope.value.signatures.length, 0);
      assertEquals(input.assignments.length, c.externalSponsors);
      for (const assignment of input.assignments) {
        const digest = assignment.account.publicKey() === b.publicKey()
          ? domain(envelope.value.tx, true)
          : domain(inner.tx, false);
        assertEquals(
          assignment.key.toXDR(),
          xdr.SignerKey.signerKeyTypePreAuthTx(digest).toXDR(),
        );
      }
      const setup = distinctSponsoredSignerSetup(
        input.assignments,
        [identity(84), identity(85), identity(86)].slice(0, c.externalSponsors),
      );
      assertEquals(setup.length, input.assignments.length * 4);
      for (let index = 0; index < input.assignments.length; index++) {
        assertEquals(
          setup.slice(index * 4, index * 4 + 4).map((op) => op.body.type),
          [
            "beginSponsoringFutureReserves",
            "setOptions",
            "endSponsoringFutureReserves",
            "setOptions",
          ],
        );
      }
      for (const op of setup) {
        assertEquals(xdr.Operation.fromXDR(op.toXDR()).toXDR(), op.toXDR());
      }
    } else if (
      config.caseSet === "liability-preauth" ||
      config.caseSet === "sponsored-preauth" ||
      config.caseSet === "multiple-sponsors" ||
      config.caseSet === "sponsor-role-aliases" || c.combinedState ||
      c.persistentFallback
    ) {
      const envelope = input.envelope;
      assert(envelope.type === "envelopeTypeTxFeeBump");
      const inner = envelope.value.tx.innerTx.value;
      const innerHash = domain(inner.tx, false);
      const outerHash = domain(envelope.value.tx, true);
      assertEquals(input.assignments.length, c.role === "same" ? 2 : 1);
      assertEquals(
        inner.signatures.length,
        c.role === "inner" || c.role === "same" ? 0 : 1,
      );
      assertEquals(
        envelope.value.signatures.length,
        c.role === "outer" || c.role === "same" ? 0 : 1,
      );
      for (const [index, assignment] of input.assignments.entries()) {
        const digest = c.role === "outer" || (c.role === "same" && index === 1)
          ? outerHash
          : innerHash;
        assertEquals(
          assignment.key.toXDR(),
          xdr.SignerKey.signerKeyTypePreAuthTx(digest).toXDR(),
        );
      }
      if (inner.signatures.length) {
        assert(a.verify(innerHash, inner.signatures[0].signature));
      }
      if (envelope.value.signatures.length) {
        assert(b.verify(outerHash, envelope.value.signatures[0].signature));
      }
      const owner = c.role === "outer"
        ? b
        : c.role === "actor"
        ? identity(83)
        : a;
      if (c.liability) {
        const setup = liabilitySetup(owner, identity(84), c.liability);
        assertEquals(setup.map((op) => op.body.type), [
          "changeTrust",
          "payment",
          "manageSellOffer",
        ]);
        if (c.combinedState) {
          assertEquals(c.role, "same");
          assert(c.accountSponsored && c.sponsoredPreauth);
          const creation = sponsoredAccountSetup(owner, identity(84));
          const keys = sponsoredSignerSetup(input.assignments, identity(85));
          assertEquals(creation.map((op) => op.body.type), [
            "beginSponsoringFutureReserves",
            "createAccount",
            "endSponsoringFutureReserves",
          ]);
          assertEquals(keys.map((op) => op.body.type), [
            "beginSponsoringFutureReserves",
            "setOptions",
            "setOptions",
            "endSponsoringFutureReserves",
            "setOptions",
          ]);
          for (const op of [...creation, ...setup, ...keys]) {
            assertEquals(xdr.Operation.fromXDR(op.toXDR()).toXDR(), op.toXDR());
          }
        }
      } else {
        const setup = sponsoredSignerSetup(
          input.assignments,
          c.signerSponsorRole === "inner"
            ? a
            : c.signerSponsorRole === "outer"
            ? b
            : identity(84),
          c.externalSponsors === 2 ? identity(85) : undefined,
        );
        assertEquals(
          setup.length,
          c.externalSponsors === 2 ? 7 : input.assignments.length + 3,
        );
        assertEquals(setup[0].body.type, "beginSponsoringFutureReserves");
        assertEquals(setup.at(-2)!.body.type, "endSponsoringFutureReserves");
        assertEquals(setup.at(-1)!.body.type, "setOptions");
        for (const op of setup) {
          assertEquals(xdr.Operation.fromXDR(op.toXDR()).toXDR(), op.toXDR());
        }
      }
      if (c.persistentFallback) {
        assertEquals(c.role, "same");
        assertEquals(inner.signatures.length, 0);
        assertEquals(envelope.value.signatures.length, 0);
        const later = persistentFollowup(c, a, b, identity(83), 43n);
        assert(later.type === "envelopeTypeTxFeeBump");
        assertEquals(later.value.tx.feeSource.toXDR(), muxed(b).toXDR());
        const nextInner = later.value.tx.innerTx.value;
        assertEquals(nextInner.tx.sourceAccount.toXDR(), muxed(a).toXDR());
        assertEquals(nextInner.tx.seqNum, 44n);
        assertEquals(nextInner.signatures.length, 1);
        assertEquals(later.value.signatures.length, 1);
        assert(
          identity(241).verify(
            domain(nextInner.tx, false),
            nextInner.signatures[0].signature,
          ),
        );
        assert(
          identity(241).verify(
            domain(later.value.tx, true),
            later.value.signatures[0].signature,
          ),
        );
        assert(
          !a.verify(
            domain(nextInner.tx, false),
            nextInner.signatures[0].signature,
          ),
        );
        assertEquals(
          xdr.TransactionEnvelope.fromXDR(later.toXDR()).toXDR(),
          later.toXDR(),
        );
      }
      const authSetup = input.assignments.map((v) => options(v.account, v.key));
      assertEquals(authSetup.length, c.role === "same" ? 2 : 1);
    } else if (c.ordinary) {
      assert(input.envelope.type === "envelopeTypeTx");
      const body = input.envelope.value;
      assertEquals(body.tx.fee, Number(allowance + 100n));
      assertEquals(body.signatures.length, c.role === "actor" ? 1 : 0);
      assertEquals(input.assignments.length, 1);
      assertEquals(input.assignments[0].account.publicKey(), a.publicKey());
      assertEquals(input.assignments[0].key.type, "signerKeyTypePreAuthTx");
      if (c.role === "actor") {
        assert(
          identity(83).verify(
            domain(body.tx, false),
            body.signatures[0].signature,
          ),
        );
      }
    }
  }
  if (config.clockOracle) {
    const rows = (await Deno.readTextFile(config.clockOracle)).trim().split(
      "\n",
    ).map((line) =>
      JSON.parse(line) as {
        name: string;
        addresses: string[];
        envelopeXdr: string;
        closedHeaderXdr: string;
        accountsBefore: string[];
        accountsAfter: string[];
      }
    );
    assertEquals(rows.length, 3);
    const initialExtensions = new Set<string>();
    for (const row of rows) {
      const envelope = xdr.TransactionEnvelope.fromXDR(
        row.envelopeXdr,
        "base64",
      );
      assert(envelope.type === "envelopeTypeTxFeeBump");
      assertEquals(
        envelope.value.tx.innerTx.value.tx.sourceAccount.toXDR(),
        muxed(Keypair.fromPublicKey(row.addresses[0])).toXDR(),
      );
      const header = xdr.LedgerHeader.fromXDR(row.closedHeaderXdr, "base64");
      for (let n = 0; n < row.addresses.length; n++) {
        const before = xdr.LedgerEntry.fromXDR(row.accountsBefore[n], "base64");
        const after = xdr.LedgerEntry.fromXDR(row.accountsAfter[n], "base64");
        assert(before.data.type === "account" && after.data.type === "account");
        assertEquals(after.ext.toXDR(), before.ext.toXDR(), row.name);
        const expected = n === 0
          ? expectedSequenceExtension(before.data.value, header)
          : before.data.value.ext;
        assertEquals(after.data.value.ext.toXDR(), expected.toXDR(), row.name);
        if (n === 0) initialExtensions.add(before.data.value.ext.type);
      }
    }
    assertEquals([...initialExtensions].sort(), ["v0", "v1"]);
    console.log(
      JSON.stringify({
        status: "PASS_RETAINED_NATIVE_CLOCK_ORACLE",
        rawCases: 3,
        sourceInitialExtensions: [...initialExtensions].sort(),
        newCoreProcessStarted: false,
      }),
    );
  }
  console.log(
    JSON.stringify({
      status: "PASS_ALL_ORIGINAL_INPUTS_CONSTRUCTED",
      expectedCases,
      caseSet: config.caseSet ?? "wrapped",
      nativeProcessStarted: false,
    }),
  );
  Deno.exit(0);
}
async function configuration(core: CoreEnv, env: Env) {
  const names = [
    xdr.ConfigSettingId.configSettingContractMaxSizeBytes,
    xdr.ConfigSettingId.configSettingContractComputeV0,
    xdr.ConfigSettingId.configSettingContractLedgerCostV0,
    xdr.ConfigSettingId.configSettingContractLedgerCostExtV0,
    xdr.ConfigSettingId.configSettingContractHistoricalDataV0,
    xdr.ConfigSettingId.configSettingContractEventsV0,
    xdr.ConfigSettingId.configSettingContractBandwidthV0,
    xdr.ConfigSettingId.configSettingStateArchival,
    xdr.ConfigSettingId.configSettingContractCostParamsCpuInstructions,
    xdr.ConfigSettingId.configSettingContractCostParamsMemoryBytes,
    xdr.ConfigSettingId.configSettingLiveSorobanStateSizeWindow,
    xdr.ConfigSettingId.configSettingContractDataKeySizeBytes,
    xdr.ConfigSettingId.configSettingContractDataEntrySizeBytes,
    xdr.ConfigSettingId.configSettingContractExecutionLanes,
    xdr.ConfigSettingId.configSettingContractParallelComputeV0,
  ];
  const captured = await core.readLedgerEntries(
    names.map((configSettingId) =>
      xdr.LedgerKey.configSetting(
        new xdr.LedgerKeyConfigSetting({ configSettingId }),
      )
    ),
  );
  const entries = captured.entries.map((entry) => {
    assert(entry?.data.type === "configSetting");
    return entry;
  });
  const settings = entries.map((entry) => {
    assert(entry.data.type === "configSetting");
    return entry.data.value;
  });
  const lanes = settings.find((entry) =>
    entry.type === "configSettingContractExecutionLanes"
  );
  const compute = settings.find((entry) =>
    entry.type === "configSettingContractComputeV0"
  );
  const ledger = settings.find((entry) =>
    entry.type === "configSettingContractLedgerCostV0"
  );
  const maximumCode = settings.find((entry) =>
    entry.type === "configSettingContractMaxSizeBytes"
  );
  assert(
    lanes?.type === "configSettingContractExecutionLanes" &&
      lanes.value.ledgerMaxTxCount >= 2,
    "The fixture ledger must fit the actual two-unit wrapper before submission",
  );
  assert(
    compute?.type === "configSettingContractComputeV0" &&
      compute.value.txMaxInstructions >= 25_000_000n,
  );
  assert(
    ledger?.type === "configSettingContractLedgerCostV0" &&
      ledger.value.txMaxDiskReadBytes >= 8192 &&
      ledger.value.txMaxWriteBytes >= 8192,
  );
  assert(
    maximumCode?.type === "configSettingContractMaxSizeBytes" &&
      maximumCode.value >= guest.length,
  );
  assert(
    guest.length + 1024 <= 8192,
    "The declared successful upload has room for complete code-entry overhead",
  );
  await env.testing.network.loadConfiguration({
    configSettingEntries: entries.map((entry) => {
      assert(entry.data.type === "configSetting");
      return entry.data.value;
    }),
    ledgerEntries: entries,
    provenance: {
      label: "Original Core Soroban fee-bump application",
      ledger: captured.ledger.sequence,
    },
  });
  return entries;
}

const rows: Record<string, unknown>[] = [];
const { describe, it, afterAll } = recordColibriTests(import.meta.url);
describe(`Actual Core${config.protocol} Soroban signer application lifecycle`, () => {
  afterAll(async () => {
    await Deno.writeTextFile(
      config.outputPath,
      JSON.stringify(
        {
          status: rows.length === cases.length
            ? config.caseSet === "post-removal-followup"
              ? "CORE1_POST_REMOVAL_FOLLOWUP_CASE_TWO_APPLICATIONS_REFERENCE_ONLY"
              : config.caseSet === "combined-account-state"
              ? "CORE4_COMBINED_ACCOUNT_STATE_WITNESSES_REFERENCE_ONLY"
              : config.caseSet === "multi-owner-sponsors"
              ? "CORE4_MULTI_OWNER_SPONSOR_WITNESSES_REFERENCE_ONLY"
              : config.caseSet === "sponsor-role-aliases"
              ? "CORE8_SPONSOR_ROLE_ALIAS_WITNESSES_REFERENCE_ONLY"
              : config.caseSet === "multiple-sponsors"
              ? "CORE2_MULTIPLE_EXTERNAL_SPONSOR_WITNESSES_REFERENCE_ONLY"
              : config.caseSet === "account-sponsorship"
              ? "CORE8_SPONSORED_ACCOUNT_ENTRIES_WITH_PORTABLE_APPLICATION_REDS"
              : config.caseSet === "sponsored-preauth"
              ? "CORE8_SPONSORED_PREAUTH_WITH_PORTABLE_APPLICATION_REDS"
              : config.caseSet === "liability-preauth"
              ? "CORE16_LIABILITY_PREAUTH_WITH_PORTABLE_GUARD_REDS"
              : config.caseSet === "liability-roles"
              ? rows.every((r) => r.portableCompared === true)
                ? "CORE16_LIABILITY_ROLES_WITH_PUBLIC_DIRECT_COMPARISONS"
                : "INCOMPLETE"
              : config.caseSet === "persistent-liabilities"
              ? "CORE4_PERSISTENT_LIABILITIES_WITH_PORTABLE_GUARD_REDS"
              : config.caseSet === "persistent-sponsorship"
              ? "CORE4_PERSISTENT_SPONSORSHIP_WITH_PORTABLE_GUARD_REDS"
              : config.caseSet === "ordinary-preauth"
              ? "CORE6_ORDINARY_PREAUTH_AND_PUBLIC_DIRECT_COMPARISONS"
              : "CORE12_EXECUTION_WITNESSES_WITH_PUBLIC_GUARD_REDS"
            : "INCOMPLETE",
          protocol: config.protocol,
          referenceOnly: config.referenceOnly === true,
          coreRevision: config.options.manifest.provenance?.revision,
          coreBinarySha256: config.options.manifest.sha256,
          networkPassphrase: network,
          networkIdHex: hex(hash(network)),
          testingHighLimits: true,
          acceptedPortableApplicationComparisons:
            config.caseSet === "ordinary-preauth" ||
              config.caseSet === "liability-roles"
              ? rows.filter((r) => r.portableCompared === true).length
              : 0,
          cases: rows,
        },
        null,
        2,
      ) + "\n",
    );
  });
  it("captures actual success and included failure cleanup for inner, outer and operation roles plus persistent signer controls", async () => {
    const env = await Env.create({
      profile,
      networkPassphrase: network,
      enforceTimeout: false,
    });
    let core: CoreEnv | undefined;
    try {
      core = await CoreEnv.create({
        ...config.options,
        networkPassphrase: network,
        testingHighLimits: true,
        emitClassicEvents: true,
      });
      await core.upgrade({ baseReserve: 5_000_000 });
      await core.close(BigInt(core.latest().closeTime) + 1n);
      for (const [index, c] of cases.entries()) {
        const source = identity(40 + index * 3),
          payer = c.ordinary || c.role === "same"
            ? source
            : identity(41 + index * 3),
          actor = identity(42 + index * 3),
          issuer =
            liabilityRoleFamily || c.sponsoredPreauth || c.accountSponsored
              ? identity(200 + index)
              : actor;
        const combinedKeySponsor = c.combinedState
          ? identity(224 + index)
          : undefined;
        const externalSponsorAccounts = c.multipleOwners
          ? [
            issuer,
            identity(224 + index),
            ...(c.externalSponsors === 3 ? [identity(232 + index)] : []),
          ]
          : [];
        const actors = [
          ...new Map(
            [
              source,
              payer,
              ...((c.role === "actor" && !c.missingActor) || c.rich ||
                  (!c.multipleOwners && c.externalSponsors === 2) ||
                  (c.liability && !liabilityRoleFamily)
                ? [actor]
                : []),
              ...(liabilityRoleFamily ||
                  (c.sponsoredPreauth && !c.signerSponsorRole) ||
                  c.accountSponsored
                ? [issuer]
                : []),
              ...externalSponsorAccounts,
              ...(combinedKeySponsor ? [combinedKeySponsor] : []),
            ].map(
              (a) => [a.publicKey(), a],
            ),
          ).values(),
        ];
        const entryOwner = c.role === "outer"
          ? payer
          : c.role === "actor"
          ? actor
          : source;
        for (const a of actors) {
          if (!c.accountSponsored || a.publicKey() !== entryOwner.publicKey()) {
            await core.createAccount(a, "1000");
          }
        }
        if (c.accountSponsored) {
          const creation = core.build(
            core.root,
            sponsoredAccountSetup(entryOwner, issuer),
          );
          creation.sign(issuer, entryOwner);
          const admitted = await core.submit(creation);
          assertEquals(admitted.status, "PENDING", c.name);
          await core.close(BigInt(core.latest().closeTime) + 1n);
          assertEquals(
            core.transaction(admitted.hash).status,
            "SUCCESS",
            c.name,
          );
        }
        const signerSponsor = combinedKeySponsor ??
          (c.signerSponsorRole === "inner"
            ? source
            : c.signerSponsorRole === "outer"
            ? payer
            : issuer);
        const sourceEntry =
          (await core.readLedgerEntries([accountKey(source)])).entries[0];
        assert(sourceEntry?.data.type === "account");
        const input = original(
          c,
          source,
          payer,
          actor,
          sourceEntry.data.value.seqNum,
        );
        const distinct = [
          ...new Map(
            input.assignments.map((a) => [a.account.publicKey(), a.account]),
          ).values(),
        ];
        const richOwner = c.rich === "sponsored-signer" ? source : actor;
        const richSponsor = c.rich === "sponsored-signer" ? actor : source;
        const liabilityAccount = c.role === "outer"
          ? payer
          : c.role === "actor"
          ? actor
          : source;
        const authSetup = [
          ...input.assignments.map((a) => options(a.account, a.key)),
          ...distinct.map((a) => options(a, null)),
        ];
        const setupOperations = c.persistentFallback
          ? [
            options(
              source,
              xdr.SignerKey.signerKeyTypeEd25519(identity(241).rawPublicKey()),
            ),
            ...sponsoredSignerSetup(input.assignments, signerSponsor),
          ]
          : c.combinedState
          ? [
            ...liabilitySetup(liabilityAccount, issuer, c.liability!),
            ...sponsoredSignerSetup(input.assignments, signerSponsor),
          ]
          : c.multipleOwners
          ? distinctSponsoredSignerSetup(
            input.assignments,
            externalSponsorAccounts,
          )
          : c.sponsoredPreauth
          ? sponsoredSignerSetup(
            input.assignments,
            signerSponsor,
            c.externalSponsors === 2 ? actor : undefined,
          )
          : c.liability
          ? [
            ...liabilitySetup(liabilityAccount, issuer, c.liability),
            ...(c.mechanism === "preauth" ? authSetup : []),
          ]
          : c.rich
          ? [
            new xdr.Operation({
              sourceAccount: muxed(richSponsor),
              body: xdr.OperationBody.beginSponsoringFutureReserves(
                new xdr.BeginSponsoringFutureReservesOp({
                  sponsoredId: richOwner.xdrAccountId(),
                }),
              ),
            }),
            options(
              richOwner,
              xdr.SignerKey.signerKeyTypeEd25519(identity(241).rawPublicKey()),
            ),
            new xdr.Operation({
              sourceAccount: muxed(richOwner),
              body: xdr.OperationBody.endSponsoringFutureReserves(),
            }),
          ]
          : authSetup;
        if (setupOperations.length > 0) {
          const setup = core.build(core.root, setupOperations);
          setup.sign(
            ...(c.combinedState
              ? [liabilityAccount, issuer, signerSponsor]
              : c.multipleOwners
              ? [...distinct, ...externalSponsorAccounts]
              : c.sponsoredPreauth
              ? [
                input.assignments[0].account,
                signerSponsor,
                ...(c.externalSponsors === 2 ? [actor] : []),
              ]
              : c.liability
              ? [liabilityAccount, issuer]
              : c.rich
              ? [source, actor]
              : distinct),
          );
          const configured = await core.submit(setup);
          assertEquals(configured.status, "PENDING");
          await core.close(BigInt(core.latest().closeTime) + 1n);
          assertEquals(
            core.transaction(configured.hash).status,
            "SUCCESS",
            c.name,
          );
        }
        const before =
          (await core.readLedgerEntries(actors.map(accountKey))).entries;
        assert(before.every((e) => e?.data.type === "account"));
        if (c.accountSponsored) {
          const owner = before[
            actors.findIndex((a) => a.publicKey() === entryOwner.publicKey())
          ];
          const sponsor = before[
            actors.findIndex((a) => a.publicKey() === issuer.publicKey())
          ];
          assert(
            owner?.data.type === "account" && sponsor?.data.type === "account",
          );
          assert(owner.ext.type === "v1");
          assertEquals(
            owner.ext.value.sponsoringId?.toXDR(),
            issuer.xdrAccountId().toXDR(),
          );
          const owned = owner.data.value.ext,
            sponsoring = sponsor.data.value.ext;
          assert(owned.type === "v1" && owned.value.ext.type === "v2");
          assert(
            sponsoring.type === "v1" && sponsoring.value.ext.type === "v2",
          );
          const keys = c.combinedState ? input.assignments.length : 0;
          assertEquals(owned.value.ext.value.numSponsored, 2 + keys);
          assertEquals(sponsoring.value.ext.value.numSponsoring, 2);
          assertEquals(owner.data.value.signers.length, keys);
          assertEquals(
            owner.data.value.numSubEntries,
            c.combinedState ? 2 + keys : 0,
          );
        }
        if (c.rich) {
          const ownerIndex = actors.findIndex((a) =>
            a.publicKey() === richOwner.publicKey()
          );
          const sponsorIndex = actors.findIndex((a) =>
            a.publicKey() === richSponsor.publicKey()
          );
          const owner = before[ownerIndex], sponsor = before[sponsorIndex];
          assert(
            owner?.data.type === "account" && sponsor?.data.type === "account",
          );
          assertEquals(owner.data.value.signers.length, 1);
          assertEquals(owner.data.value.numSubEntries, 1);
          const owned = owner.data.value.ext,
            sponsoring = sponsor.data.value.ext;
          assert(owned.type === "v1" && owned.value.ext.type === "v2");
          assert(
            sponsoring.type === "v1" && sponsoring.value.ext.type === "v2",
          );
          assertEquals(owned.value.ext.value.numSponsored, 1);
          assertEquals(sponsoring.value.ext.value.numSponsoring, 1);
          assertEquals(
            owned.value.ext.value.signerSponsoringIDs[0]?.toXDR(),
            richSponsor.xdrAccountId().toXDR(),
          );
        }
        if (c.multipleOwners) {
          for (const [index, assignment] of input.assignments.entries()) {
            const owner = before[
              actors.findIndex((a) =>
                a.publicKey() === assignment.account.publicKey()
              )
            ];
            const sponsor = before[
              actors.findIndex((a) =>
                a.publicKey() === externalSponsorAccounts[index].publicKey()
              )
            ];
            assert(
              owner?.data.type === "account" &&
                sponsor?.data.type === "account",
            );
            const owned = owner.data.value.ext,
              sponsoring = sponsor.data.value.ext;
            assert(owned.type === "v1" && owned.value.ext.type === "v2");
            assert(
              sponsoring.type === "v1" && sponsoring.value.ext.type === "v2",
            );
            assertEquals(owner.data.value.thresholds.toXDR()[0], 0);
            assertEquals(owner.data.value.signers.length, 1);
            assertEquals(
              owner.data.value.signers[0].key.toXDR(),
              assignment.key.toXDR(),
            );
            assertEquals(owner.data.value.numSubEntries, 1);
            assertEquals(owned.value.ext.value.numSponsored, 1);
            assertEquals(
              owned.value.ext.value.signerSponsoringIDs[0]?.toXDR(),
              externalSponsorAccounts[index].xdrAccountId().toXDR(),
            );
            assertEquals(sponsoring.value.ext.value.numSponsoring, 1);
          }
        } else if (c.sponsoredPreauth) {
          const ownerIndex = actors.findIndex((a) =>
            a.publicKey() === input.assignments[0].account.publicKey()
          );
          const sponsorIndex = actors.findIndex((a) =>
            a.publicKey() === signerSponsor.publicKey()
          );
          const owner = before[ownerIndex], sponsor = before[sponsorIndex];
          assert(
            owner?.data.type === "account" && sponsor?.data.type === "account",
          );
          const ownerExt = owner.data.value.ext,
            sponsorExt = sponsor.data.value.ext;
          assert(ownerExt.type === "v1" && ownerExt.value.ext.type === "v2");
          assert(
            sponsorExt.type === "v1" && sponsorExt.value.ext.type === "v2",
          );
          assertEquals(
            owner.data.value.signers.length,
            input.assignments.length + (c.persistentFallback ? 1 : 0),
          );
          assertEquals(
            owner.data.value.numSubEntries,
            input.assignments.length + (c.combinedState ? 2 : 0) +
              (c.persistentFallback ? 1 : 0),
          );
          assertEquals(
            ownerExt.value.ext.value.numSponsored,
            input.assignments.length + (c.combinedState ? 2 : 0),
          );
          assertEquals(
            sponsorExt.value.ext.value.numSponsoring,
            c.externalSponsors === 2 ? 1 : input.assignments.length,
          );
          for (const [n, assignment] of input.assignments.entries()) {
            const index = owner.data.value.signers.findIndex((signer) =>
              hex(signer.key.toXDR()) === hex(assignment.key.toXDR())
            );
            assert(index >= 0);
            const expected = c.externalSponsors === 2 && n === 1
              ? actor
              : signerSponsor;
            assertEquals(
              ownerExt.value.ext.value.signerSponsoringIDs[index]?.toXDR(),
              expected.xdrAccountId().toXDR(),
            );
          }
          if (c.externalSponsors === 2) {
            const second = before[
              actors.findIndex((account) =>
                account.publicKey() === actor.publicKey()
              )
            ];
            assert(second?.data.type === "account");
            const ext = second.data.value.ext;
            assert(ext.type === "v1" && ext.value.ext.type === "v2");
            assertEquals(ext.value.ext.value.numSponsoring, 1);
          }
        }
        if (c.liability) {
          const index = actors.findIndex((a) =>
            a.publicKey() === liabilityAccount.publicKey()
          );
          assert(index >= 0);
          const account = before[index];
          assert(account?.data.type === "account");
          const signerCount = input.assignments.filter((a) =>
            a.account.publicKey() === liabilityAccount.publicKey()
          ).length;
          assertEquals(account.data.value.numSubEntries, 2 + signerCount);
          assertEquals(account.data.value.signers.length, signerCount);
          const ext = account.data.value.ext;
          assert(ext.type === "v1");
          assertEquals(ext.value.liabilities[c.liability], 500n);
          assertEquals(
            ext.value
              .liabilities[c.liability === "buying" ? "selling" : "buying"],
            0n,
          );
        }
        const header = xdr.LedgerHeader.fromXDR(
          core.latest().headerXdr,
          "base64",
        );
        await env.reset();
        await env.testing.ledger.set({
          sequence: header.ledgerSeq,
          timestamp: header.scpValue.closeTime,
        });
        await env.testing.network.configure({
          base_fee: BigInt(header.baseFee),
          base_reserve: BigInt(header.baseReserve),
        });
        const settings = await configuration(core, env);
        for (const entry of before) {
          assert(entry);
          await env.accounts.import(entry);
        }
        const saved = await env.snapshots.capture();
        if (
          !c.rich && !c.liability && !c.sponsoredPreauth && !c.accountSponsored
        ) {
          const admission = await env.transactions.validate(
            input.envelope,
            "admission",
          );
          assertEquals(admission.accepted, true, c.name);
          assertEquals((await env.snapshots.capture()).bytes, saved.bytes);
        }
        const admissionBefore = config.caseSet === "ordinary-preauth"
          ? await core.readLedgerEntries(actors.map(accountKey))
          : undefined;
        const submitted = await core.submit(input.envelope.toXDR("base64"));
        assertEquals(submitted.status, "PENDING", c.name);
        if (admissionBefore) {
          // These are fresh native queries at the held ledger, before any close.
          // A pending preauth proof must not consume a signer, fee or sequence.
          const admissionAfter = await core.readLedgerEntries(
            actors.map(accountKey),
          );
          const beforeXdr = admissionBefore.entries.map((entry) =>
            entry?.toXDR("base64") ?? null
          );
          const afterXdr = admissionAfter.entries.map((entry) =>
            entry?.toXDR("base64") ?? null
          );
          await Deno.writeTextFile(
            config.outputPath + ".admission-purity.jsonl",
            JSON.stringify({
              protocol: config.protocol,
              name: c.name,
              envelopeSha256: hex(hash(input.envelope.toXDR())),
              status: submitted.status,
              beforeLedger: admissionBefore.ledger,
              afterLedger: admissionAfter.ledger,
              before: beforeXdr,
              after: afterXdr,
            }) + "\n",
            { append: true },
          );
          assertEquals(admissionAfter.ledger, admissionBefore.ledger, c.name);
          assertEquals(afterXdr, beforeXdr, c.name);
        }
        const closed = await core.close(BigInt(core.latest().closeTime) + 1n);
        const processed =
          xdr.LedgerCloseMeta.fromXDR(closed.metadataXdr, "base64").value
            .txProcessing;
        assertEquals(processed.length, 1, c.name);
        const actual = core.transaction(submitted.hash);
        assert(actual.status !== "NOT_FOUND");
        assertEquals(
          actual.status,
          c.failure || c.missingActor ? "FAILED" : "SUCCESS",
          c.name,
        );
        assertEquals(actual.envelopeXdr, input.envelope.toXDR("base64"));
        const result = xdr.TransactionResult.fromXDR(
          actual.resultXdr,
          "base64",
        );
        assertEquals(
          result.result.type,
          c.ordinary
            ? c.failure || c.missingActor ? "txFailed" : "txSuccess"
            : c.failure
            ? "txFeeBumpInnerFailed"
            : "txFeeBumpInnerSuccess",
          c.name,
        );
        const after =
          (await core.readLedgerEntries(actors.map(accountKey))).entries;
        if (
          c.accountSponsored || c.externalSponsors === 2 ||
          c.signerSponsorRole || c.multipleOwners || c.persistentFallback
        ) {
          // Preserve the native oracle outcome before any fixture invariant can fail.
          await Deno.writeTextFile(
            config.outputPath + ".raw.jsonl",
            JSON.stringify({
              protocol: config.protocol,
              name: c.name,
              definition: c,
              envelopeXdr: input.envelope.toXDR("base64"),
              admissionHeaderXdr: header.toXDR("base64"),
              closedHeaderXdr: closed.headerXdr,
              configurationLedgerEntries: settings.map((entry) =>
                entry.toXDR("base64")
              ),
              addresses: actors.map((account) => account.publicKey()),
              accountsBefore: before.map((entry) =>
                entry?.toXDR("base64") ?? null
              ),
              accountsAfter: after.map((entry) =>
                entry?.toXDR("base64") ?? null
              ),
              resultXdr: actual.resultXdr,
              resultMetaXdr: actual.resultMetaXdr,
              feeProcessingXdrs: processed[0].feeProcessing.map((entry) =>
                entry.toXDR("base64")
              ),
            }) + "\n",
            { append: true },
          );
        }
        for (let k = 0; k < actors.length; k++) {
          const old = before[k], next = after[k];
          assert(old?.data.type === "account" && next?.data.type === "account");
          const count = input.assignments.filter((a) =>
            a.account.publicKey() === actors[k].publicKey()
          ).length;
          assertEquals(
            next.data.value.signers.length,
            old.data.value.signers.length -
              (c.mechanism === "preauth" ? count : 0),
            c.name,
          );
          assertEquals(
            next.data.value.numSubEntries,
            old.data.value.numSubEntries -
              (c.mechanism === "preauth" ? count : 0),
            c.name,
          );
          if (
            c.liability &&
            actors[k].publicKey() === liabilityAccount.publicKey()
          ) {
            const oldExt = old.data.value.ext, nextExt = next.data.value.ext;
            assert(oldExt.type === "v1" && nextExt.type === "v1");
            assertEquals(
              nextExt.value.liabilities,
              oldExt.value.liabilities,
              c.name,
            );
          }
          const releasedSponsoring = c.multipleOwners
            ? externalSponsorAccounts.filter((a) =>
              a.publicKey() === actors[k].publicKey()
            ).length
            : actors[k].publicKey() === signerSponsor.publicKey()
            ? c.externalSponsors === 2 ? 1 : input.assignments.length
            : c.externalSponsors === 2 &&
                actors[k].publicKey() === actor.publicKey()
            ? 1
            : 0;
          if (c.sponsoredPreauth && (count > 0 || releasedSponsoring > 0)) {
            const oldExt = old.data.value.ext, nextExt = next.data.value.ext;
            assert(oldExt.type === "v1" && oldExt.value.ext.type === "v2");
            assert(nextExt.type === "v1" && nextExt.value.ext.type === "v2");
            assertEquals(
              nextExt.value.ext.value.numSponsored,
              oldExt.value.ext.value.numSponsored - count,
              c.name,
            );
            assertEquals(
              nextExt.value.ext.value.numSponsoring,
              oldExt.value.ext.value.numSponsoring -
                releasedSponsoring,
              c.name,
            );
            assertEquals(
              nextExt.value.ext.value.signerSponsoringIDs.length,
              next.data.value.signers.length,
              c.name,
            );
          }
          if (c.accountSponsored) {
            assertEquals(next.ext.toXDR(), old.ext.toXDR(), c.name);
            const appliedHeader = xdr.LedgerHeader.fromXDR(
              closed.headerXdr,
              "base64",
            );
            let counterBase = old.data.value;
            if (c.combinedState) {
              const object = old.data.value.toXdrObject();
              assert(object.ext.v === 1 && object.ext.v1.ext.v === 2);
              const removed = new Set(
                input.assignments.filter((a) =>
                  a.account.publicKey() === actors[k].publicKey()
                ).map((a) =>
                  hex(a.key.toXDR())
                ),
              );
              const keep = old.data.value.signers.map((signer) =>
                !removed.has(hex(signer.key.toXDR()))
              );
              object.ext.v1.ext.v2.numSponsored -= count;
              object.ext.v1.ext.v2.numSponsoring -= releasedSponsoring;
              object.ext.v1.ext.v2.signerSponsoringIDs = object.ext.v1.ext.v2
                .signerSponsoringIDs.filter((_, index) => keep[index]);
              object.signers = object.signers.filter((_, index) => keep[index]);
              object.numSubEntries -= count;
              counterBase = xdr.AccountEntry.fromXdrObject(object);
            }
            const expected = actors[k].publicKey() === source.publicKey()
              ? expectedSequenceExtension(counterBase, appliedHeader)
              : counterBase.ext;
            if (c.combinedState) {
              assertEquals(
                next.data.value.thresholds.toXDR(),
                old.data.value.thresholds.toXDR(),
                c.name,
              );
              assertEquals(next.data.value.flags, old.data.value.flags, c.name);
              if (count > 0) {
                assertEquals(next.data.value.numSubEntries, 2, c.name);
                const ext = next.data.value.ext;
                assert(ext.type === "v1" && ext.value.ext.type === "v2");
                assertEquals(ext.value.ext.value.numSponsored, 2, c.name);
              }
            }
            assertEquals(next.data.value.ext.toXDR(), expected.toXDR(), c.name);
          }
          assertEquals(
            next.data.value.seqNum,
            old.data.value.seqNum +
              (actors[k].publicKey() === source.publicKey() ? 1n : 0n),
            c.name,
          );
          assertEquals(
            next.data.value.balance,
            old.data.value.balance -
              (actors[k].publicKey() === payer.publicKey()
                ? result.feeCharged
                : 0n),
            c.name,
          );
        }
        assert(
          (await core.readLedgerEntries([codeKey, ttlKey])).entries.every((e) =>
            e === null
          ),
          "Failed upload never commits code or TTL",
        );
        const row = {
          name: c.name,
          definition: c,
          envelopeXdr: input.envelope.toXDR("base64"),
          admissionHeaderXdr: header.toXDR("base64"),
          closedHeaderXdr: closed.headerXdr,
          configurationLedgerEntries: settings.map((e) => e.toXDR("base64")),
          addresses: actors.map((a) => a.publicKey()),
          sourceAddress: source.publicKey(),
          payerAddress: payer.publicKey(),
          actorAddress: c.role === "actor"
            ? actor.publicKey()
            : source.publicKey(),
          ...(c.combinedState
            ? {
              entrySponsorAddress: issuer.publicKey(),
              signerSponsorAddress: signerSponsor.publicKey(),
            }
            : {}),
          accountsBefore: before.map((e) => e!.toXDR("base64")),
          accountsAfter: after.map((e) => e!.toXDR("base64")),
          resultXdr: actual.resultXdr,
          resultMetaXdr: actual.resultMetaXdr,
          feeProcessingXdrs: processed[0].feeProcessing.map((e) =>
            e.toXDR("base64")
          ),
          storageKeys: c.failure
            ? [codeKey.toXDR("base64"), ttlKey.toXDR("base64")]
            : [],
          portableCompared: false,
        };
        if (c.persistentFallback) {
          const ownerIndex = actors.findIndex((a) =>
            a.publicKey() === source.publicKey()
          );
          const owner = after[ownerIndex];
          assert(owner?.data.type === "account");
          const fallback = identity(241);
          assertEquals(owner.data.value.thresholds.toXDR()[0], 0);
          assertEquals(owner.data.value.signers.length, 1);
          assertEquals(
            owner.data.value.signers[0].key.toXDR(),
            xdr.SignerKey.signerKeyTypeEd25519(fallback.rawPublicKey()).toXDR(),
          );
          assertEquals(owner.data.value.numSubEntries, 1);
          const ext = owner.data.value.ext;
          assert(ext.type === "v1" && ext.value.ext.type === "v2");
          assertEquals(ext.value.ext.value.numSponsored, 0);
          assertEquals(
            ext.value.ext.value.signerSponsoringIDs[0]?.toXDR(),
            undefined,
          );
          const duplicateSubmission = await core.submit(
            input.envelope.toXDR("base64"),
          );
          assert(
            duplicateSubmission.status !== "PENDING",
            "Committed target cannot execute twice",
          );
          const stable =
            (await core.readLedgerEntries(actors.map(accountKey))).entries;
          assertEquals(
            stable.map((e) => e?.toXDR()),
            after.map((e) => e?.toXDR()),
          );
          const followHeader = xdr.LedgerHeader.fromXDR(
            core.latest().headerXdr,
            "base64",
          );
          const next = persistentFollowup(
            c,
            source,
            payer,
            actor,
            owner.data.value.seqNum,
          );
          const followSettings = await configuration(core, env);
          assertEquals(
            followSettings.map((e) => e.toXDR()),
            settings.map((e) => e.toXDR()),
          );
          const accepted = await core.submit(next.toXDR("base64"));
          assertEquals(accepted.status, "PENDING");
          const nextClosed = await core.close(
            BigInt(core.latest().closeTime) + 1n,
          );
          const processing =
            xdr.LedgerCloseMeta.fromXDR(nextClosed.metadataXdr, "base64").value
              .txProcessing;
          assertEquals(processing.length, 1);
          const applied = core.transaction(accepted.hash);
          assert(applied.status !== "NOT_FOUND");
          const finalAccounts =
            (await core.readLedgerEntries(actors.map(accountKey))).entries;
          const followup = {
            name: "surviving-persistent-signer-valid-followup",
            definition: { mechanism: "ed25519", role: "same", failure: false },
            protocol: config.protocol,
            sourceAddress: source.publicKey(),
            payerAddress: payer.publicKey(),
            actorAddress: source.publicKey(),
            addresses: actors.map((a) => a.publicKey()),
            envelopeXdr: next.toXDR("base64"),
            admissionHeaderXdr: followHeader.toXDR("base64"),
            closedHeaderXdr: nextClosed.headerXdr,
            configurationLedgerEntries: followSettings.map((e) =>
              e.toXDR("base64")
            ),
            accountsBefore: after.map((e) => e!.toXDR("base64")),
            accountsAfter: finalAccounts.map((e) => e!.toXDR("base64")),
            resultXdr: applied.resultXdr,
            resultMetaXdr: applied.resultMetaXdr,
            feeProcessingXdrs: processing[0].feeProcessing.map((e) =>
              e.toXDR("base64")
            ),
            storageKeys: [],
            portableCompared: false,
          };
          await Deno.writeTextFile(
            config.outputPath + ".followup.raw.jsonl",
            JSON.stringify(followup) + "\n",
            { append: true },
          );
          assertEquals(applied.status, "SUCCESS");
          assertEquals(applied.envelopeXdr, next.toXDR("base64"));
          const nextResult = xdr.TransactionResult.fromXDR(
            applied.resultXdr,
            "base64",
          );
          assertEquals(nextResult.result.type, "txFeeBumpInnerSuccess");
          const finalHeader = xdr.LedgerHeader.fromXDR(
            nextClosed.headerXdr,
            "base64",
          );
          for (let index = 0; index < actors.length; index++) {
            const originalAccount = after[index],
              finalAccount = finalAccounts[index];
            assert(
              originalAccount?.data.type === "account" &&
                finalAccount?.data.type === "account",
            );
            const expected = originalAccount.toXdrObject();
            assert(expected.data.type === 0);
            if (index === ownerIndex) {
              expected.lastModifiedLedgerSeq = finalHeader.ledgerSeq;
              expected.data.account.balance -= nextResult.feeCharged;
              expected.data.account.seqNum += 1n;
              expected.data.account.ext = expectedSequenceExtension(
                originalAccount.data.value,
                finalHeader,
              ).toXdrObject();
            }
            assertEquals(
              finalAccount.toXDR(),
              xdr.LedgerEntry.fromXdrObject(expected).toXDR(),
            );
          }
          Object.assign(row, {
            fallbackSignerAddress: fallback.publicKey(),
            duplicateSubmission,
            followup,
          });
        }
        // Save actual Core evidence before portable assertions, including a
        // mismatch. Never lose an oracle witness or relabel it as parity.
        rows.push(row);
        await Deno.writeTextFile(
          config.outputPath + ".jsonl",
          JSON.stringify(row) + "\n",
          { append: true },
        );
        if (config.referenceOnly) continue;
        if (
          (c.rich || c.liability || c.sponsoredPreauth || c.accountSponsored) &&
          config.caseSet !== "liability-roles"
        ) {
          const appliedHeader = xdr.LedgerHeader.fromXDR(
            closed.headerXdr,
            "base64",
          );
          await env.testing.ledger.set({
            sequence: appliedHeader.ledgerSeq,
            timestamp: appliedHeader.scpValue.closeTime,
          });
          const beforeGuard = await env.snapshots.capture();
          if (
            config.caseSet === "liability-preauth" ||
            config.caseSet === "sponsored-preauth" ||
            config.caseSet === "account-sponsorship"
          ) {
            // Canonical fee-bump admission already supports this signer state;
            // the unqualified capability is settlement, not proof validation.
            assertEquals(
              (await env.transactions.validate(input.envelope, "admission"))
                .accepted,
              true,
              c.name,
            );
            Object.assign(row, { portableAdmissionAccepted: true });
          } else {
            await assertRejects(
              () => env.transactions.validate(input.envelope, "admission"),
              ENV_ERROR.Unsupported,
              "fee source must",
            );
          }
          const rejected = await assertRejects(
            () => env.transactions.apply(input.envelope),
            ENV_ERROR.Unsupported,
            "fee source must",
          );
          Object.assign(row, { publicApplyRed: rejected.message });
          assertEquals(await env.snapshots.capture(), beforeGuard);
        } else if (c.ordinary || config.caseSet === "liability-roles") {
          if (c.missingActor) {
            assert(result.result.type === "txFailed");
            assertEquals(result.result.value[0].type, "opNoAccount", c.name);
          }
          const appliedHeader = xdr.LedgerHeader.fromXDR(
            closed.headerXdr,
            "base64",
          );
          await env.testing.ledger.set({
            sequence: appliedHeader.ledgerSeq,
            timestamp: appliedHeader.scpValue.closeTime,
          });
          const applied = await env.transactions.apply(input.envelope);
          assertEquals(applied.phase, "applied", c.name);
          assertEquals(
            applied.transactionResult.toXDR("base64"),
            actual.resultXdr,
            c.name,
          );
          assertEquals(input.envelope.toXDR("base64"), actual.envelopeXdr);
          assert(applied.phase === "applied");
          assertEquals(applied.success, !c.failure && !c.missingActor, c.name);
          if (!applied.success) {
            assertEquals(applied.events, [], c.name);
            assertEquals(applied.changes, [], c.name);
          }
          for (let k = 0; k < actors.length; k++) {
            assertEquals(
              (await env.accounts.get(actors[k].publicKey()))?.toXDR("base64"),
              after[k]?.toXDR("base64"),
              c.name,
            );
          }
          if (c.missingActor) {
            assertEquals(await env.accounts.get(actor.publicKey()), undefined);
          }
          const savedAfter = await env.snapshots.capture();
          await env.snapshots.restore(savedAfter);
          assertEquals(await env.snapshots.capture(), savedAfter);
          const replay = await env.transactions.apply(input.envelope);
          assertEquals(replay.phase, "rejected", c.name);
          assertEquals(replay.transactionResult.feeCharged, 0n, c.name);
          assertEquals(await env.snapshots.capture(), savedAfter);
          row.portableCompared = true;
        } else {
          const red = await assertRejects(
            () => env.transactions.apply(input.envelope),
            ENV_ERROR.Unsupported,
            "fee source must",
          );
          assertEquals((await env.snapshots.capture()).bytes, saved.bytes);
          Object.assign(row, { publicApplyRed: red.message });
        }
      }
    } finally {
      await core?.dispose();
      await env.dispose();
    }
    assertEquals(rows.length, cases.length);
  });
});
