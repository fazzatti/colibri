import { assert, assertEquals, assertRejects, assertThrows } from "@std/assert";
import { stub } from "@std/testing/mock";
import { recordColibriTests } from "colibri-internal/tests/recorder/suite.ts";
import fs from "node:fs/promises";
import { arch, platform, tmpdir } from "node:os";
import { join } from "node:path";
import process from "node:process";
import * as ERROR from "@/env/core/error.ts";
import { libraryEnvironment, readLibraries } from "@/env/core/libraries.ts";
import {
  cacheCoreExecutable,
  command,
  stageExecutable,
} from "@/env/core/runtime.ts";
import { digest, validateManifest } from "@/env/core/validation.ts";
import type { CoreExecutableManifest } from "@/env/core/types.ts";
const { describe, it } = recordColibriTests(import.meta.url);

async function fixture() {
  const root = await fs.mkdtemp(join(tmpdir(), "core-library-test-"));
  const binary = join(root, "source");
  const source = "#!/bin/sh\necho fixture\n";
  await fs.writeFile(binary, source, { mode: 0o700 });
  await fs.mkdir(join(root, "lib"));
  await fs.writeFile(join(root, "lib/libfixture.so.1"), "original library");
  const manifest: CoreExecutableManifest = {
    schema: 1,
    version: "v29.0.0",
    sha256: digest(source),
    platform: platform() as "darwin" | "linux",
    architecture: arch() as "arm64" | "x64",
    protocols: [29],
    libraries: [{
      name: "libfixture.so.1",
      sha256: digest("original library"),
    }],
    provenance: {
      repository: "https://github.com/stellar/stellar-core",
      revision: "fixture",
      qualification: "Fake binary and library; no protocol execution.",
    },
  };
  return {
    root,
    binary,
    manifest,
    options: { binary, manifest, parentDirectory: root, protocolVersion: 29 },
  };
}

