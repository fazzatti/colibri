import { assert, assertEquals, assertRejects } from "@std/assert";
import { stub } from "@std/testing/mock";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Keypair } from "stellar-sdk";
import * as ERROR from "@/env/core/error.ts";
import { type OverlayAdmin, OverlayReader } from "@/env/core/overlay.ts";
import { digest } from "@/env/core/validation.ts";
import { recordColibriTests } from "colibri-internal/tests/recorder/suite.ts";

const { describe, it } = recordColibriTests(import.meta.url);
const ledger = {
  hash: "ab".repeat(32),
  num: 4,
  version: 29,
  closeTime: 1700000000,
};
const network = "Colibri overlay reader unit fixture";
const info = () => ({ info: { network, ledger } });
const validator = Keypair.fromRawEd25519Seed(new Uint8Array(32).fill(217));

async function fixture(
  api: (...args: Parameters<OverlayAdmin>) => unknown,
  timeout = 1000,
  fail = false,
  emitClassicEvents?: boolean,
) {
  const root = await mkdtemp(join(tmpdir(), "overlay-reader-"));
  const binary = join(root, "fake-core");
  await writeFile(
    binary,
    fail
      ? "#!/bin/sh\necho reader-failed >&2\nexit 9\n"
      : '#!/bin/sh\nif [ "$1" = "new-db" ]; then exit 0; fi\nexec /bin/sleep 30\n',
  );
  await chmod(binary, 0o700);
  const reader = await OverlayReader.configure(
    root,
    binary,
    network,
    validator.publicKey(),
    12345,
    12346,
    timeout,
    (...args) => Promise.resolve().then(() => api(...args)),
    {},
    false,
    [],
    emitClassicEvents,
  );
  return {
    root,
    reader,
    async dispose() {
      await reader.dispose();
      await rm(root, { recursive: true, force: true });
    },
  };
}

describe("Core overlay reader barriers", () => {
  it("preserves omitted, disabled and enabled Classic-event configuration", async () => {
    for (const events of [undefined, false, true]) {
      const f = await fixture(() => info(), 1000, false, events);
      try {
        const config = await readFile(
          join(f.reader.directory, "core.cfg"),
          "utf8",
        );
        const declared = /^EMIT_CLASSIC_EVENTS=(.*)$/m.exec(config);
        assertEquals(
          declared?.[1],
          events === undefined ? undefined : String(events),
        );
      } finally {
        await f.dispose();
      }
    }
  });

  it("pins the private reader to its validator and restores detached files", async () => {
    const f = await fixture(() => info());
    try {
      const config = await readFile(
        join(f.reader.directory, "core.cfg"),
        "utf8",
      );
      assert(config.includes("PUBLIC_HTTP_PORT=false"));
      assert(config.includes("NODE_IS_VALIDATOR=false"));
      assert(config.includes("MANUAL_CLOSE=false"));
      assert(config.includes(`VALIDATORS=["${validator.publicKey()}"]`));
      assert(config.includes("PREFERRED_PEERS_ONLY=true"));
      assert(f.reader.publicKey !== validator.publicKey());
      await f.reader.initialize();
      const content = new TextEncoder().encode("detached fixture database");
      await f.reader.initialize([{
        path: "core.db",
        dataBase64: btoa(new TextDecoder().decode(content)),
        sha256: digest(content),
      }]);
      assertEquals(
        new Uint8Array(await readFile(join(f.reader.directory, "core.db"))),
        content,
      );
      await f.reader.stop();
      await f.reader.waitFor(ledger);
    } finally {
      await f.dispose();
    }
  });

  it("retries startup and stale ledger identities, then requires explicit preparation acknowledgement", async () => {
    let reads = 0;
    let acknowledge = true;
    const f = await fixture((_port, method, params) => {
      if (method === "info") {
        reads++;
        if (reads === 1) throw new Error("listener not ready");
        if (reads === 2) {
          return { info: { network, ledger: { ...ledger, num: 3 } } };
        }
        return info();
      }
      assertEquals(method, "manualclose");
      assertEquals(params, {
        prepare: "true",
        ledgerSeq: 5,
        closeTime: "1700000001",
      });
      return acknowledge
        ? "Prepared fixture ledger time; no ledger was applied"
        : "unrecognized";
    });
    try {
      await f.reader.prepare(ledger, "1700000001");
      assertEquals(reads, 3);
      acknowledge = false;
      await assertRejects(
        () => f.reader.prepare(ledger, "1700000001"),
        ERROR.ADMIN_FAILURE,
      );
    } finally {
      await f.dispose();
    }
  });

  it("rejects malformed or mismatched reader state instead of declaring a barrier complete", async () => {
    const invalid = [
      null,
      {},
      { info: { network } },
      { info: { network: "other", ledger } },
      ...["hash", "num", "version", "closeTime"].map((key) => ({
        info: { network, ledger: { ...ledger, [key]: null } },
      })),
      ...["hash", "num", "version", "closeTime"].map((key) => ({
        info: {
          network,
          ledger: { ...ledger, [key]: key === "hash" ? "different" : 0 },
        },
      })),
    ];
    let value: unknown;
    const f = await fixture(() => value, 1);
    let clock = 0;
    const timer = stub(performance, "now", () => ++clock * 10);
    try {
      for (value of invalid) {
        await assertRejects(
          () => f.reader.waitFor(ledger),
          ERROR.INVALID_METADATA,
          "exact validator ledger",
        );
      }
    } finally {
      timer.restore();
      await f.dispose();
    }
  });

  it("waits for authenticated peers and stops its owned process", async () => {
    let peers = 0;
    const f = await fixture((_port, method, params) => {
      if (method === "info") return info();
      if (method === "connect") {
        assertEquals(params, { peer: "127.0.0.1", port: 12345 });
        return "connected";
      }
      assertEquals(method, "peers");
      return ++peers === 1 ? {} : { authenticated_peers: { outbound: [{}] } };
    });
    try {
      await f.reader.start(ledger);
      assertEquals(peers, 2);
      await f.reader.stop();
      await assertRejects(
        () => f.reader.waitFor(ledger),
        ERROR.PROCESS_FAILURE,
        "exited",
      );
    } finally {
      await f.dispose();
    }
  });

  it("bounds unauthenticated startup and reports actual process failures", async () => {
    const f = await fixture(
      (_port, method) => method === "info" ? info() : {},
      1,
    );
    try {
      await assertRejects(
        () => f.reader.start(ledger),
        ERROR.PROCESS_FAILURE,
        "authentication deadline",
      );
    } finally {
      await f.dispose();
    }
    const failed = await fixture(
      async () => {
        await new Promise((r) => setTimeout(r, 30));
        return {};
      },
      1000,
      true,
    );
    try {
      await assertRejects(
        () => failed.reader.initialize(),
        ERROR.PROCESS_FAILURE,
        "reader-failed",
      );
      await assertRejects(
        () => failed.reader.start(ledger),
        ERROR.PROCESS_FAILURE,
        "reader-failed",
      );
    } finally {
      await failed.dispose();
    }
  });
});
