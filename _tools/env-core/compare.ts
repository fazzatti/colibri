import { assert } from "@std/assert";
import { LocalSigner } from "@colibri/core";
import { currentEngine } from "@colibri/test-tooling/env";
import { host28Engine } from "@colibri/test-ledger-engines";
import { hash, Keypair } from "stellar-sdk";
import { createRpcScenarioProvider } from "colibri-internal/tests/env-scenarios/rpc.ts";
import { createEnvProvider } from "colibri-internal/tests/env-scenarios/env.ts";
import { clientScenarios } from "colibri-internal/tests/env-scenarios/clients.ts";
import {
  compareScenario,
  runScenario,
} from "colibri-internal/tests/env-scenarios/harness.ts";
import {
  type ScenarioId,
  scenarioInventory,
} from "colibri-internal/tests/env-scenarios/inventory.ts";
import type {
  CanonicalSetup,
  ScenarioRun,
} from "colibri-internal/tests/env-scenarios/types.ts";

const [url, protocolText, image, output, requested] = Deno.args;
const protocol = Number(protocolText);
assert(protocol === 28 || protocol === 29);
assert(
  output && image && url && requested,
  "Explicit fixture URL, protocol, image identity and output path are required",
);
const ids = requested.split(",") as ScenarioId[];
assert(
  ids.length === 1 &&
    ids.every((id) => scenarioInventory.some((s) => s.id === id)),
  "Supply exactly one scenario and a fresh native fixture; never reuse contract state across cases",
);
const passphrase = "Standalone Network ; February 2017";
const root = LocalSigner.fromKeypair(
  Keypair.fromRawEd25519Seed(hash(new TextEncoder().encode(passphrase))),
  true,
);
const profile = protocol === 28 ? host28Engine : currentEngine;
const rows: Array<{
  id: ScenarioId;
  native: ScenarioRun;
  portableSetup: "captured-native-setup" | "original-portable-storage-fixture";
  portable: ScenarioRun;
  comparison: ReturnType<typeof compareScenario> | {
    status: string;
    reason: string;
  };
}> = [];
const encode = (v: unknown) =>
  JSON.stringify(v, (_, x) => typeof x === "bigint" ? x.toString() : x, 2) +
  "\n";
try {
  for (const id of ids) {
    let canonical: CanonicalSetup | undefined;
    const native = await runScenario(
      id,
      createRpcScenarioProvider({
        url,
        protocol,
        image,
        networkPassphrase: passphrase,
        fundingSigner: root,
        canonicalSetup: (setup) => {
          canonical = setup;
        },
      }),
      clientScenarios[id]!,
    );
    await Deno.writeTextFile(`${output}/${id}-native.json`, encode(native));
    assert(
      canonical,
      `${id}: native setup did not complete; do not invent a replay baseline`,
    );
    await Deno.writeTextFile(
      `${output}/${id}-canonical.json`,
      encode(canonical),
    );
    // Native RPC has no direct storage/clock fixture controls for these cases.
    // Run the unchanged portable case with its declared bounded fixture instead
    // of pretending stock native TTL values satisfy those preconditions.
    const portableSetup = native.status === "unsupported" &&
        ["C06", "C07", "C08", "C09", "C10", "C11"].includes(id)
      ? "original-portable-storage-fixture" as const
      : "captured-native-setup" as const;
    const portable = await runScenario(
      id,
      createEnvProvider(
        profile,
        portableSetup === "captured-native-setup"
          ? { canonicalSetup: canonical }
          : { networkPassphrase: passphrase },
      ),
      clientScenarios[id]!,
    );
    await Deno.writeTextFile(`${output}/${id}-portable.json`, encode(portable));
    const comparison = native.status === "pass" && portable.status === "pass"
      ? compareScenario(native, portable)
      : {
        status: "not-comparable",
        reason:
          "At least one backend has unsupported, blocked or failing required assertions",
      };
    rows.push({ id, native, portable, comparison, portableSetup });
    await Deno.writeTextFile(
      `${output}/matrix.json`,
      encode({
        protocol,
        requested: ids,
        rows,
        unexecuted: scenarioInventory.filter((s) =>
          !rows.some((r) => r.id === s.id)
        ).map((s) => s.id),
        scope:
          "Unchanged common scenarios; native setup replayed where comparable. Unsupported native storage cases use the original bounded portable fixture and are never comparison passes. Native Core/RPC is actual RPC; exact Linux restoration is not qualified.",
      }),
    );
    console.log(
      JSON.stringify({
        id,
        protocol,
        native: native.status,
        portable: portable.status,
        comparison: comparison.status,
        nativeReason: native.reason,
        portableReason: portable.reason,
      }),
    );
  }
} finally {
  root.destroy();
}
