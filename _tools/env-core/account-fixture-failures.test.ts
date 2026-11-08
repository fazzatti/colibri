import { assert, assertEquals, assertRejects } from "@std/assert";
import { stub } from "@std/testing/mock";
import { Keypair, xdr } from "stellar-sdk";
import { join } from "node:path";
import { recordColibriTests } from "colibri-internal/tests/recorder/suite.ts";
import {
  FixtureCandidate,
  type FixtureContext,
} from "colibri-native-core-internal/fixture-candidate.ts";
import { accountDelta } from "colibri-native-core-internal/fixture-host.ts";
import { ledger } from "colibri-native-core-internal/metadata.ts";
import { validateState } from "colibri-native-core-internal/state.ts";
import { digest } from "colibri-native-core-internal/validation.ts";
import type { CoreEnvOptions } from "colibri-native-core-internal/types.ts";
import * as ERROR from "colibri-native-core-internal/error.ts";

const configPath = Deno.args[0];
assert(configPath, "supply the explicit private native fixture configuration");
const config = JSON.parse(await Deno.readTextFile(configPath)) as {
  synthetic: boolean;
  statePath: string;
  options: CoreEnvOptions;
  outputPath: string;
};
assertEquals(config.synthetic, true);
assert(config.options.parentDirectory);
const parent = config.options.parentDirectory;
await Deno.mkdir(parent, { recursive: true, mode: 0o700 });
const encodedParent = await Deno.readTextFile(config.statePath);
const previous = validateState(JSON.parse(encodedParent)).snapshot;
const savedParent = JSON.stringify(previous);
const envelope = xdr.LedgerCloseMeta.fromXDR(
  previous.recordsXdr.at(-1)!,
  "base64",
);
const initial = ledger(envelope);
assertEquals(initial.protocolVersion, 29);
const identity = Keypair.fromRawEd25519Seed(new Uint8Array(32).fill(239));
const key = xdr.LedgerKey.account(
  new xdr.LedgerKeyAccount({ accountId: identity.xdrAccountId() }),
);
const completed: string[] = [];
const failures: string[] = [];
const { describe, it, afterAll } = recordColibriTests(import.meta.url);

function context(): FixtureContext {
  return {
    previous: structuredClone(previous),
    config: structuredClone(previous.checkpoint),
    before: {
      id: initial.id,
      sequence: initial.sequence,
      closeTime: initial.closeTime,
    },
    envelope: xdr.LedgerCloseMeta.fromXDR(envelope.toXDR()),
  };
}

function options(patch: Partial<CoreEnvOptions> = {}): CoreEnvOptions {
  return {
    ...structuredClone(config.options),
    startupTimeoutMs: 2000,
    requestTimeoutMs: 5000,
    keepDirectory: false,
    ...patch,
  };
}

async function worlds(): Promise<string[]> {
  const values: string[] = [];
  for await (const entry of Deno.readDir(parent)) {
    if (entry.isDirectory && entry.name.startsWith("colibri-core-")) {
      values.push(entry.name);
    }
  }
  return values;
}

async function adminOrigin(): Promise<string> {
  const owned = await worlds();
  assertEquals(owned.length, 1);
  const cfg = await Deno.readTextFile(join(parent, owned[0], "core.cfg"));
  const match = /^HTTP_PORT=(\d+)$/m.exec(cfg);
  assert(match);
  return `http://127.0.0.1:${match[1]}`;
}

async function checked(
  name: string,
  action: () => Promise<void>,
): Promise<void> {
  try {
    assertEquals(await worlds(), []);
    await action();
    assertEquals(await worlds(), []);
    assertEquals(JSON.stringify(previous), savedParent);
    assertEquals(await Deno.readTextFile(config.statePath), encodedParent);
    completed.push(name);
  } catch (error) {
    failures.push(name);
    throw error;
  }
}

async function delta(candidate: FixtureCandidate) {
  const captured = await candidate.capture([key]);
  assertEquals(captured.entries.length, 1);
  assertEquals(captured.entries[0].entry, null);
  const result = await accountDelta(captured, identity.xdrAccountId(), 17n);
  assert(result.success);
  assertEquals(result.entries.length, 1);
  return result;
}

