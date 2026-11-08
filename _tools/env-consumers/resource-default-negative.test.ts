/** Compare original signed admissions through retained old and current packages. */
import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import { readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import process from "node:process";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import type * as SDK from "stellar-sdk";
import type * as Portable from "@colibri/test-tooling/env";
import type * as Historical from "@colibri/test-ledger-engines";

interface Plan {
  oldConsumer: string;
  currentConsumer: string;
  wasmPath: string;
  expectedEngines: Record<string, Record<string, string>>;
}
const [planPath, outputPath] = process.argv.slice(2);
assert(
  planPath && outputPath,
  "Supply the pinned package plan and receipt path",
);
const plan = JSON.parse(await readFile(planPath, "utf8")) as Plan;
const sdk = await import(
  pathToFileURL(resolve(
    plan.currentConsumer,
    "node_modules/@stellar/stellar-sdk/lib/esm/index.js",
  )).href
) as typeof SDK;
const { hash, Operation, TransactionBuilder, xdr } = sdk;
const originalWasm = new Uint8Array(await readFile(plan.wasmPath));

function uleb(value: number): number[] {
  const bytes = [];
  do {
    const byte = value & 127;
    value = Math.floor(value / 128);
    bytes.push(byte | (value ? 128 : 0));
  } while (value);
  return bytes;
}

function paddedWasm(target: number): Uint8Array {
  const name = new TextEncoder().encode("default_resource_negative_control");
  const prefix = [...uleb(name.length), ...name];
  for (let width = 1; width <= 5; width++) {
    const payload = target - originalWasm.length - 1 - width;
    if (payload < prefix.length || uleb(payload).length !== width) continue;
    const result = new Uint8Array(target);
    result.set(originalWasm);
    result.set([0, ...uleb(payload), ...prefix], originalWasm.length);
    assert(WebAssembly.validate(result), "Padding must preserve valid WASM");
    return result;
  }
  throw new Error("Cannot encode exact valid upload boundary");
}

async function packages(directory: string) {
  const root = resolve(directory, "node_modules/@colibri");
  return {
    portable: await import(
      pathToFileURL(resolve(
        root,
        "test-tooling/esm/implementation/test-tooling/env/index.js",
      )).href
    ) as typeof Portable,
    historical: await import(
      pathToFileURL(resolve(
        root,
        "test-ledger-engines/esm/implementation/test-ledger-engines/mod.js",
      )).href
    ) as typeof Historical,
  };
}

test("Fresh defaults reject the unchanged oversized upload admitted by old defaults", async () => {
  const oldPackages = await packages(plan.oldConsumer);
  const currentPackages = await packages(plan.currentConsumer);
  const rows: Record<string, unknown>[] = [];
  for (const protocol of [28, 29]) {
    const worlds: { label: "old" | "current"; env: Portable.Env }[] = [];
    try {
      for (
        const [label, modules] of [
          ["old", oldPackages],
          ["current", currentPackages],
        ] as const
      ) {
        const profile = protocol === 28
          ? modules.historical.host28Engine
          : modules.portable.currentEngine;
        assert.equal(profile.sha256, plan.expectedEngines[label][protocol]);
        const env = await modules.portable.Env.create({
          profile,
          seed: "original-default-resource-negative",
        });
        worlds.push({ label, env });
      }
      const [old, current] = worlds;
      const accounts = await Promise.all(
        worlds.map(({ env }) =>
          env.accounts.create({
            name: "source",
            balanceStroops: 10_000_000_000n,
          })
        ),
      );
      assert.equal(accounts[0].address, accounts[1].address);
      assert.equal(old.env.networkPassphrase, current.env.networkPassphrase);
      const accountBefore = await old.env.accounts.get(accounts[0].address);
      assert(accountBefore?.data.type === "account");
      assert.equal(
        accountBefore.toXDR("base64"),
        (await current.env.accounts.get(accounts[1].address))?.toXDR("base64"),
        "The original source ledger entry must match before both validations",
      );
      const cases = [
        {
          name: "ordinary-valid-canary",
          wasm: originalWasm,
          currentAccepts: true,
        },
        {
          name: "oversized-valid-wasm",
          wasm: paddedWasm(131073),
          currentAccepts: false,
        },
      ];
      for (const item of cases) {
        const operation = Operation.uploadContractWasm({ wasm: item.wasm });
        const envelope: SDK.Transaction = new TransactionBuilder(
          new sdk.Account(
            accounts[0].address,
            accountBefore.data.value.seqNum.toString(),
          ),
          { networkPassphrase: old.env.networkPassphrase, fee: "1000100" },
        ).addOperation(operation).setTimeout(0).setSorobanData(
          new sdk.SorobanDataBuilder()
            .setResources(5_000_000, 0, 0)
            .setResourceFee(1_000_000n)
            .setReadWrite([xdr.LedgerKey.contractCode(
              new xdr.LedgerKeyContractCode({ hash: hash(item.wasm) }),
            )]).build(),
        ).build();
        envelope.sign(accounts[0].keypair);
        const bytes: Uint8Array = envelope.toEnvelope().toXDR();
        const results: {
          label: string;
          accepted: boolean;
          engineSha256: string;
          configurationKind: string;
          resultXdr: string | null;
          stateUnchanged: boolean;
          strictAuthentication: boolean;
        }[] = [];
        rows.push({
          protocol,
          name: item.name,
          wasmBytes: item.wasm.length,
          envelopeBytes: bytes.length,
          envelopeXdr: Buffer.from(bytes).toString("base64"),
          envelopeSha256: Buffer.from(hash(bytes)).toString("hex"),
          originalSourceXdr: accountBefore.toXDR("base64"),
          originalEnvelopePreserved: true,
          results,
        });
        const saveProgress = () =>
          writeFile(
            outputPath + ".partial.json",
            JSON.stringify(
              {
                status: "PARTIAL_ORIGINAL_INPUTS_AND_OBSERVED_VALIDATIONS",
                rows,
              },
              null,
              2,
            ) + "\n",
          );
        await saveProgress();
        for (const { label, env } of worlds) {
          const before = await env.snapshots.capture();
          const validation = await env.transactions.validate(
            xdr.TransactionEnvelope.fromXDR(bytes),
          );
          const stateUnchanged = Buffer.from(
            (await env.snapshots.capture()).bytes,
          ).equals(Buffer.from(before.bytes));
          const strictAuthentication =
            env.inspect().config.envelope_auth === "enforce" &&
            env.inspect().config.contract_auth === "enforce";
          results.push({
            label,
            accepted: validation.accepted,
            engineSha256: env.profile.sha256,
            configurationKind:
              (await env.testing.network.getConfiguration()).kind,
            resultXdr: validation.accepted
              ? null
              : validation.transactionResult.toXDR("base64"),
            stateUnchanged,
            strictAuthentication,
          });
          await saveProgress();
          assert.equal(
            validation.accepted,
            label === "old" || item.currentAccepts,
          );
          assert(stateUnchanged);
          assert(strictAuthentication);
          if (!validation.accepted) {
            // Actual Core's valid-upload-above admission witness uses txFailed,
            // not the declaration-validation txSorobanInvalid result.
            assert.equal(validation.transactionResult.result.type, "txFailed");
            assert.equal(validation.transactionResult.feeCharged, 0n);
          }
        }
        assert.deepEqual(envelope.toEnvelope().toXDR(), bytes);
      }
    } finally {
      for (const { env } of worlds.reverse()) await env.dispose();
    }
  }
  assert.equal(rows.length, 4);
  await writeFile(
    outputPath,
    JSON.stringify(
      {
        status:
          "PASS_ORIGINAL_SIGNED_OLD_DEFAULT_TRANSACTION_NEGATIVE_CONTROLS",
        rows,
        scope:
          "Pure admission through old/current public packages; no application or actual-Core claim",
        defaultsOverridden: false,
        fullTaskAccepted: false,
      },
      null,
      2,
    ) + "\n",
  );
});
