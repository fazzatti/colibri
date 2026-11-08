import type {
  Ed25519PublicKey,
  NativeAccount,
  WithoutSigner,
  WithSigner,
} from "@colibri/core/accounts";
import type { LocalSigner } from "@colibri/core/signers";
import type { Keypair, LedgerEntry } from "@/env/native-types.ts";
import type { xdr } from "stellar-sdk";
import type { Packet } from "@/env/engine/packet.ts";

/** Guarded native account fixture request context. @internal */
export interface AccountFixtureWorld {
  atomic<T>(action: () => T): T;
  committed<T>(action: () => T): T;
  request(meta: Record<string, unknown>, blobs: readonly Uint8Array[]): Packet;
  accountId(address: string): xdr.AccountId;
  seed(): string;
  counter(): number;
  setCounter(value: number): void;
  beforeWrite(
    address: string,
    existingSequence: bigint | undefined,
    sequence: bigint | undefined,
  ): void;
}

/** Exact native SDK signer-key identity for account fixture construction. */
export type AccountSignerKey = xdr.SignerKey;

/** Public ledger authority for a synthetic account fixture; contains no credentials. */
export interface AccountSigningState {
  /** Native master-key weight, from 0 (disabled) through 255. */ masterWeight:
    number;
  /** Independent native low, medium and high thresholds, each from 0 through 255. */ thresholds:
    {
      low: number;
      medium: number;
      high: number;
    };
  /** Up to 20 unique non-master native signer keys with weights 1–255. Rust orders keys canonically; zero-weight keys must be omitted. */ signers:
    readonly {
      key: AccountSignerKey;
      weight: number;
    }[];
}

/** @internal Exact normal Colibri account configured with its fixture signer. */
export type GeneratedColibriAccount = WithSigner<NativeAccount>;

/** @internal Exact normal Colibri account with no configured signer. */
export type RegisteredColibriAccount = WithoutSigner<NativeAccount>;

/** Generated credentials belong only to an isolated fixture world. */
export interface AccountFixture {
  /** Canonical public G-address using Colibri's account address type. */ address:
    Ed25519PublicKey;
  /** Deterministic native SDK keypair for SDK signing and key access. */ keypair:
    Keypair;
  /** Colibri signer wrapping keypair; also returned by account.signer(). */ signer:
    LocalSigner;
  /** Colibri account explicitly configured with the fixture's local signer. */ account:
    GeneratedColibriAccount;
}

/** A registered public address carries no inferred signing authority. */
export interface RegisteredAccountFixture {
  /** Canonical public G-address using Colibri's account address type. */ address:
    Ed25519PublicKey;
  /** Unsigned Colibri account; signer() rejects until explicitly configured. */ account:
    RegisteredColibriAccount;
}

/** Exact integer options for a deterministic generated account. */
export interface AccountOptions {
  /** Optional synthetic native signing state. Omission retains current defaults or replacement state. */ signing?:
    AccountSigningState;
  /** Stable identity label; otherwise a success-only counter is used. */ name?:
    string;
  /** Nonnegative signed-64-bit stroop balance. */ balanceStroops: bigint;
  /** Explicit nonnegative signed-64-bit fixture override; omission uses the current creation ledger shifted left32 bits. */ sequence?:
    bigint;
  /** Reject an existing identity by default. Explicit replacement preserves unrelated native fields and an omitted sequence. */ onExists?:
    | "reject"
    | "replace";
}

/** Register external public identity as ledger fixture data, without a secret. */
export interface RegisterAccountOptions {
  /** Optional public native signing state; never infers signing credentials. */ signing?:
    AccountSigningState;
  /** Existing canonical G-address; muxed and contract addresses are rejected. */ address:
    string;
  /** Exact stroop balance; floating-point lumen amounts are not accepted. */ balanceStroops:
    bigint;
  /** Explicit fixture sequence. A new registration defaults to its creation-ledger sequence; replacement preserves the existing sequence when omitted. */ sequence?:
    bigint;
  /** Reject duplicates by default; replace is explicit. After RPC binding an existing sequence must remain unchanged. */ onExists?:
    | "reject"
    | "replace";
}

/** Deterministic account fixtures, separate from Classic createAccount application. */
export interface Accounts {
  /** Explicit synthetic signing-state edit, not SetOptions application. Rust preserves unrelated account fields, adjusts signer subentries and removes revoked signer sponsorship through shared native accounting. No fee, funding transfer or reserve check is inferred. */
  configureSigning(address: string, state: AccountSigningState): Promise<void>;
  /** Import a captured native account unchanged, including its sequence, liabilities, signers and sponsorship. No signer, funding transfer, fee or close is inferred. Duplicate replacement is explicit; a bound sequence cannot change. */
  import(
    entry: LedgerEntry,
    options?: { onExists?: "reject" | "replace" },
  ): Promise<RegisteredAccountFixture>;
  /** Generate a funded fixture with Core account defaults, no fee/funding debit/close. Replacement must be explicit; a bound sequence cannot change. */ create(
    options: AccountOptions,
  ): Promise<AccountFixture>;
  /** Register a public-only fixture without generating, discovering or borrowing keys. */ register(
    options: RegisterAccountOptions,
  ): Promise<RegisteredAccountFixture>;
  /** Read detached native ledger state; absent accounts return undefined. */ get(
    address: string,
  ): Promise<LedgerEntry | undefined>;
}

/** Raw fixture material before Colibri convenience adaptation. @internal */
export interface FixtureAccounts {
  configureSigning(address: string, state: AccountSigningState): Promise<void>;
  import(
    entry: LedgerEntry,
    options?: { onExists?: "reject" | "replace" },
  ): Promise<{ address: Ed25519PublicKey }>;
  create(
    options: AccountOptions,
  ): Promise<Pick<AccountFixture, "address" | "keypair">>;
  register(options: RegisterAccountOptions): Promise<{
    address: Ed25519PublicKey;
  }>;
  get(address: string): Promise<LedgerEntry | undefined>;
}
