import { ADMIN_FAILURE } from "@/env/core/error.ts";

/**
 * Recognize stock Core's pre-application time rejection. Never infer retry safety
 * from a transport failure, HTTP failure or another administrative exception.
 */
export function rejectedCloseTime(
  cause: unknown,
  requested: bigint,
  lastClose: bigint,
): bigint | undefined {
  if (!(cause instanceof ADMIN_FAILURE)) return undefined;
  const body = cause.meta.cause;
  if (!body || typeof body !== "object" || !("exception" in body)) {
    return undefined;
  }
  if (typeof body.exception !== "string") return undefined;
  const match =
    /^Manual close time ([0-9]+) too early \(last close time=([0-9]+), now=([0-9]+)\)$/
      .exec(body.exception);
  if (!match) return undefined;
  const [rejected, last, now] = match.slice(1).map(BigInt);
  if (rejected !== requested || last !== lastClose || now <= requested) {
    return undefined;
  }
  // Stay above Core's fractional virtual time. A further pre-application
  // rejection resamples the clock; this margin is not a determinism guarantee.
  return now + 1000n;
}
