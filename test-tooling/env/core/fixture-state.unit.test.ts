import {
  assertEquals,
  assertNotEquals,
  assertRejects,
  assertThrows,
} from "@std/assert";
import { canonical, digest } from "@/env/core/validation.ts";
import { Buffer } from "node:buffer";
import { xdr } from "stellar-sdk";
import { recordColibriTests } from "colibri-internal/tests/recorder/suite.ts";
import fixture from "colibri-tools/env-core/fixtures/metadata.json" with {
  type: "json",
};
import * as ERROR from "@/env/core/error.ts";
import { CoreFixtureEnv } from "@/env/core/fixture-env.ts";
import {
  createCoreFixtureSnapshot,
  fixtureHead,
  fixtureLatest,
  validateFixtureState,
} from "@/env/core/fixture-state.ts";
import { validateState } from "@/env/core/state.ts";
import { ledger } from "@/env/core/metadata.ts";
import {
  candidate,
  changed,
  paired,
  reseal,
  sample,
} from "colibri-tools/env-core/fixtures/fixture-state.ts";
const { describe, it } = recordColibriTests(import.meta.url);
describe("Explicit native fixture snapshots", () => {
  it("retains exact previous history, fixed ledger/time, and a detached synthetic head", () => {
    const previous = paired(), value = candidate(), head = fixtureLatest(value);
    assertEquals(value.previous, previous);
    assertEquals(head.kind, "fixture-checkpoint");
    assertEquals("metadataXdr" in head, false);
    assertEquals(
      head.sequence,
      ledger(xdr.LedgerCloseMeta.fromXDR(fixture.empty, "base64")).sequence,
    );
    assertNotEquals(head.id, previous.checkpoint.ledgerHash);
    assertEquals(head.closeTime, previous.checkpoint.firstCloseTime);
    assertThrows(() => validateState(value), ERROR.INVALID_CHECKPOINT);
    const restored = validateFixtureState(JSON.parse(JSON.stringify(value)));
    value.files[0].dataBase64 = "";
    assertNotEquals(restored.files[0].dataBase64, "");
  });
  it("preserves multiple explicit revisions and rejects excessive ancestry", () => {
    let value = candidate();
    for (let index = 0; index < 16; index++) {
      const next = {
        previous: value,
        checkpointHeaderXdr: changed(value.checkpointHeaderXdr),
        files: value.files,
      };
      if (index === 15) {
        assertThrows(
          () => createCoreFixtureSnapshot(next),
          ERROR.INVALID_CHECKPOINT,
        );
      } else value = createCoreFixtureSnapshot(next);
    }
    assertEquals(
      fixtureLatest(value).sequence,
      fixtureLatest(candidate()).sequence,
    );
  });
  it("rejects tampering, wrong schema, missing paired state and history passed as a fixture", () => {
    for (
      const value of [null, [], {}, paired(), {
        ...candidate(),
        schema: "colibri.core.state/1",
      }, { ...candidate(), checksum: "0" }]
    ) {
      assertThrows(() => validateFixtureState(value), ERROR.INVALID_CHECKPOINT);
    }
    const bad = candidate();
    bad.files[0].sha256 = "0";
    assertThrows(
      () => validateFixtureState(reseal(bad)),
      ERROR.INVALID_CHECKPOINT,
    );
    const missing = candidate();
    missing.files = missing.files.filter((f) => f.path !== "rpc/rpc.sqlite");
    assertThrows(
      () => validateFixtureState(reseal(missing)),
      ERROR.INVALID_CHECKPOINT,
    );
    const original = sample();
    assertThrows(
      () =>
        createCoreFixtureSnapshot({
          previous: original,
          files: original.files,
          checkpointHeaderXdr: candidate().checkpointHeaderXdr,
        }),
      ERROR.INVALID_CHECKPOINT,
    );
  });
  it("rejects fake headers, no-op revisions, implicit ledger advance and noncanonical encodings", () => {
    const value = candidate();
    for (
      const encoded of [
        "!",
        "",
        "A".repeat(4097),
        value.checkpointHeaderXdr + "=",
        Buffer.alloc(200).toString("base64"),
      ]
    ) {
      assertThrows(() => fixtureHead(encoded), ERROR.INVALID_CHECKPOINT);
    }
    const original = ledger(
      xdr.LedgerCloseMeta.fromXDR(fixture.empty, "base64"),
    );
    for (
      const header of [
        original.headerHistoryXdr,
        changed(value.checkpointHeaderXdr, {
          ledgerSeq: original.sequence + 1,
        }),
      ]
    ) {
      assertThrows(
        () =>
          validateFixtureState(
            reseal({ ...value, checkpointHeaderXdr: header }),
          ),
        ERROR.INVALID_CHECKPOINT,
      );
    }
    const corrupt = Buffer.from(value.checkpointHeaderXdr, "base64");
    corrupt[0] ^= 1;
    assertThrows(
      () => fixtureHead(corrupt.toString("base64")),
      ERROR.INVALID_CHECKPOINT,
    );
  });
  it("rejects prior or malformed metadata as a post-fixture network close", () => {
    for (const record of [fixture.empty, "", "!", null as unknown as string]) {
      assertThrows(
        () =>
          validateFixtureState(
            reseal({ ...candidate(), recordsXdr: [record] }),
          ),
        ERROR.INVALID_CHECKPOINT,
      );
    }
  });
  it("rejects incompatible manifests before reading executables or creating a world", async () => {
    const value = candidate(), original = paired().checkpoint;
    await assertRejects(
      () =>
        CoreFixtureEnv.fromState(value, {
          manifest: original.manifest,
          binary: "/missing",
        }),
      ERROR.INVALID_CHECKPOINT,
    );
    await assertRejects(
      () =>
        CoreFixtureEnv.fromState(value, {
          manifest: { ...original.manifest, sha256: "c".repeat(64) },
          binary: "/missing",
          rpc: { manifest: original.rpcManifest!, binary: "/missing" },
        }),
      ERROR.INVALID_CHECKPOINT,
    );
    await assertRejects(
      () =>
        CoreFixtureEnv.fromState(value, {
          manifest: original.manifest,
          binary: "/missing",
          rpc: { manifest: original.rpcManifest!, binary: "/missing" },
          startupTimeoutMs: 0xffffffff,
        }),
      ERROR.INVALID_CONFIGURATION,
    );
  });
  it("bounds the combined physical bytes of the parent and fixture before materialization", () => {
    const value = candidate();
    const previous = value
      .previous as import("@/env/core/types.ts").CoreStateSnapshot;
    const bytes = Buffer.alloc(65 * 1024 * 1024, 1);
    const data = {
      path: "buckets/boundary.xdr",
      dataBase64: bytes.toString("base64"),
      sha256: digest(bytes),
    };
    previous.files.push(data);
    const { checksum: _, ...body } = previous;
    previous.checksum = digest(canonical(body));
    value.files.push(data);
    assertThrows(
      () => validateFixtureState(value),
      ERROR.INVALID_CHECKPOINT,
      "Fixture ancestry exceeds 128 MiB",
    );
  });
});
