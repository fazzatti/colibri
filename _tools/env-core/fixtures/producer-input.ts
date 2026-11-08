import { xdr } from "stellar-sdk";
import value from "colibri-tools/env-core/fixtures/producer-input.json" with {
  type: "json",
};
import type { HostInput } from "colibri-native-core-internal/fixture-host.ts";
/** Synthetic Protocol 29 capture; no secret keys or external-network state. */
export function residentInput(
  method = "put",
  args: xdr.ScVal[] = [xdr.ScVal.scvU32(77), xdr.ScVal.scvBool(false)],
): HostInput {
  const original = xdr.HostFunction.fromXDR(value.function, "base64");
  if (original.type !== "hostFunctionTypeInvokeContract") {
    throw new Error("fixture function");
  }
  return {
    sequence: value.sequence,
    timestamp: BigInt(value.timestamp),
    networkPassphrase: value.networkPassphrase,
    source: xdr.AccountId.fromXDR(value.source, "base64"),
    function: xdr.HostFunction.hostFunctionTypeInvokeContract(
      new xdr.InvokeContractArgs({
        ...original.value,
        functionName: method,
        args,
      }),
    ),
    settings: value.settings.map((entry) =>
      xdr.LedgerEntry.fromXDR(entry, "base64")
    ),
    entries: value.entries.map((row) => ({
      key: xdr.LedgerKey.fromXDR(row.key, "base64"),
      entry: row.entry ? xdr.LedgerEntry.fromXDR(row.entry, "base64") : null,
      ttlEntry: row.ttlEntry
        ? xdr.LedgerEntry.fromXDR(row.ttlEntry, "base64")
        : null,
    })),
  };
}
