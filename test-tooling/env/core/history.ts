import { lstat, mkdir, readFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { join } from "node:path";
import * as ERROR from "@/env/core/error.ts";

/** Quote a fixed, owned filename for Core's history command templates. @internal */
export function shellPath(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

/** Loopback-only read facade for Core's genuinely published history archive. */
export class CoreHistory {
  #server?: Server;
  constructor(readonly directory: string) {}

  configuration(readOnly = false): string {
    // Core uses whitespace tokenization with posix_spawnp, not a shell.
    if (/\s/.test(this.directory)) {
      throw new ERROR.INVALID_CONFIGURATION(
        "Owned RPC history requires a scratch directory without whitespace.",
      );
    }
    return `[HISTORY.local]\nget=${
      JSON.stringify(`cp ${this.directory}/{0} {1}`)
    }\n` +
      (readOnly
        ? ""
        : `put=${JSON.stringify(`cp {0} ${this.directory}/{1}`)}\n` +
          `mkdir=${JSON.stringify(`mkdir -p ${this.directory}/{0}`)}\n`);
  }

  async start(): Promise<string> {
    await mkdir(this.directory, { recursive: true, mode: 0o700 });
    const server = createServer(async (request, response) => {
      try {
        if (request.method !== "GET" && request.method !== "HEAD") {
          response.writeHead(405).end();
          return;
        }
        const path = decodeURIComponent((request.url ?? "").split("?")[0]);
        const parts = path.slice(1).split("/");
        if (
          !path.startsWith("/") ||
          parts.some((part) =>
            !/^[a-zA-Z0-9._-]+$/.test(part) || part === "." || part === ".."
          )
        ) throw new ERROR.INVALID_CHECKPOINT("Invalid archive path.");
        let file = this.directory;
        for (const part of parts) {
          file = join(file, part);
          if ((await lstat(file)).isSymbolicLink()) {
            throw new ERROR.INVALID_CHECKPOINT("Archive symlink.");
          }
        }
        const stat = await lstat(file);
        if (!stat.isFile() || stat.size > 128 * 1024 * 1024) {
          throw new ERROR.INVALID_CHECKPOINT("Invalid archive file.");
        }
        const bytes = request.method === "HEAD"
          ? undefined
          : await readFile(file);
        response.writeHead(200, { "Content-Length": stat.size }).end(bytes);
      } catch {
        response.writeHead(404).end();
      }
    });
    this.#server = server;
    return await new Promise<string>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => {
        const port = (server.address() as { port: number }).port;
        resolve(`http://127.0.0.1:${port}`);
      });
    });
  }

  async published(sequence: number, timeout: number): Promise<void> {
    const deadline = performance.now() + timeout;
    for (;;) {
      try {
        const state = JSON.parse(
          await readFile(
            join(this.directory, ".well-known/stellar-history.json"),
            "utf8",
          ),
        );
        if (state.currentLedger >= sequence) return;
      } catch { /* first publication is asynchronous */ }
      if (performance.now() >= deadline) {
        throw new ERROR.PROCESS_FAILURE(
          "Core history publication deadline exceeded.",
        );
      }
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  }

  async stop(): Promise<void> {
    const server = this.#server;
    if (!server) return;
    this.#server = undefined;
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) =>
      server.close((error) => error ? reject(error) : resolve())
    );
  }
}