describe("Core pinned companion libraries", () => {
  it("stages detached verified bytes and supplies child-only loader paths", async () => {
    const f = await fixture();
    try {
      const envBefore = { ...process.env };
      const staged = await stageExecutable(f.options);
      await fs.writeFile(
        join(f.root, "lib/libfixture.so.1"),
        "changed caller library",
      );
      assertEquals(
        await fs.readFile(
          join(staged.directory, "lib/libfixture.so.1"),
          "utf8",
        ),
        "original library",
      );
      assertEquals(
        staged.environment,
        libraryEnvironment(f.manifest, staged.directory),
      );
      assertEquals(
        libraryEnvironment(
          { ...f.manifest, libraries: undefined },
          staged.directory,
        ),
        {},
      );
      assertEquals(
        libraryEnvironment(
          { ...f.manifest, platform: "linux" },
          staged.directory,
        ),
        { LD_LIBRARY_PATH: join(staged.directory, "lib") },
      );
      assertEquals(
        libraryEnvironment(
          { ...f.manifest, platform: "darwin" },
          staged.directory,
        ),
        { DYLD_LIBRARY_PATH: join(staged.directory, "lib") },
      );
      const child = await command(
        Deno.execPath(),
        ["eval", 'console.log(Deno.env.get("COLIBRI_TEST_CHILD_ONLY"))'],
        f.root,
        5000,
        { COLIBRI_TEST_CHILD_ONLY: "private" },
      );
      assertEquals(child.stdout.trim(), "private");
      assertEquals(process.env, envBefore);
      await assertRejects(
        () => stageExecutable(f.options),
        ERROR.EXECUTABLE_MISMATCH,
        "nothing was executed",
      );
    } finally {
      await fs.rm(f.root, { recursive: true, force: true });
    }
  });

  it("atomically caches complete bundles, rechecks every dependency and rejects corruption", async () => {
    const f = await fixture();
    try {
      const cache = join(f.root, "cache");
      const cached = await cacheCoreExecutable(
        f.binary,
        f.manifest,
        cache,
        join(f.root, "lib"),
      );
      assertEquals(
        await cacheCoreExecutable(f.binary, f.manifest, cache),
        cached,
      );
      const staged = await stageExecutable({
        ...f.options,
        binary: undefined,
        cacheDirectory: cache,
      });
      assertEquals(
        await fs.readFile(
          join(staged.directory, "lib/libfixture.so.1"),
          "utf8",
        ),
        "original library",
      );
      assertEquals(await fs.readdir(cache), [f.manifest.sha256]);
      await fs.writeFile(
        join(cache, f.manifest.sha256, "lib/libfixture.so.1"),
        "corrupt",
      );
      await assertRejects(
        () =>
          stageExecutable({
            ...f.options,
            binary: undefined,
            cacheDirectory: cache,
          }),
        ERROR.EXECUTABLE_MISMATCH,
      );
      await assertRejects(
        () => cacheCoreExecutable(f.binary, f.manifest, cache),
        ERROR.EXECUTABLE_MISMATCH,
        "corrupt",
      );
      assertEquals(await fs.readdir(cache), [f.manifest.sha256]);
    } finally {
      await fs.rm(f.root, { recursive: true, force: true });
    }
  });

  it("rejects missing, non-file and oversized dependencies before creating a world", async () => {
    const f = await fixture();
    try {
      const before = await fs.readdir(f.root);
      await assertRejects(
        () =>
          stageExecutable({
            ...f.options,
            libraryDirectory: join(f.root, "missing"),
          }),
        ERROR.EXECUTABLE_MISMATCH,
      );
      await fs.rm(join(f.root, "lib/libfixture.so.1"));
      await fs.mkdir(join(f.root, "lib/libfixture.so.1"));
      await assertRejects(
        () => stageExecutable(f.options),
        ERROR.EXECUTABLE_MISMATCH,
      );
      await fs.rm(join(f.root, "lib/libfixture.so.1"), { recursive: true });
      await fs.writeFile(join(f.root, "lib/libfixture.so.1"), "");
      await fs.truncate(
        join(f.root, "lib/libfixture.so.1"),
        64 * 1024 * 1024 + 1,
      );
      await assertRejects(
        () => stageExecutable(f.options),
        ERROR.EXECUTABLE_MISMATCH,
      );
      assertEquals(await fs.readdir(f.root), before);
      assertEquals(
        await readLibraries(
          { ...f.manifest, libraries: undefined },
          "not-read",
        ),
        [],
      );
      await assertRejects(
        () =>
          stageExecutable({
            ...f.options,
            manifest: { ...f.manifest, libraries: undefined },
            libraryDirectory: f.root,
          }),
        ERROR.INVALID_CONFIGURATION,
      );
      await assertRejects(
        () =>
          stageExecutable({
            ...f.options,
            binary: undefined,
            cacheDirectory: f.root,
            libraryDirectory: f.root,
          }),
        ERROR.INVALID_CONFIGURATION,
      );
      await assertRejects(
        () =>
          cacheCoreExecutable(
            f.binary,
            { ...f.manifest, libraries: undefined },
            f.root,
            f.root,
          ),
        ERROR.INVALID_CONFIGURATION,
      );
    } finally {
      await fs.rm(f.root, { recursive: true, force: true });
    }
  });

  it("removes only the new staging/cache temporary directory when dependency writes fail", async () => {
    const f = await fixture();
    try {
      const original = fs.writeFile.bind(fs);
      using _write = stub(fs, "writeFile", (...args) => {
        if (
          (String(args[0]).includes(".core-bundle-") ||
            String(args[0]).includes("colibri-core-")) &&
          String(args[0]).endsWith("libfixture.so.1")
        ) return Promise.reject(new Error("fixture disk write failure"));
        return original(...args);
      });
      await assertRejects(
        () => stageExecutable(f.options),
        ERROR.PROCESS_FAILURE,
      );
      const cache = join(f.root, "cache");
      await assertRejects(
        () => cacheCoreExecutable(f.binary, f.manifest, cache),
        ERROR.EXECUTABLE_MISMATCH,
      );
      assertEquals(await fs.readdir(cache), []);
      assertEquals((await fs.readdir(f.root)).sort(), [
        "cache",
        "lib",
        "source",
      ]);
      assertEquals(
        await fs.readFile(join(f.root, "lib/libfixture.so.1"), "utf8"),
        "original library",
      );
    } finally {
      await fs.rm(f.root, { recursive: true, force: true });
    }
  });

  it("validates a bounded unique loader-name allowlist and copies its manifest", () => {
    const manifest: CoreExecutableManifest = {
      schema: 1,
      version: "v29.0.0",
      sha256: "a".repeat(64),
      platform: "linux",
      architecture: "arm64",
      protocols: [29],
      provenance: {
        repository: "https://github.com/stellar/stellar-core",
        revision: "fixture",
        qualification: "fixture",
      },
    };
    const good = { name: "libc++.so.1", sha256: "b".repeat(64) };
    for (
      const libraries of [
        null,
        {},
        [],
        Array(17).fill(good),
        [null],
        [{ ...good, name: 3 }],
        [{ ...good, name: "../libx.so" }],
        [{ ...good, name: "libx.so/child" }],
        [{ ...good, name: "lib" + "x".repeat(128) + ".so" }],
        [{ ...good, sha256: "bad" }],
        [good, good],
      ]
    ) {
      assertThrows(
        () =>
          validateManifest(
            { ...manifest, libraries } as CoreExecutableManifest,
          ),
        ERROR.INVALID_CONFIGURATION,
      );
    }
    const pinned = { ...manifest, libraries: [good] };
    const copy = validateManifest(pinned);
    assert(copy !== pinned && copy.libraries !== pinned.libraries);
    assertEquals(copy.libraries, [good]);
  });
});
