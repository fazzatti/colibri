import { assert, assertRejects } from "@std/assert";
import {
  ColibriError,
  Contract,
  LedgerEntries,
  type TransactionConfig,
} from "@colibri/core";
import { hash } from "stellar-sdk";
import { jsonValue } from "colibri-internal/tests/env-scenarios/harness.ts";
import type { ScenarioContext } from "colibri-internal/tests/env-scenarios/types.ts";
export const guestPaths = {
  storage: "colibri-internal/env-engine/fixtures/contract.wasm",
  lifecycle: "colibri-internal/env-engine/fixtures/lifecycle/contract.wasm",
  types: "colibri-internal/tests/compiled-contracts/types_harness.wasm",
  deleting: "colibri-internal/env-engine/fixtures/storage-delete/contract.wasm",
} as const;
export const hex = (bytes: Uint8Array) =>
  Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
export const reader = (context: ScenarioContext) =>
  new LedgerEntries({ networkConfig: context.provider.networkConfig });
export const config = (context: ScenarioContext): TransactionConfig => ({
  source: context.source.publicKey(),
  signers: [context.source],
  fee: "100",
  timeout: 0,
});
export const account = (context: ScenarioContext) =>
  reader(context).account({ accountId: context.source.publicKey() });
export const accountState = (value: Awaited<ReturnType<typeof account>>) => ({
  address: value.accountId,
  balance: value.balance,
  sequence: value.sequenceNumber,
});
/** Exact public error identity; never infer a code from message text. */
export const errorIdentity = (error: ColibriError) => ({
  code: error.code,
  domain: error.domain,
  source: error.source,
});
export const nativeXdr = (value: { toXdr(format: "base64"): string }) =>
  value.toXdr("base64");

export async function deploy(
  context: ScenarioContext,
  kind: keyof typeof guestPaths = "storage",
  saltByte = 1,
) {
  const wasm = await Deno.readFile(
    new URL(import.meta.resolve(guestPaths[kind])),
  );
  context.run.raw[`${kind}GuestSha256`] = hex(hash(wasm));
  const client = new Contract({
    networkConfig: context.provider.networkConfig,
    contractConfig: { wasm },
  });
  await client.loadSpecFromWasm();
  const upload = await client.uploadWasm(config(context));
  const deployed = await client.deploy({
    config: config(context),
    salt: new Uint8Array(32).fill(saltByte),
  });
  context.run.raw[`${kind}Deployment`] = jsonValue({
    upload: {
      hash: upload.hash,
      ledger: upload.ledger,
      result: nativeXdr(upload.response.resultXdr),
    },
    deployed: {
      hash: deployed.hash,
      ledger: deployed.ledger,
      result: nativeXdr(deployed.response.resultXdr),
    },
    contractId: client.getContractId(),
  });
  return { client, wasm };
}

export async function rejected(
  context: ScenarioContext,
  label: string,
  action: () => Promise<unknown>,
) {
  const error = await assertRejects(action);
  assert(
    error instanceof ColibriError,
    `${label} must retain the Colibri error family`,
  );
  context.run.raw[label] = jsonValue({
    code: error.code,
    domain: error.domain,
    source: error.source,
    message: error.message,
  });
  return error;
}
