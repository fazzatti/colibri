import * as ERROR from "@/env/error.ts";
import type { Packet } from "@/env/engine/packet.ts";
import { blob, object } from "@/env/engine/response.ts";

// Preserve an initial U+FEFF too: diagnostics are data, not BOM-prefixed files.
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

/** Decode an inline legacy error or a complete ABI 6 UTF-8 diagnostic blob. */
export function diagnostic(packet: Packet): string {
  if (typeof packet.meta.error === "string") return packet.meta.error;
  const descriptor = object(packet.meta.error, "diagnostic");
  if (descriptor.encoding !== "utf-8") {
    throw new ERROR.BridgeFailure("Unsupported diagnostic encoding");
  }
  const bytes = blob(packet, descriptor.blob);
  try {
    return decoder.decode(bytes);
  } catch (cause) {
    throw new ERROR.BridgeFailure("Invalid UTF-8 diagnostic", cause);
  }
}
