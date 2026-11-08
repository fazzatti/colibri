import { Buffer } from "node:buffer";
import { xdr } from "stellar-sdk";
import fixture from "colibri-tools/env-core/fixtures/metadata.json" with {
  type: "json",
};
import { createCoreFixtureSnapshot } from "colibri-native-core-internal/fixture-state.ts";
import { ledger } from "colibri-native-core-internal/metadata.ts";
import { canonical, digest } from "colibri-native-core-internal/validation.ts";
import type {
  CoreCheckpoint,
  CoreStateSnapshot,
} from "colibri-native-core-internal/types.ts";
import type { CoreFixtureSnapshot } from "colibri-native-core-internal/fixture-types.ts";
export function sample(): CoreStateSnapshot {
  const record = xdr.LedgerCloseMeta.fromXDR(fixture.empty, "base64");
  const body = {
    schema: "colibri.core.replay/1" as const,
    manifest: {
      schema: 1 as const,
      version: "v29.0.0",
      sha256: "a".repeat(64),
      platform: "darwin" as const,
      architecture: "arm64" as const,
      protocols: [20, 29],
      provenance: {
        repository: "https://github.com/stellar/stellar-core" as const,
        revision: "fixture",
        qualification: "State validation fixture, no native execution",
      },
    },
    networkPassphrase: "physical-state-fixture",
    initialProtocol: 20,
    firstCloseTime: ledger(record).closeTime,
    transcript: [],
    ledgerHash: ledger(record).id,
  };
  const checkpoint: CoreCheckpoint = {
    ...body,
    checksum: digest(canonical(body)),
  };
  return seal({
    schema: "colibri.core.state/1",
    checkpoint,
    recordsXdr: [fixture.empty],
    files: ["core.db", "core-misc.db", "buckets/nested/bucket-abc.xdr"].map((
      path,
    ) => ({
      path,
      dataBase64: Buffer.from(path).toString("base64"),
      sha256: digest(path),
    })),
    checksum: "",
  });
}

export function seal(value: CoreStateSnapshot): CoreStateSnapshot {
  const { checksum: _, ...body } = value;
  return { ...body, checksum: digest(canonical(body)) };
}

export function paired(): CoreStateSnapshot {
  const value = sample();
  value.checkpoint.manifest = {
    ...value.checkpoint.manifest,
    testRuntime: "colibri-overlay-v1",
  };
  value.checkpoint.rpcManifest = {
    schema: 1,
    version: "stellar-rpc 29.0.1 fixture",
    sha256: "b".repeat(64),
    platform: "darwin",
    architecture: "arm64",
    protocols: [20, 29],
    provenance: {
      repository: "https://github.com/stellar/stellar-rpc",
      revision: "fixture",
      qualification: "Validation-only unit fixture",
    },
  };
  const { checksum: _, ...body } = value.checkpoint;
  value.checkpoint.checksum = digest(canonical(body));
  for (
    const path of [
      "rpc/rpc.sqlite",
      "rpc/captive/captive-core/stellar.db",
      "rpc/captive/captive-core/stellar-misc.db",
      "history/.well-known/stellar-history.json",
    ]
  ) {
    value.files.push({
      path,
      dataBase64: Buffer.from(path).toString("base64"),
      sha256: digest(path),
    });
  }
  return seal(value);
}
export function changed(
  encoded: string,
  patch: Partial<xdr.LedgerHeader> = {},
): string {
  const original = xdr.LedgerHeaderHistoryEntry.fromXDR(encoded, "base64");
  const header = new xdr.LedgerHeader({
    ...original.header,
    baseFee: original.header.baseFee + 1,
    ...patch,
  });
  return new xdr.LedgerHeaderHistoryEntry({
    hash: xdr.Hash.fromXDR(Buffer.from(digest(header.toXDR()), "hex")),
    header,
    ext: original.ext,
  }).toXDR("base64");
}
export function candidate(): CoreFixtureSnapshot {
  const previous = paired();
  return createCoreFixtureSnapshot({
    previous,
    files: previous.files,
    checkpointHeaderXdr: changed(
      ledger(xdr.LedgerCloseMeta.fromXDR(fixture.empty, "base64"))
        .headerHistoryXdr,
    ),
  });
}
export function reseal(value: CoreFixtureSnapshot): CoreFixtureSnapshot {
  const { checksum: _, ...body } = value;
  return { ...body, checksum: digest(canonical(body)) };
}
