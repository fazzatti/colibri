import { assert, assertEquals, assertRejects } from "@std/assert";
import { stub } from "@std/testing/mock";
import { recordColibriTests } from "colibri-internal/tests/recorder/suite.ts";
import { arch, platform, tmpdir } from "node:os";
import { join } from "node:path";
import fs from "node:fs/promises";
import net from "node:net";
import process from "node:process";
import {
  chmod,
  mkdtemp,
  readdir,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import * as ERROR from "@/env/core/error.ts";
import { CoreEnv } from "@/env/core/env.ts";
import {
  cacheCoreExecutable,
  command,
  CoreProcess,
  loopbackPort,
  loopbackPorts,
  stageExecutable,
} from "@/env/core/runtime.ts";
import type {
  CoreEnvOptions,
  CoreExecutableManifest,
} from "@/env/core/types.ts";
import { digest } from "@/env/core/validation.ts";
const { describe, it } = recordColibriTests(import.meta.url);

async function fixture(
  body = 'echo v29.0.0\necho "ledger protocol version: 29"\n',
): Promise<
  { root: string; manifest: CoreExecutableManifest; options: CoreEnvOptions }
> {
  const root = await mkdtemp(join(tmpdir(), "core-process-test-"));
  const source = new TextEncoder().encode(`#!/bin/sh\n${body}`);
  const binary = join(root, "fake-core");
  await writeFile(binary, source);
  await chmod(binary, 0o700);
  const manifest: CoreExecutableManifest = {
    schema: 1,
    version: "v29.0.0",
    sha256: digest(source),
    platform: platform() as "darwin" | "linux",
    architecture: arch() as "arm64" | "x64",
    protocols: [29],
    provenance: {
      repository: "https://github.com/stellar/stellar-core",
      revision: "v29.0.0",
      qualification: "Fake process fixture; no protocol execution",
    },
  };
  return {
    root,
    manifest,
    options: { binary, manifest, parentDirectory: root, protocolVersion: 29 },
  };
}

describe("Core verified subprocess runtime", () => {
  it("bounds loopback allocation and returns a complete unique batch", async () => {
    for (const count of [0, -1, 1.5, 17, Number.NaN, Infinity]) {
      await assertRejects(
        () => loopbackPorts(count),
        ERROR.INVALID_CONFIGURATION,
        "1 to 16 distinct native ports",
      );
    }
    await assertRejects(
      () => loopbackPorts(1, new Array(17).fill(12345)),
      ERROR.INVALID_CONFIGURATION,
      "1 to 16 distinct native ports",
    );
    const single = await loopbackPort();
    const ports = await loopbackPorts(16, [single]);
    assertEquals(ports.length, 16);
    assertEquals(new Set(ports).size, 16);
    assert(!ports.includes(single));
    assert(
      ports.every((port) =>
        Number.isInteger(port) && port > 0 && port <= 65535
      ),
    );
  });

  it("verifies bytes before any execution and stages an immutable private copy", async () => {
    const f = await fixture();
    try {
      const staged = await stageExecutable(f.options);
      await writeFile(f.options.binary!, "replaced source");
      const version = await command(
        staged.binary,
        ["version"],
        staged.directory,
        3000,
      );
      assert(version.stdout.startsWith("v29.0.0"));
      assertEquals(digest(await readFile(staged.binary)), f.manifest.sha256);
      await assertRejects(
        () => stageExecutable(f.options),
        ERROR.EXECUTABLE_MISMATCH,
        "nothing was executed",
      );
      await assertRejects(
        () =>
          cacheCoreExecutable(
            f.options.binary!,
            f.manifest,
            join(f.root, "cache"),
          ),
        ERROR.EXECUTABLE_MISMATCH,
      );
      await rm(staged.directory, { recursive: true });
    } finally {
      await rm(f.root, { recursive: true, force: true });
    }
  });

  it("checks target and explicit source selection before creating state", async () => {
    const f = await fixture();
    try {
      await assertRejects(
        () =>
          stageExecutable({
            ...f.options,
            manifest: {
              ...f.manifest,
              platform: platform() === "darwin" ? "linux" : "darwin",
            },
          }),
        ERROR.EXECUTABLE_MISMATCH,
      );
      await assertRejects(
        () =>
          stageExecutable({
            ...f.options,
            manifest: {
              ...f.manifest,
              architecture: arch() === "arm64" ? "x64" : "arm64",
            },
          }),
        ERROR.EXECUTABLE_MISMATCH,
      );
      await assertRejects(
        () => stageExecutable({ ...f.options, cacheDirectory: f.root }),
        ERROR.INVALID_CONFIGURATION,
      );
      await assertRejects(
        () => stageExecutable({ ...f.options, binary: undefined }),
        ERROR.INVALID_CONFIGURATION,
      );
      await assertRejects(
        () =>
          stageExecutable({ ...f.options, binary: join(f.root, "missing") }),
        ERROR.EXECUTABLE_MISMATCH,
      );
      await assertRejects(
        () =>
          stageExecutable({
            ...f.options,
            binary: undefined,
            cacheDirectory: f.root,
          }),
        ERROR.EXECUTABLE_MISMATCH,
        "no download",
      );
      await assertRejects(
        () =>
          stageExecutable({ ...f.options, parentDirectory: f.options.binary }),
        ERROR.PROCESS_FAILURE,
        "Cannot stage",
      );
      assertEquals(await readdir(f.root), ["fake-core"]);
    } finally {
      await rm(f.root, { recursive: true, force: true });
    }
  });

  it("reuses only byte-identical cache entries and rejects corruption", async () => {
    const f = await fixture();
    try {
      const cache = join(f.root, "cache");
      const path = await cacheCoreExecutable(
        f.options.binary!,
        f.manifest,
        cache,
      );
      assertEquals(
        await cacheCoreExecutable(f.options.binary!, f.manifest, cache),
        path,
      );
      const staged = await stageExecutable({
        ...f.options,
        binary: undefined,
        cacheDirectory: cache,
        parentDirectory: undefined,
      });
      try {
        assertEquals(digest(await readFile(staged.binary)), f.manifest.sha256);
      } finally {
        await rm(staged.directory, { recursive: true });
      }
      await writeFile(path, "corrupt");
      await assertRejects(
        () => cacheCoreExecutable(f.options.binary!, f.manifest, cache),
        ERROR.EXECUTABLE_MISMATCH,
        "corrupt",
      );
      await assertRejects(
        () => cacheCoreExecutable(join(f.root, "missing"), f.manifest, cache),
        ERROR.EXECUTABLE_MISMATCH,
      );
      await assertRejects(
        () =>
          cacheCoreExecutable(f.options.binary!, f.manifest, f.options.binary!),
        ERROR.EXECUTABLE_MISMATCH,
      );
      await rm(path);
      await Deno.mkdir(path);
      await assertRejects(
        () => cacheCoreExecutable(f.options.binary!, f.manifest, cache),
        ERROR.EXECUTABLE_MISMATCH,
      );
    } finally {
      await rm(f.root, { recursive: true, force: true });
    }
  });

  it("cleans a created staging directory after a filesystem failure and reports port allocation failures", async () => {
    const f = await fixture();
    try {
      using _chmodStub = stub(
        fs,
        "chmod",
        () => Promise.reject(new Error("fixture filesystem failure")),
      );
      await assertRejects(
        () => stageExecutable(f.options),
        ERROR.PROCESS_FAILURE,
      );
      assertEquals(await readdir(f.root), ["fake-core"]);
    } finally {
      await rm(f.root, { recursive: true, force: true });
    }
    {
      const server = net.createServer();
      using _listenStub = stub(server, "listen", () => {
        queueMicrotask(() =>
          server.emit("error", new Error("fixture bind failure"))
        );
        return server;
      });
      using _createStub = stub(net, "createServer", () => server);
      await assertRejects(loopbackPort, Error, "fixture bind failure");
    }
    {
      const server = net.createServer(), close = server.close.bind(server);
      using _closeStub = stub(
        server,
        "close",
        (done) => close(() => done?.(new Error("fixture close failure"))),
      );
      using _createStub = stub(net, "createServer", () => server);
      await assertRejects(loopbackPort, Error, "fixture close failure");
    }
  });

  it("handles output, process failure, missing executable, deadlines and stop idempotence", async () => {
    const f = await fixture("echo output\necho diagnostic >&2\nexit 9\n");
    try {
      await assertRejects(
        () => command(f.options.binary!, [], f.root, 3000),
        ERROR.PROCESS_FAILURE,
        "diagnostic",
      );
      await assertRejects(
        () => command(join(f.root, "missing"), [], f.root, 3000),
        ERROR.PROCESS_FAILURE,
      );
      await writeFile(f.options.binary!, "#!/bin/sh\nwhile :; do :; done\n");
      await assertRejects(
        () => command(f.options.binary!, [], f.root, 30),
        ERROR.PROCESS_FAILURE,
        "deadline",
      );
      const child = new CoreProcess(f.options.binary!, [], f.root);
      assertEquals(child.exited(), undefined);
      const stopped = await child.stop();
      assertEquals(await child.stop(), stopped);
      assertEquals(child.exited(), stopped);
      await writeFile(
        f.options.binary!,
        "#!/bin/sh\ntrap '' TERM\nwhile :; do :; done\n",
      );
      const stubborn = new CoreProcess(f.options.binary!, [], f.root);
      await new Promise((done) => setTimeout(done, 30));
      const kill = process.kill.bind(process);
      {
        // Deliver the real owned-process signal, then emulate an exit-race ESRCH.
        using _killStub = stub(process, "kill", (pid, signal) => {
          kill(pid, signal);
          throw new Error("fixture already-exited race");
        });
        await stubborn.stop();
      }
      assert(stubborn.exited());
    } finally {
      await rm(f.root, { recursive: true, force: true });
    }
  });

  it("observes process-group completion when signalling races with group exit", async () => {
    const f = await fixture("exec /bin/sleep 0.10\n");
    const child = new CoreProcess(f.options.binary!, [], f.root, {}, {
      processGroup: true,
      stopTimeoutMs: 1000,
    });
    const kill = process.kill.bind(process);
    let exitRaces = 0;
    try {
      using _kill = stub(process, "kill", (pid, signal) => {
        if (signal === "SIGTERM") {
          assert(pid < 0, "Only the owned process group may be signalled");
          kill(pid, signal);
          exitRaces++;
          throw Object.assign(new Error("owned group exited"), {
            code: "ESRCH",
          });
        }
        return kill(pid, signal);
      });
      const stopped = await child.stop();
      assertEquals(exitRaces, 1);
      assertEquals(child.exited(), stopped);
      assertEquals(await child.stop(), stopped);
      assertEquals(child.forcedStop(), false);
    } finally {
      await child.stop();
      await rm(f.root, { recursive: true, force: true });
    }
  });

  it("rejects invalid test-limit policies before creating private runtime files", async () => {
    const f = await fixture();
    try {
      for (const testingHighLimits of [null, 0, "true", {}]) {
        await assertRejects(
          () =>
            CoreEnv.create(
              { ...f.options, testingHighLimits } as CoreEnvOptions,
            ),
          ERROR.INVALID_CONFIGURATION,
          "testingHighLimits",
        );
        assertEquals(await readdir(f.root), ["fake-core"]);
      }
      for (const emitClassicEvents of [null, 0, "true", {}]) {
        await assertRejects(
          () =>
            CoreEnv.create(
              { ...f.options, emitClassicEvents } as CoreEnvOptions,
            ),
          ERROR.INVALID_CONFIGURATION,
          "emitClassicEvents",
        );
        assertEquals(await readdir(f.root), ["fake-core"]);
      }
    } finally {
      await rm(f.root, { recursive: true, force: true });
    }
  });

  it("rejects mismatched version and protocol before network/database startup and cleans state", async () => {
    for (
      const body of [
        'echo v28.0.0\necho "ledger protocol version: 29"\n',
        'echo v29.0.0\necho "ledger protocol version: 28"\n',
        "echo v29.0.0\n",
      ]
    ) {
      const f = await fixture(body);
      try {
        await assertRejects(
          () => CoreEnv.create(f.options),
          ERROR.EXECUTABLE_MISMATCH,
        );
        assertEquals(await readdir(f.root), ["fake-core"]);
        await assertRejects(
          () => CoreEnv.create({ ...f.options, protocolVersion: 27 }),
          ERROR.UNSUPPORTED_CAPABILITY,
        );
        await assertRejects(
          () => CoreEnv.create({ ...f.options, startupTimeoutMs: 0 }),
          ERROR.INVALID_CONFIGURATION,
        );
        for (
          const patch of [{ startupTimeoutMs: 0x80000000 }, {
            requestTimeoutMs: 0x80000000,
          }]
        ) {
          await assertRejects(
            () => CoreEnv.create({ ...f.options, ...patch }),
            ERROR.INVALID_CONFIGURATION,
          );
        }
      } finally {
        await rm(f.root, { recursive: true, force: true });
      }
    }
  });

  it("cleans readiness exits, deadlines and configuration write failures before returning a world", async () => {
    for (const failure of ["exit", "deadline", "config"] as const) {
      const f = await fixture(
        `case "$1" in\nversion) echo v29.0.0; echo 'ledger protocol version: 29'; ${
          failure === "config" ? "mkdir core.cfg" : ":"
        };;\nnew-db) exit 0;;\nrun) ${
          failure === "exit" ? "exit 4" : "exec /bin/sleep 300"
        };;\nesac\n`,
      );
      try {
        await assertRejects(
          () =>
            CoreEnv.create({
              ...f.options,
              startupTimeoutMs: 1500,
              requestTimeoutMs: 30,
            }),
          ERROR.PROCESS_FAILURE,
          failure === "exit"
            ? "before readiness"
            : failure === "deadline"
            ? "readiness deadline"
            : "Core startup failed",
        );
        assertEquals(await readdir(f.root), ["fake-core"]);
      } finally {
        await rm(f.root, { recursive: true, force: true });
      }
    }
    const f = await fixture("echo wrong-version\n");
    try {
      await assertRejects(
        () => CoreEnv.create({ ...f.options, keepDirectory: true }),
        ERROR.EXECUTABLE_MISMATCH,
      );
      const folders = (await readdir(f.root)).filter((name) =>
        name !== "fake-core"
      );
      assertEquals(folders.length, 1);
      assertEquals(await readdir(join(f.root, folders[0])), ["stellar-core"]);
    } finally {
      await rm(f.root, { recursive: true, force: true });
    }
  });
});
