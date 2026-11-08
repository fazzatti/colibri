import type { Keypair as StellarKeypair, xdr } from "stellar-sdk";

/** @internal Exact native SDK keypair identity; the fixture exposes its Colibri wrapper separately. */
export type Keypair = StellarKeypair;

/** @internal Exact native SDK XDR HostFunction identity, preserved at the public boundary. */
export type HostFunction = xdr.HostFunction;

/** @internal Exact native SDK XDR ScVal identity, preserved at the public boundary. */
export type ScVal = xdr.ScVal;

/** @internal Exact native SDK XDR SorobanAuthorizationEntry identity, preserved at the public boundary. */
export type SorobanAuthorizationEntry = xdr.SorobanAuthorizationEntry;

/** @internal Exact native SDK XDR ContractEvent identity, preserved at the public boundary. */
export type ContractEvent = xdr.ContractEvent;

/** @internal Exact native SDK XDR DiagnosticEvent identity, preserved at the public boundary. */
export type DiagnosticEvent = xdr.DiagnosticEvent;

/** @internal Exact native SDK XDR SorobanTransactionData identity, preserved at the public boundary. */
export type SorobanTransactionData = xdr.SorobanTransactionData;

/** @internal Exact native SDK XDR LedgerEntry identity, preserved at the public boundary. */
export type LedgerEntry = xdr.LedgerEntry;

/** @internal Exact native SDK XDR LedgerKey identity, preserved at the public boundary. */
export type LedgerKey = xdr.LedgerKey;

/** @internal Exact native SDK configuration entry identity. */
export type ConfigSettingEntry = xdr.ConfigSettingEntry;

/** @internal Exact native SDK contract cost table identity. */
export type ContractCostParams = readonly xdr.ContractCostParamEntry[];

/** @internal Exact native SDK signed envelope identity. */
export type TransactionEnvelope = xdr.TransactionEnvelope;

/** @internal Exact native SDK transaction result identity. */
export type TransactionResult = xdr.TransactionResult;

/** @internal Exact native SDK operation result identity. */
export type OperationResult = xdr.OperationResult;

/** @internal Exact native SDK ledger change identity. */
export type LedgerEntryChange = xdr.LedgerEntryChange;
