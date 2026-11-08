import process from "node:process";
import { type ChildProcess, spawn } from "node:child_process";
import fs from "node:fs/promises";
import net from "node:net";
import { arch, platform, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import * as ERROR from "@/env/core/error.ts";
import type {
  CoreEnvOptions,
  CoreExecutableManifest,
} from "@/env/core/types.ts";
import { digest, validateManifest } from "@/env/core/validation.ts";
import {
  libraryEnvironment,
  readLibraries,
  writeLibraries,
} from "@/env/core/libraries.ts";

const OUTPUT_LIMIT = 256 * 1024;

/** Process completion, retaining only bounded diagnostic output. */
export interface ProcessResult {
  code: number | null;
  stdout: string;
  stderr: string;
  error?: unknown;
}

/** An owned child process, with nonrejecting completion and bounded logs. */
export class CoreProcess {
  readonly child: ChildProcess;
  readonly completion: Promise<ProcessResult>;
  private result?: ProcessResult;
  private forced = false;

  constructor(
    binary: string,
    args: string[],
    directory: string,
    environment: Record<string, string> = {},
    private readonly lifecycle: {
      processGroup?: boolean;
      stopTimeoutMs?: number;
    } = {},
  ) {
    this.child = spawn(binary, args, {
      cwd: directory,
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env, ...environment },
      detached: lifecycle.processGroup ?? false,
    });
    let stdout = "", stderr = "";
    this.child.stdout!.setEncoding("utf8");
    this.child.stderr!.setEncoding("utf8");
    this.child.stdout!.on("data", (data: string) => {
      stdout = (stdout + data).slice(-OUTPUT_LIMIT);
    });
    this.child.stderr!.on("data", (data: string) => {
      stderr = (stderr + data).slice(-OUTPUT_LIMIT);
    });
    this.completion = new Promise((done) => {
      const finish = (code: number | null, error?: unknown) => {
        if (this.result) return;
        this.result = { code, stdout, stderr, error };
        done(this.result);
      };
      this.child.once("error", (cause) => {
        finish(null, cause);
      });
      this.child.once("close", (code) => {
        finish(code);
      });
    });
  }

  exited(): ProcessResult | undefined {
    return this.result;
  }

  forcedStop(): boolean {
    return this.forced;
  }

  #signal(signal: NodeJS.Signals): void {
    if (this.lifecycle.processGroup && this.child.pid !== undefined) {
      try {
        process.kill(-this.child.pid, signal);
      } catch { /* owned group already exited */ }
    } else this.child.kill(signal);
  }

  async stop(): Promise<ProcessResult> {
    if (!this.result) {
      this.#signal("SIGTERM");
      const timer = setTimeout(() => {
        if (this.child.pid !== undefined) {
          try {
            this.forced = true;
            process.kill(
              this.lifecycle.processGroup ? -this.child.pid : this.child.pid,
              "SIGKILL",
            );
          } catch { /* process may already have exited */ }
        }
      }, this.lifecycle.stopTimeoutMs ?? 1000);
      try {
        await this.completion;
      } finally {
        clearTimeout(timer);
      }
    }
    if (this.lifecycle.processGroup && this.child.pid !== undefined) {
      try {
        process.kill(-this.child.pid, 0);
        this.forced = true;
        this.#signal("SIGKILL");
      } catch { /* the entire owned process group has exited */ }
    }
    return this.completion;
  }
}

/** Execute a verified local binary with a deadline and no shell expansion. */
export async function command(
  binary: string,
  args: string[],
  directory: string,
  timeoutMs: number,
  environment: Record<string, string> = {},
): Promise<ProcessResult> {
  const process = new CoreProcess(binary, args, directory, environment);
  let expired = false;
  const timer = setTimeout(() => {
    expired = true;
    process.child.kill("SIGKILL");
  }, timeoutMs);
  try {
    const result = await process.completion;
    if (expired || result.code !== 0 || result.error) {
      throw new ERROR.PROCESS_FAILURE(
        expired
          ? "Core command deadline exceeded."
          : `Core command failed (${result.code}): ${result.stderr}`,
        result.error,
      );
    }
    return result;
  } finally {
    clearTimeout(timer);
  }
}

/** Reserve a batch together so one Core process cannot receive duplicate ports. @internal */
export async function loopbackPorts(count: number, excluded: readonly number[] = []): Promise<number[]> {
  if (!Number.isInteger(count) || count < 1 || count > 16 || excluded.length > 16) {
    throw new ERROR.INVALID_CONFIGURATION("Expected 1 to 16 distinct native ports.");
  }
  const held: net.Server[] = [], ports: number[] = [];
  try {
    while (ports.length < count) {
      const server = net.createServer();
      const port = await new Promise<number>((resolve, reject) => {
        server.once("error", reject);
        server.listen(0, "127.0.0.1", () => resolve((server.address() as net.AddressInfo).port));
      });
      held.push(server);
      // Keep excluded allocations bound too, preventing the OS from repeatedly
      // returning an unbound port assigned to another not-yet-started reader.
      if (!excluded.includes(port)) ports.push(port);
    }
    return ports;
  } finally {
    await Promise.all(held.map(server => new Promise<void>((resolve, reject) => {
      server.close(error => error ? reject(error) : resolve());
    })));
  }
}

