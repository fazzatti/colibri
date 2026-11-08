import { assertEquals, assertRejects, assertThrows } from "@std/assert";
import { stub } from "@std/testing/mock";
import { Buffer } from "node:buffer";
import { writeFileSync } from "node:fs";
import {
  mkdir,
  mkdtemp,
  readFile,
  rm,
  symlink,
  truncate,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { xdr } from "stellar-sdk";
import { recordColibriTests } from "colibri-internal/tests/recorder/suite.ts";
import fixture from "colibri-tools/env-core/fixtures/metadata.json" with {
  type: "json",
};
import * as ERROR from "@/env/core/error.ts";
import { ledger } from "@/env/core/metadata.ts";
import {
  captureStateFiles,
  validateState,
  writeStateFiles,
} from "@/env/core/state.ts";
import type { CoreCheckpoint, CoreStateSnapshot } from "@/env/core/types.ts";
import { canonical, digest } from "@/env/core/validation.ts";
const { describe, it } = recordColibriTests(import.meta.url);

function sample(): CoreStateSnapshot {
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

function seal(value: CoreStateSnapshot): CoreStateSnapshot {
  const { checksum: _, ...body } = value;
  return { ...body, checksum: digest(canonical(body)) };
}

describe("Physical Core state validation and stopped-file storage", () => {
  it("captures owned RPC history with its exact identity and rejects executable/config injection", async () => {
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
        qualification: "Validation only",
      },
    };
    const { checksum: _, ...checkpointBody } = value.checkpoint;
    value.checkpoint.checksum = digest(canonical(checkpointBody));
    for (
      const path of [
        "rpc/rpc.sqlite",
        "rpc/captive/captive-core/stellar.db",
        "rpc/captive/captive-core/stellar-misc.db",
        "rpc/captive/captive-core/buckets/bucket-a.xdr",
        "history/.well-known/stellar-history.json",
      ]
    ) {
      value.files.push({
        path,
        dataBase64: Buffer.from(path).toString("base64"),
        sha256: digest(path),
      });
    }
    const snapshot = seal(value);
    assertEquals(validateState(snapshot).snapshot, snapshot);
    const root = await mkdtemp(join(tmpdir(), "core-state-rpc-"));
    try {
      await writeStateFiles(root, snapshot.files);
      await writeFile(
        join(root, "rpc/captive/captive-core/stellar-core.conf"),
        "not saved",
      );
      await writeFile(
        join(root, "rpc/captive/captive-core/buckets/stellar-core.lock"),
        "not saved",
      );
      const captured = await captureStateFiles(root, true);
      assertEquals(
        captured.map((f) => f.path).sort(),
        snapshot.files.map((f) => f.path).sort(),
      );
      for (
        const path of [
          "rpc/captive.cfg",
          "rpc/core-launcher.sh",
          "rpc/captive/captive-core/stellar-core.conf",
          "rpc/captive/captive-core/buckets/stellar-core.lock",
          "history/../rpc/core-launcher.sh",
        ]
      ) {
        const bad = structuredClone(snapshot);
        bad.files.push({ path, dataBase64: "", sha256: digest("") });
        assertThrows(() => validateState(seal(bad)), ERROR.INVALID_CHECKPOINT);
      }
      const missing = structuredClone(snapshot);
      missing.files = missing.files.filter((f) => f.path !== "rpc/rpc.sqlite");
      assertThrows(
        () => validateState(seal(missing)),
        ERROR.INVALID_CHECKPOINT,
      );
      const absent = structuredClone(snapshot);
      delete absent.checkpoint.rpcManifest;
      const { checksum: __, ...body } = absent.checkpoint;
      absent.checkpoint.checksum = digest(canonical(body));
      assertThrows(() => validateState(seal(absent)), ERROR.INVALID_CHECKPOINT);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("detaches valid JSON state and roundtrips exact file bytes without process configuration", async () => {
    const input = sample(), result = validateState(input);
    assertEquals(result.snapshot, input);
    assertEquals(ledger(result.records[0]).id, input.checkpoint.ledgerHash);
    result.snapshot.files[0].path = "changed";
    assertEquals(input.files[0].path, "core.db");
    const directory = await mkdtemp(join(tmpdir(), "core-state-files-"));
    try {
      await writeStateFiles(directory, input.files);
      await writeFile(join(directory, "core.cfg"), "not captured");
      await writeFile(join(directory, "stellar-core"), "not captured");
      await writeFile(
        join(directory, "buckets/stellar-core.lock"),
        "not copied",
      );
      const files = await captureStateFiles(directory);
      assertEquals(
        files,
        [...input.files].sort((a, b) => a.path.localeCompare(b.path)).sort((
          a,
          b,
        ) =>
          Number(a.path.startsWith("buckets/")) -
          Number(b.path.startsWith("buckets/"))
        ),
      );
      assertEquals(
        await readFile(join(directory, "core-misc.db"), "utf8"),
        "core-misc.db",
      );
      await assertRejects(() => writeStateFiles(directory, input.files));
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("rejects corrupt identity, metadata, paths, missing databases and ambiguous files before writing", () => {
    for (const value of [undefined, null, false, {}, [], { schema: "other" }]) {
      assertThrows(() => validateState(value), ERROR.INVALID_CHECKPOINT);
    }
    for (
      const patch of [
        { files: new Array(10001) },
        { recordsXdr: new Array(100001) },
        { recordsXdr: [null] },
        { recordsXdr: ["A".repeat(Math.ceil(128 * 1024 * 1024 / 3) * 4 + 1)] },
      ]
    ) {
      assertThrows(
        () => validateState({ ...sample(), ...patch }),
        ERROR.INVALID_CHECKPOINT,
      );
    }
    const changes: ((state: CoreStateSnapshot) => void)[] = [
      (s) => {
        s.checksum = "0".repeat(64);
      },
      (s) => {
        s.recordsXdr = [];
      },
      (s) => {
        s.recordsXdr = ["AA=="];
      },
      (s) => {
        s.recordsXdr = ["not-base64"];
      },
      (s) => {
        s.recordsXdr.push(s.recordsXdr[0]);
      },
      (s) => {
        s.files[0].dataBase64 = "AA==";
      },
      (s) => {
        s.files[0].dataBase64 = "YQ";
      },
      (s) => {
        s.files[0].sha256 = "b".repeat(64);
      },
      (s) => {
        s.files.push(s.files[0]);
      },
      (s) => {
        s.files = s.files.filter((f) => f.path !== "core-misc.db");
      },
      (s) => {
        s.checkpoint.ledgerHash = "e".repeat(64);
      },
    ];
    for (const change of changes) {
      const state = sample();
      change(state);
      assertThrows(() => validateState(state), ERROR.INVALID_CHECKPOINT);
    }
    for (
      const path of [
        "../core.db",
        "/core.db",
        "core.cfg",
        "buckets//x",
        "buckets/../x",
        "buckets/./x",
        "buckets/stellar-core.lock",
        "buckets/x\\y",
      ]
    ) {
      const state = sample();
      state.files[2].path = path;
      assertThrows(
        () => validateState(seal(state)),
        ERROR.INVALID_CHECKPOINT,
        "path",
      );
    }
    const mismatched = sample();
    mismatched.recordsXdr = [fixture.funded];
    assertThrows(
      () => validateState(seal(mismatched)),
      ERROR.INVALID_CHECKPOINT,
      "history",
    );
  });

  it("rejects symlinked and oversized stopped files without following or allocating them", async () => {
    const directory = await mkdtemp(join(tmpdir(), "core-state-invalid-"));
    try {
      await mkdir(join(directory, "buckets"));
      await writeFile(join(directory, "core-misc.db"), "fixture");
      await symlink("core-misc.db", join(directory, "core.db"));
      await assertRejects(
        () => captureStateFiles(directory),
        ERROR.INVALID_CHECKPOINT,
        "regular",
      );
      await rm(join(directory, "core.db"));
      await writeFile(join(directory, "core.db"), "");
      await truncate(join(directory, "core.db"), 128 * 1024 * 1024 + 1);
      await assertRejects(
        () => captureStateFiles(directory),
        ERROR.INVALID_CHECKPOINT,
        "bounded",
      );
      await rm(join(directory, "core.db"));
      await assertRejects(
        () => captureStateFiles(directory),
        ERROR.INVALID_CHECKPOINT,
        "missing core.db",
      );
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("rejects a real database file that shrinks or grows after its metadata was read", async () => {
    const directory = await mkdtemp(join(tmpdir(), "core-state-race-"));
    try {
      await writeStateFiles(directory, sample().files);
      const path = join(directory, "core.db");
      for (const replacement of ["x", "a longer database fixture"]) {
        await writeFile(path, "original");
        const lstat = Deno.lstat;
        let changed = false;
        // Deno's node:fs facade delegates to Deno.lstat. Keep that real read,
        // then change only this fixture before capture reads its actual bytes.
        using _lstat = stub(Deno, "lstat", async (entry) => {
          const metadata = await lstat(entry);
          if (!changed && entry === path) {
            writeFileSync(path, replacement);
            changed = true;
          }
          return metadata;
        });
        await assertRejects(
          () => captureStateFiles(directory),
          ERROR.INVALID_CHECKPOINT,
          "changed while being captured",
        );
        assertEquals(changed, true);
        assertEquals(await readFile(path, "utf8"), replacement);
      }
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("counts retained ledger metadata against the same decoded state limit as database files", () => {
    const state = sample();
    const database = Buffer.alloc(128 * 1024 * 1024);
    state.files = [{
      path: "core.db",
      dataBase64: database.toString("base64"),
      sha256: digest(database),
    }, {
      path: "core-misc.db",
      dataBase64: "",
      sha256: digest(new Uint8Array()),
    }];
    // Files alone fit exactly. A valid retained ledger record crosses the
    // shared bound before checksum validation or any filesystem/process work.
    assertThrows(
      () => validateState(state),
      ERROR.INVALID_CHECKPOINT,
      "Physical state exceeds 128 MiB.",
    );
  });
});
