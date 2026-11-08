import { assertEquals } from "@std/assert";
import { LocalSigner } from "@colibri/core";
import { Keypair } from "stellar-sdk";
import {
  definition,
  type ScenarioId,
  scenarioInventory,
} from "colibri-internal/tests/env-scenarios/inventory.ts";
import type {
  JsonValue,
  ProviderFactory,
  ScenarioContext,
  ScenarioRun,
} from "colibri-internal/tests/env-scenarios/types.ts";

/** Exact JSON representation; integer precision and byte identity are retained. */
export function jsonValue(value: unknown): JsonValue {
  if (typeof value === "bigint") return { bigint: value.toString() };
  if (value instanceof Uint8Array) {
    return {
      bytesHex: Array.from(value, (v) => v.toString(16).padStart(2, "0")).join(
        "",
      ),
    };
  }
  if (value instanceof Map) {
    return {
      map: Array.from(
        value,
        ([key, entry]) => [jsonValue(key), jsonValue(entry)],
      ),
    };
  }
  if (Array.isArray(value)) return value.map(jsonValue);
  if (value === undefined) return { undefined: true };
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value).map(([key, entry]) => [key, jsonValue(entry)]),
    );
  }
  if (
    value === null || typeof value === "string" || typeof value === "boolean" ||
    typeof value === "number"
  ) return value;
  throw new Error(`Unrecordable scenario observation: ${typeof value}`);
}

export async function runScenario(
  id: ScenarioId,
  factory: ProviderFactory,
  execute: (context: ScenarioContext) => Promise<void>,
): Promise<ScenarioRun> {
  const provider = await factory(id);
  // Public deterministic fixture seeds; never real or public-network keys.
  const signers = [31, 32, 33].map((byte) => {
    const seed = new Uint8Array(32).fill(byte);
    seed[31] = Number(id.slice(1));
    return LocalSigner.fromKeypair(Keypair.fromRawEd25519Seed(seed), true);
  });
  const required = definition(id).checks;
  const run: ScenarioRun = {
    id,
    provider: provider.identity,
    status: "blocked",
    checks: [],
    missingChecks: [...required],
    unsupportedChecks: {},
    facts: {},
    raw: {},
  };
  try {
    const accounts = [];
    for (const signer of signers) {
      accounts.push(
        await provider.registerAccount({
          address: signer.publicKey(),
          // C14 must make a uint32 inclusion bid larger than the funded balance.
          // This remains an ordinary canonical account balance above reserve.
          balanceStroops: id === "C14" ? 100_0000000n : 1_000_0000000n,
        }),
      );
    }
    run.raw.initialAccounts = jsonValue(accounts);
    await execute({
      provider,
      source: signers[0],
      admin: signers[1],
      stranger: signers[2],
      accounts,
      run,
      check(name, actual, expected) {
        if (!required.some((item) => item === name)) {
          throw new Error(`Unregistered assertion ${id}/${name}`);
        }
        run.facts[name] = jsonValue(actual);
        assertEquals(actual, expected, `${id}/${name}`);
        if (!run.checks.includes(name)) run.checks.push(name);
      },
      unsupported(name, reason, evidence) {
        if (!required.some((item) => item === name)) {
          throw new Error(`Unregistered capability ${id}/${name}`);
        }
        run.unsupportedChecks[name] = reason;
        run.raw[`unsupported:${name}`] = jsonValue(evidence);
      },
    });
    run.missingChecks = required.filter((name) => !run.checks.includes(name));
    run.status = run.missingChecks.length === 0
      ? "pass"
      : run.missingChecks.every((name) => name in run.unsupportedChecks)
      ? "unsupported"
      : "blocked";
    if (run.status === "blocked") {
      run.reason = `Unexecuted required checks: ${
        run.missingChecks.join(", ")
      }`;
    }
    if (run.status === "unsupported") {
      run.reason = `Verified capability boundaries: ${
        run.missingChecks.join(", ")
      }`;
    }
  } catch (cause) {
    run.status = "drift";
    run.reason = cause instanceof Error
      ? `${cause.name}: ${cause.message}`
      : String(cause);
    run.raw.failure = jsonValue(
      cause instanceof Error
        ? { name: cause.name, message: cause.message, stack: cause.stack }
        : cause,
    );
    run.missingChecks = required.filter((name) => !run.checks.includes(name));
  } finally {
    for (const signer of signers) signer.destroy();
    await provider.dispose();
  }
  return run;
}

/** Complete accounting includes unimplemented cases; absent rows never become passes. */
export function accountForInventory(
  runs: readonly ScenarioRun[],
  provider: ScenarioRun["provider"],
) {
  const ids = new Set(runs.map((run) => run.id));
  if (ids.size !== runs.length) {
    throw new Error("Duplicate scenario executions in one provider report");
  }
  return scenarioInventory.map((entry): ScenarioRun =>
    runs.find((run) => run.id === entry.id) ?? {
      id: entry.id,
      provider,
      status: "blocked",
      checks: [],
      missingChecks: [...entry.checks],
      unsupportedChecks: {},
      facts: {},
      raw: {},
      reason:
        "Shared scenario implementation has not executed for this provider",
    }
  );
}

/** Compare explicit semantic observations exactly. Raw native/provider metadata remains attached. */
export function compareScenario(left: ScenarioRun, right: ScenarioRun) {
  const failures: string[] = [];
  if (left.id !== right.id) failures.push("scenario identity");
  if (left.status !== "pass" || right.status !== "pass") {
    failures.push("both providers must pass all required checks");
  }
  if (left.provider.protocol !== right.provider.protocol) {
    failures.push("protocol alignment");
  }
  if (left.provider.networkPassphrase !== right.provider.networkPassphrase) {
    failures.push("network signature domain alignment");
  }
  for (
    const key of new Set([
      ...Object.keys(left.facts),
      ...Object.keys(right.facts),
    ])
  ) {
    try {
      assertEquals(left.facts[key], right.facts[key]);
    } catch {
      failures.push(`facts.${key}`);
    }
  }
  return {
    id: left.id,
    status: failures.length ? "drift" as const : "pass" as const,
    failures,
    comparisonScope:
      "Required semantic observations; full transaction/metadata XDR and absolute ledger/ingestion origins are retained as raw provider evidence, not asserted byte-identical",
    feeParity:
      "unqualified: requires identical configuration, envelope resources and rent intervals",
    left,
    right,
  };
}