describe("P29 native account fixture failure boundaries", () => {
  afterAll(async () => {
    await Deno.writeTextFile(
      config.outputPath,
      JSON.stringify(
        {
          status: completed.length === 7 && failures.length === 0
            ? "PASS"
            : "INCOMPLETE",
          completed,
          failures,
          protocol: 29,
          realNativeCases: 6,
          controlledProcessCases: 1,
          rpcServiceStarted: false,
          remainingWorlds: await worlds(),
          parentUnchanged: JSON.stringify(previous) === savedParent &&
            await Deno.readTextFile(config.statePath) === encodedParent,
        },
        null,
        2,
      ) + "\n",
    );
  });

  it("rejects a wrong native executable version and removes its staged world", () =>
    checked("version", async () => {
      await assertRejects(
        () =>
          FixtureCandidate.create(
            context(),
            options({
              manifest: { ...config.options.manifest, version: "v29.0.1" },
            }),
          ),
        ERROR.EXECUTABLE_MISMATCH,
        "version differs",
      );
    }));

  it("rejects network, sequence and time mismatches before publishing a candidate", () =>
    checked("identity", async () => {
      for (const mode of ["network", "sequence", "time"] as const) {
        const current = context();
        if (mode === "sequence") current.before.sequence++;
        if (mode === "time") {
          current.before.closeTime = String(
            BigInt(current.before.closeTime) + 1n,
          );
        }
        const original = globalThis.fetch;
        using _fault = stub(globalThis, "fetch", async (input, init) => {
          const url = new URL(
            input instanceof Request ? input.url : String(input),
          );
          assertEquals(url.origin, await adminOrigin());
          const response = await original(input, init);
          if (mode !== "network" || url.pathname !== "/info") return response;
          const body = await response.json();
          body.info.network = "deliberately wrong private network observation";
          return Response.json(body);
        });
        await assertRejects(
          () => FixtureCandidate.create(current, options()),
          ERROR.INVALID_CHECKPOINT,
          "changed network, ledger or time",
        );
        assertEquals(await worlds(), []);
      }
    }));

  it("fails closed when the expected checkpoint hash never becomes ready", () =>
    checked("readiness", async () => {
      const current = context();
      current.before.id = "de".repeat(32);
      await assertRejects(
        () => FixtureCandidate.create(current, options()),
        ERROR.PROCESS_FAILURE,
        "readiness deadline",
      );
    }));

  it("owns cleanup after an early process exit (controlled executable, no Core execution)", () =>
    checked("process-exit", async () => {
      const binary = join(parent, "controlled-exit-core.sh");
      const program =
        '#!/bin/sh\nif [ "$1" = version ]; then echo v29.0.0; else exit 3; fi\n';
      await Deno.writeTextFile(binary, program, { mode: 0o700 });
      try {
        const failure = await assertRejects(
          () =>
            FixtureCandidate.create(
              context(),
              options({
                binary,
                manifest: {
                  ...config.options.manifest,
                  sha256: digest(program),
                  provenance: {
                    repository: "https://github.com/stellar/stellar-core",
                    revision: "controlled-process-exit",
                    qualification:
                      "Process ownership boundary double only; this script does not execute Stellar Core.",
                  },
                },
              }),
            ),
          ERROR.PROCESS_FAILURE,
          "candidate exited",
        );
        assert(
          failure.cause && typeof failure.cause === "object" &&
            "code" in failure.cause,
        );
        assertEquals(failure.cause.code, 3);
      } finally {
        await Deno.remove(binary);
      }
    }));

  it("recovers from transient readiness failure and exposes HTTP or native admin errors", () =>
    checked("admin", async () => {
      const original = globalThis.fetch;
      let transient = true, mode: "http" | "exception" = "http";
      using _fault = stub(globalThis, "fetch", async (input, init) => {
        const url = new URL(
          input instanceof Request ? input.url : String(input),
        );
        assertEquals(url.origin, await adminOrigin());
        if (url.pathname === "/info" && transient) {
          transient = false;
          return new Response("controlled transient readiness refusal", {
            status: 503,
          });
        }
        if (url.pathname === "/controlled-error") {
          return mode === "http"
            ? new Response("controlled admin HTTP failure", { status: 503 })
            : Response.json({ exception: "controlled native exception" });
        }
        return await original(input, init);
      });
      const candidate = await FixtureCandidate.create(context(), options());
      try {
        await assertRejects(
          () => candidate.api("controlled-error"),
          ERROR.ADMIN_FAILURE,
          "HTTP failure",
        );
        mode = "exception";
        await assertRejects(
          () => candidate.api("controlled-error"),
          ERROR.ADMIN_FAILURE,
          "controlled native exception",
        );
        assertEquals(
          (await candidate.api("info")).info?.ledger?.hash,
          initial.id,
        );
        assertEquals((await candidate.capture([key])).entries[0].entry, null);
      } finally {
        await candidate.dispose();
      }
    }));

  it("rejects every malformed import receipt before any native mutation or publication", () =>
    checked("import-receipts", async () => {
      const candidate = await FixtureCandidate.create(context(), options());
      try {
        const change = await delta(candidate);
        const goodShape = {
          oldHash: initial.id,
          newHash: "de".repeat(32),
          ledger: initial.sequence,
          closeTime: Number(initial.closeTime),
          requiresRestart: true,
        };
        const bad = [
          { newHash: undefined },
          { newHash: "not-a-hash" },
          { newHash: initial.id },
          { oldHash: "ab".repeat(32) },
          { ledger: initial.sequence + 1 },
          { closeTime: Number(initial.closeTime) + 1 },
          { requiresRestart: false },
        ];
        for (const patch of bad) {
          const original = globalThis.fetch;
          using _fault = stub(globalThis, "fetch", async (input, init) => {
            const url = new URL(
              input instanceof Request ? input.url : String(input),
            );
            assertEquals(url.origin, await adminOrigin());
            if (url.pathname === "/colibri-import-delta") {
              return Response.json({ ...goodShape, ...patch });
            }
            return await original(input, init);
          });
          await assertRejects(
            () => candidate.apply(change),
            ERROR.INVALID_METADATA,
            "Invalid native fixture delta receipt",
          );
          assertEquals(
            (await candidate.api("info")).info?.ledger?.hash,
            initial.id,
          );
          assertEquals((await candidate.capture([key])).entries[0].entry, null);
        }
      } finally {
        await candidate.dispose();
      }
    }));

  it("refuses publication when actual Core read-back differs from the supplied expected effects", () =>
    checked("read-back", async () => {
      const candidate = await FixtureCandidate.create(context(), options());
      try {
        const change = await delta(candidate);
        const correct = change.entries[0].after;
        assert(correct?.data.type === "account");
        const mismatched = new xdr.LedgerEntry({
          ...correct,
          data: xdr.LedgerEntryData.account(
            new xdr.AccountEntry({ ...correct.data.value, balance: 18n }),
          ),
        });
        await assertRejects(
          () =>
            candidate.apply({
              changes: change.changes,
              entries: [{ ...change.entries[0], after: mismatched }],
            }),
          ERROR.INVALID_CHECKPOINT,
          "entries differ from host effects",
        );
        // The real Rust delta inserted 17 into this disposable native world. The
        // conflicting expected value is rejected before a snapshot is published.
        const actual = (await candidate.capture([key])).entries[0].entry;
        assert(actual?.data.type === "account");
        assertEquals(actual.data.value.balance, 17n);
        assertEquals(actual.toXDR(), correct.toXDR());
        const head = (await candidate.api("info")).info?.ledger;
        assert(head);
        assert(head.hash !== initial.id);
        assertEquals(head.num, initial.sequence);
        assertEquals(String(head.closeTime), initial.closeTime);
      } finally {
        await candidate.dispose();
      }
    }));
});