/** Allocate one free loopback port; native Core binds it after this returns. */
export async function loopbackPort(): Promise<number> {
  return (await loopbackPorts(1))[0];
}

/** Private owned working directory and verified staged executable. */
export interface StagedExecutable {
  directory: string;
  binary: string;
  manifest: CoreExecutableManifest;
  environment: Record<string, string>;
}

/** Verify bytes and platform before executing even the version command. */
export async function stageExecutable(
  options: CoreEnvOptions,
): Promise<StagedExecutable> {
  const manifest = validateManifest(options.manifest);
  if (manifest.platform !== platform() || manifest.architecture !== arch()) {
    throw new ERROR.EXECUTABLE_MISMATCH(
      `Core manifest target ${manifest.platform}/${manifest.architecture} does not match ${platform()}/${arch()}.`,
    );
  }
  if (Boolean(options.binary) === Boolean(options.cacheDirectory)) {
    throw new ERROR.INVALID_CONFIGURATION(
      "Supply exactly one explicit binary or offline cacheDirectory.",
    );
  }
  if (
    options.libraryDirectory !== undefined &&
    (!options.binary || !manifest.libraries)
  ) {
    throw new ERROR.INVALID_CONFIGURATION(
      "libraryDirectory requires an explicit binary and pinned libraries.",
    );
  }
  const source = options.binary ??
    join(options.cacheDirectory!, manifest.sha256, "stellar-core");
  let bytes: Uint8Array;
  try {
    bytes = await fs.readFile(source);
  } catch (cause) {
    throw new ERROR.EXECUTABLE_MISMATCH(
      "Cannot read the explicitly configured Core executable; no download is attempted.",
      cause,
    );
  }
  if (digest(bytes) !== manifest.sha256) {
    throw new ERROR.EXECUTABLE_MISMATCH(
      "Core executable SHA-256 does not match its manifest; nothing was executed.",
    );
  }
  const libraries = await readLibraries(
    manifest,
    options.libraryDirectory ?? join(dirname(source), "lib"),
  );
  const parent = resolve(options.parentDirectory ?? tmpdir());
  let directory: string | undefined;
  try {
    directory = await fs.mkdtemp(join(parent, "colibri-core-"));
    await fs.chmod(directory, 0o700);
    const binary = join(directory, "stellar-core");
    await fs.writeFile(binary, bytes, { mode: 0o700, flag: "wx" });
    await writeLibraries(directory, libraries);
    return {
      directory,
      binary,
      manifest,
      environment: libraryEnvironment(manifest, directory),
    };
  } catch (cause) {
    if (directory !== undefined) {
      await fs.rm(directory, { recursive: true, force: true });
    }
    throw new ERROR.PROCESS_FAILURE(
      "Cannot stage the verified Core executable.",
      cause,
    );
  }
}

/**
 * Copy verified bytes into a digest-addressed offline cache. Never downloads,
 * executes or guesses the latest binary. The manifest's provenance remains the
 * caller's responsibility. Runtime creation checks the cached bytes again.
 */
export async function cacheCoreExecutable(
  source: string,
  manifest: CoreExecutableManifest,
  cacheDirectory: string,
  libraryDirectory?: string,
): Promise<string> {
  const checked = validateManifest(manifest);
  let bytes: Uint8Array;
  try {
    bytes = await fs.readFile(source);
  } catch (cause) {
    throw new ERROR.EXECUTABLE_MISMATCH(
      "Cannot read the Core executable to cache.",
      cause,
    );
  }
  if (digest(bytes) !== checked.sha256) {
    throw new ERROR.EXECUTABLE_MISMATCH(
      "Core executable does not match the cache manifest.",
    );
  }
  if (libraryDirectory !== undefined && !checked.libraries) {
    throw new ERROR.INVALID_CONFIGURATION(
      "libraryDirectory requires pinned libraries.",
    );
  }
  const libraries = await readLibraries(
    checked,
    libraryDirectory ?? join(dirname(source), "lib"),
  );
  const directory = join(resolve(cacheDirectory), checked.sha256);
  const target = join(directory, "stellar-core");
  let temporary: string | undefined;
  try {
    await fs.mkdir(resolve(cacheDirectory), { recursive: true, mode: 0o700 });
    temporary = await fs.mkdtemp(
      join(resolve(cacheDirectory), ".core-bundle-"),
    );
    await fs.writeFile(join(temporary, "stellar-core"), bytes, {
      mode: 0o700,
      flag: "wx",
    });
    await writeLibraries(temporary, libraries);
    await fs.rename(temporary, directory);
    temporary = undefined;
  } catch (cause) {
    // An existing entry is only reusable if it is exactly the approved bytes.
    try {
      if (digest(await fs.readFile(target)) === checked.sha256) {
        await readLibraries(checked, join(directory, "lib"));
        return target;
      }
    } catch { /* surface the original cache write failure below */ }
    throw new ERROR.EXECUTABLE_MISMATCH(
      "Existing Core cache entry is corrupt or cannot be written.",
      cause,
    );
  } finally {
    if (temporary !== undefined) {
      await fs.rm(temporary, { recursive: true, force: true });
    }
  }
  return target;
}
