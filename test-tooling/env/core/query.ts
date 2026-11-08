import { Buffer } from "node:buffer";
import { request } from "node:http";
import { xdr } from "stellar-sdk";
import * as ERROR from "@/env/core/error.ts";

/** Read one resident entry at an explicit native query snapshot. @internal */
export async function query(
  port: number,
  key: xdr.LedgerKey,
  sequence: number,
  timeoutMs: number,
  maxBytes = 65536,
  view: "resident" | "resolved" = "resident",
): Promise<{ status: number | undefined; body: string }> {
  const body = new URLSearchParams({
    key: key.toXdr("base64"),
    ledgerSeq: String(sequence),
  }).toString();
  return await new Promise((resolve, reject) => {
    // Core's pinned HTTP parser requires this exact header capitalization.
    const req = request({
      hostname: "127.0.0.1",
      port,
      path: view === "resident" ? "/getledgerentryraw" : "/getledgerentry",
      method: "POST",
      signal: AbortSignal.timeout(timeoutMs),
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        "Content-Length": Buffer.byteLength(body),
        "Connection": "close",
      },
    }, (response) => {
      const chunks: Buffer[] = [];
      let size = 0;
      response.on("data", (chunk: Buffer) => {
        size += chunk.length;
        if (size > maxBytes) {
          req.destroy(
            new ERROR.INVALID_CHECKPOINT(
              "Core query response exceeds its byte limit",
            ),
          );
          return;
        }
        chunks.push(chunk);
      });
      response.once("error", reject);
      response.once("end", () =>
        resolve({
          status: response.statusCode,
          body: Buffer.concat(chunks).toString("utf8"),
        }));
    });
    req.once("error", reject);
    req.end(body);
  });
}

/** Validate exact native query readiness without closing a ledger or inventing entries. */
export async function verifyQuerySnapshot(
  port: number,
  root: Uint8Array,
  sequence: number,
  expected: xdr.LedgerEntry | undefined,
  timeoutMs: number,
): Promise<void> {
  const accountId = xdr.AccountId.publicKeyTypeEd25519(root);
  const key = xdr.LedgerKey.account(new xdr.LedgerKeyAccount({ accountId }));
  const deadline = performance.now() + timeoutMs;
  try {
    let response;
    for (;;) {
      response = await query(
        port,
        key,
        sequence,
        Math.max(1, Math.ceil(deadline - performance.now())),
      );
      if (
        response.status !== 404 || response.body.trim() !== "Ledger not found"
      ) break;
      if (performance.now() >= deadline) {
        throw new ERROR.INVALID_CHECKPOINT(
          "Core query snapshot readiness deadline exceeded",
        );
      }
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    if (response.status !== 200) {
      throw new ERROR.INVALID_CHECKPOINT(
        `Core query returned ${response.status}`,
      );
    }
    const result = JSON.parse(response.body);
    if (
      result.ledgerSeq !== sequence || !Array.isArray(result.entries) ||
      result.entries.length !== 1
    ) {
      throw new ERROR.INVALID_CHECKPOINT(
        "Core query did not return the exact saved ledger/root account",
      );
    }
    const entry = xdr.LedgerEntry.fromXDR(result.entries[0].entry, "base64");
    if (
      entry.data.type !== "account" ||
      entry.data.value.accountId.toXdr("base64") !== accountId.toXdr("base64")
    ) {
      throw new ERROR.INVALID_CHECKPOINT(
        "Core query returned a different root account",
      );
    }
    if (expected && entry.toXdr("base64") !== expected.toXdr("base64")) {
      throw new ERROR.INVALID_CHECKPOINT(
        "Core query root differs from captured canonical metadata",
      );
    }
  } catch (cause) {
    throw new ERROR.INVALID_CHECKPOINT(
      "Native Core query snapshot is not ready or does not match the saved ledger.",
      cause,
    );
  }
}
