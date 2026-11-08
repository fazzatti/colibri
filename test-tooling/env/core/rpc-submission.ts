import { TransactionBuilder } from "stellar-sdk";
import * as ERROR from "@/env/core/error.ts";
import { hex } from "@/env/core/metadata.ts";
import type { CoreRpcService } from "@/env/core/rpc-service.ts";

/** A validated upstream admission response; inclusion remains a later observation. */
interface Admission {
  hash: string;
  status: "PENDING" | "DUPLICATE" | "ERROR" | "TRY_AGAIN_LATER";
  [key: string]: unknown;
}

function acknowledgement(
  value: unknown,
  hash: string,
): asserts value is Admission {
  const response = value as Partial<Admission> | null;
  if (
    !response || typeof response !== "object" || response.hash !== hash ||
    !["PENDING", "DUPLICATE", "ERROR", "TRY_AGAIN_LATER"].includes(
      response.status ?? "",
    )
  ) {
    throw new ERROR.ADMIN_FAILURE(
      "Invalid upstream transaction acknowledgement.",
    );
  }
}

/**
 * Validate one submission before dispatch, then verify its upstream acknowledgement.
 * A transport or malformed response leaves admission uncertain; an explicit RPC
 * error is preserved. This does not apply transactions or decide inclusion.
 */
export async function submitViaRpc(
  service: Pick<CoreRpcService, "request">,
  params: Record<string, unknown>,
  network: string,
  uncertain: () => void,
): Promise<{ envelopeXdr: string; response: Admission }> {
  if (typeof params.transaction !== "string") {
    throw new ERROR.INVALID_CONFIGURATION(
      "sendTransaction requires base64 transaction XDR.",
    );
  }
  const envelopeXdr = params.transaction;
  let hash: string;
  try {
    hash = hex(TransactionBuilder.fromXDR(envelopeXdr, network).hash());
  } catch (cause) {
    throw new ERROR.INVALID_CONFIGURATION(
      "Invalid transaction envelope XDR.",
      cause,
    );
  }
  try {
    const response = await service.request("sendTransaction", params);
    acknowledgement(response, hash);
    return { envelopeXdr, response };
  } catch (cause) {
    if (!(cause instanceof ERROR.RPC_FAILURE)) uncertain();
    throw cause;
  }
}
