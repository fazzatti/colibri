import * as ERROR from "@/env/error.ts";

/** Choose a recognized checked decoder; this routing check never validates state. @internal */
export function snapshotKind(bytes: Uint8Array): "host" | "rpc" {
  try {
    if (!(bytes instanceof Uint8Array)) {
      throw new ERROR.SnapshotError("Snapshot must be bytes");
    }
    const data = JSON.parse(
      new TextDecoder("utf-8", { fatal: true }).decode(bytes),
    );
    if (data?.payload?.backend === "portable") return "host";
    if (
      data?.payload?.fidelity === "real-host-plus-scripted-transaction-model"
    ) {
      return "rpc";
    }
    throw new ERROR.SnapshotError("Unknown snapshot kind");
  } catch (cause) {
    throw new ERROR.SnapshotError(
      "Invalid portable Env snapshot container",
      cause,
    );
  }
}
