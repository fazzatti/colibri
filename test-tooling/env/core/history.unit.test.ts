import { assert, assertEquals, assertRejects, assertThrows } from "@std/assert";
import { recordColibriTests } from "colibri-internal/tests/recorder/suite.ts";
import {
  mkdir,
  mkdtemp,
  readFile,
  rm,
  symlink,
  truncate,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type IncomingMessage, Server } from "node:http";
import { stub } from "@std/testing/mock";
import { CoreHistory, shellPath } from "@/env/core/history.ts";
import { command } from "@/env/core/runtime.ts";
import * as ERROR from "@/env/core/error.ts";
const { describe, it } = recordColibriTests(import.meta.url);

describe("Owned Core history archive", () => {
  it("rejects absent request paths and reports shutdown errors after closing the listener", async () => {
    const root = await mkdtemp(join(tmpdir(), "core-history-boundaries-"));
    const history = new CoreHistory(join(root, "archive"));
    const emit = Server.prototype.emit;
    const close = Server.prototype.close;
    try {
      const url = await history.start();
      {
        using _emit = stub(Server.prototype, "emit", function (
          event: string | symbol,
          ...args: unknown[]
        ) {
          if (event === "request") (args[0] as IncomingMessage).url = undefined;
          return Reflect.apply(emit, this, [event, ...args]);
        });
        const response = await fetch(`${url}/missing-path`);
        assertEquals(response.status, 404);
        await response.arrayBuffer();
      }
      {
        using _close = stub(Server.prototype, "close", function (done) {
          return close.call(
            this,
            () => done?.(new Error("controlled close failure")),
          );
        });
        await assertRejects(
          () => history.stop(),
          Error,
          "controlled close failure",
        );
      }
      await assertRejects(() => fetch(url));
      await history.stop();
    } finally {
      await history.stop();
      await rm(root, { recursive: true, force: true });
    }
  });

  it("uses Core's whitespace-tokenized commands and preserves fixed shell wrapper paths", async () => {
    const root = await mkdtemp(join(tmpdir(), "core-history-"));
    try {
      const history = new CoreHistory(join(root, "archive'quoted"));
      await mkdir(history.directory);
      const source = join(root, "source");
      await writeFile(source, "canonical history");
      const config = history.configuration();
      const put = JSON.parse(
        config.split("\n").find((line) => line.startsWith("put="))!.slice(4),
      );
      const args = put.replace("{0}", source).replace("{1}", "ledger.xdr")
        .split(/\s+/);
      await command(args[0], args.slice(1), root, 1000);
      assertEquals(
        await readFile(join(history.directory, "ledger.xdr"), "utf8"),
        "canonical history",
      );
      const quoted = await command(
        "/bin/sh",
        ["-c", `cat ${shellPath(join(history.directory, "ledger.xdr"))}`],
        root,
        1000,
      );
      assertEquals(quoted.stdout, "canonical history");
      assertThrows(
        () => new CoreHistory(join(root, "has space")).configuration(),
        ERROR.INVALID_CONFIGURATION,
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("serves exact GET/HEAD bytes on loopback, rejects traversal/symlinks and waits for real publication", async () => {
    const root = await mkdtemp(join(tmpdir(), "core-history-http-"));
    const history = new CoreHistory(join(root, "archive"));
    try {
      const url = await history.start();
      assert(url.startsWith("http://127.0.0.1:"));
      await writeFile(
        join(history.directory, "bucket.xdr"),
        new Uint8Array([0, 1, 255]),
      );
      assertEquals(
        new Uint8Array(await (await fetch(`${url}/bucket.xdr`)).arrayBuffer()),
        new Uint8Array([0, 1, 255]),
      );
      const head = await fetch(`${url}/bucket.xdr`, { method: "HEAD" });
      assertEquals(head.status, 200);
      assertEquals(head.headers.get("Content-Length"), "3");
      assertEquals(await head.text(), "");
      await writeFile(join(root, "private"), "outside archive");
      await symlink(join(root, "private"), join(history.directory, "link"));
      await writeFile(join(history.directory, "huge"), "");
      await truncate(join(history.directory, "huge"), 128 * 1024 * 1024 + 1);
      for (
        const path of [
          "link",
          "missing",
          "huge",
          "%2e%2e%2fprivate",
          "%00",
          "%E0%A4%A",
        ]
      ) {
        const response = await fetch(`${url}/${path}`);
        assertEquals(response.status, 404, path);
        await response.arrayBuffer();
      }
      const denied = await fetch(url, { method: "POST" });
      assertEquals(denied.status, 405);
      await denied.arrayBuffer();
      await assertRejects(
        () => history.published(63, 1),
        ERROR.PROCESS_FAILURE,
      );
      await mkdir(join(history.directory, ".well-known"));
      await writeFile(
        join(history.directory, ".well-known/stellar-history.json"),
        JSON.stringify({ currentLedger: 63 }),
      );
      await history.published(63, 1000);
      await assertRejects(
        () => history.published(127, 1),
        ERROR.PROCESS_FAILURE,
      );
      await history.stop();
      await history.stop();
    } finally {
      await history.stop();
      await rm(root, { recursive: true, force: true });
    }
  });
});
