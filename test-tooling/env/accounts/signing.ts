import type {
  AccountFixtureWorld,
  AccountSigningState,
} from "@/env/accounts/types.ts";
import { integer } from "@/env/engine/codec.ts";
import * as ERROR from "@/env/error.ts";

/** Validate fixture records uniformly without interpreting ledger authorization. */
function fields(
  value: unknown,
  allowed: readonly string[],
  message: string,
): void {
  if (
    !value || typeof value !== "object" || Array.isArray(value) ||
    Object.keys(value).some((key) => !allowed.includes(key))
  ) {
    throw new ERROR.InvalidArgument(message);
  }
}

/** Detach public native signer keys; all ledger authorization remains in Rust. @internal */
export function signingInput(state: AccountSigningState) {
  const invalid = "Invalid account signing fixture state";
  fields(state, ["masterWeight", "thresholds", "signers"], invalid);
  fields(state.thresholds, ["low", "medium", "high"], invalid);
  if (!Array.isArray(state.signers) || state.signers.length > 20) {
    throw new ERROR.InvalidArgument(invalid);
  }
  const blobs: Uint8Array[] = [];
  const signers = state.signers.map((signer, index) => {
    fields(signer, ["key", "weight"], "Invalid account fixture signer");
    const weight = integer(signer.weight, "signer weight", 255);
    if (!weight) {
      throw new ERROR.InvalidArgument(
        "Zero-weight fixture signers must be omitted",
      );
    }
    try {
      blobs.push(new Uint8Array(signer.key.toXDR()));
    } catch (cause) {
      throw new ERROR.InvalidArgument(
        "Account fixture signer requires native SignerKey XDR",
        cause,
      );
    }
    return { key: index + 1, weight };
  });
  return {
    meta: {
      masterWeight: integer(state.masterWeight, "masterWeight", 255),
      low: integer(state.thresholds.low, "low threshold", 255),
      medium: integer(state.thresholds.medium, "medium threshold", 255),
      high: integer(state.thresholds.high, "high threshold", 255),
      signers,
    },
    blobs,
  };
}

/** Older engines must reject new fixture options rather than silently ignoring them. @internal */
export function requireSigningFixtures(world: AccountFixtureWorld): void {
  if (
    world.request({ op: "metadata" }, []).meta.accountSigning !==
      "native-signing-fixture-v1"
  ) {
    throw new ERROR.Unsupported(
      "Selected engine lacks native signing-state fixtures",
    );
  }
}
