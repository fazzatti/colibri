/** Original Core resource inputs through SDK simulation, queueing and both RPC transports. */
import { assert, assertEquals, assertRejects } from "@std/assert";
import { recordColibriTests } from "colibri-internal/tests/recorder/suite.ts";
import { host28Engine } from "@colibri/test-ledger-engines";
import { rpc, StrKey, Transaction, xdr } from "stellar-sdk";
import { Env } from "@/env/env.ts";
import * as ERROR from "@/env/error.ts";
import { b64, hex, sha } from "@/env/engine/codec.ts";
import {
  createEngineProfile,
  currentEngine,
  type EngineManifest,
} from "@/env/engine/profiles.ts";
import type { EngineProfile } from "@/env/engine/types.ts";
import { RpcModel } from "@/env/rpc/index.ts";
import { type RpcListener, serveRpc } from "@/env/rpc/node/index.ts";

interface Context {
  protocol: number;
  headerXdr: string;
  configuration: string[];
}
interface Witness {
  stage: "admission" | "application";
  protocol: number;
  name: string;
  context: string;
  envelopeXdr: string;
  envelopeSha256: string;
  sourceBefore: string;
  headerXdr?: string;
  closedHeaderXdr?: string;
  coreStatus?: "SUCCESS" | "FAILED";
  resultXdr?: string;
  sourceAfter?: string;
  codeAfter?: string | null;
  ttlAfter?: string | null;
}
const packed = await Deno.readFile(
  new URL(import.meta.resolve(
    "colibri-internal/env-engine/fixtures/mainnet-resource-core-reference.json",
  )),
);
assertEquals(
  hex(sha(packed)),
  "b52890eb9b157ab711bd243700ec2dd61e3bc85f47f37b7cb2ef53f476a9a9bb",
);
const corpus = JSON.parse(new TextDecoder().decode(packed)) as {
  coreRevision: string;
  coreSha256: string;
  networkPassphrase: string;
  contexts: Record<string, Context>;
  cases: Witness[];
};
assertEquals(corpus.coreRevision, "a9d72b0cac3a89ebbcf926af449ac73089e0f8f7");
assertEquals(
  corpus.coreSha256,
  "380ab48642bd5ad59f6c3e9fce51413ebc03981c4c4b37917d68104121333e14",
);
const root = Deno.env.get("COLIBRI_CONTRACT_AUTH_ARTIFACT_ROOT");
const profiles = root
  ? await Promise.all(([[28, "28-0-2"], [29, "29-0-1"]] as const).map(
    async ([protocol, version]) => {
      const stem = `${root}/artifacts-p${protocol}/host-${version}`;
      const manifest = JSON.parse(
        await Deno.readTextFile(stem + ".json"),
      ) as EngineManifest;
      assertEquals(manifest.protocol, protocol);
      const bytes = await Deno.readFile(stem + ".wasm.gz");
      return createEngineProfile(manifest, () => Promise.resolve(b64(bytes)));
    },
  ))
  : [host28Engine, currentEngine];
const { describe, it } = recordColibriTests(import.meta.url);

async function fixture(profile: EngineProfile, row: Witness) {
  const env = await Env.create({
    profile,
    networkPassphrase: corpus.networkPassphrase,
  });
  try {
    const context = corpus.contexts[row.context];
    const opening = xdr.LedgerHeader.fromXDR(
      row.headerXdr ?? context.headerXdr,
      "base64",
    );
    assertEquals(opening.ledgerVersion, profile.protocol);
    await env.testing.ledger.set({
      sequence: opening.ledgerSeq,
      timestamp: opening.scpValue.closeTime,
    });
    await env.testing.network.configure({
      base_fee: BigInt(opening.baseFee),
      base_reserve: BigInt(opening.baseReserve),
    });
    const settings = context.configuration.map((s) =>
      xdr.LedgerEntry.fromXDR(s, "base64")
    );
    await env.testing.network.loadConfiguration({
      configSettingEntries: settings.map((entry) => {
        assert(entry.data.type === "configSetting");
        return entry.data.value;
      }),
      ledgerEntries: settings,
      provenance: {
        label: "Original Core transaction-resource RPC phase witness",
        ledger: opening.ledgerSeq,
      },
    });
    const before = xdr.LedgerEntry.fromXDR(row.sourceBefore, "base64");
    assert(before.data.type === "account");
    await env.accounts.import(before);
    const address = StrKey.encodeEd25519PublicKey(
      before.data.value.accountId.value.toBytes(),
    );
    const envelope = xdr.TransactionEnvelope.fromXDR(row.envelopeXdr, "base64");
    assertEquals(hex(sha(envelope.toXDR())), row.envelopeSha256);
    const transaction = new Transaction(envelope, corpus.networkPassphrase);
    return { env, opening, address, envelope, transaction };
  } catch (error) {
    await env.dispose();
    throw error;
  }
}

for (const profile of profiles) {
  const rows = corpus.cases.filter((r) =>
    r.protocol === profile.protocol && r.stage === "application"
  );
  assertEquals(rows.length, 6);
  for (const carrier of ["memory", "http"] as const) {
    describe(`Original Core resource phases P${profile.protocol} via ${carrier}`, () => {
      for (const row of rows) {
        it(`${row.name}: pure estimate, original submission, exact Core result and state`, async () => {
          const f = await fixture(profile, row);
          let model: RpcModel | undefined;
          let listener: RpcListener | undefined;
          try {
            const initial = await f.env.snapshots.capture();
            const directEstimate = await f.env.transactions.simulate(
              f.envelope,
            );
            assertEquals(
              (await f.env.snapshots.capture()).bytes,
              initial.bytes,
            );
            model = new RpcModel(f.env, { autoClose: false });
            listener = carrier === "http"
              ? await serveRpc(model, { hostname: "127.0.0.1", port: 0 })
              : undefined;
            const server = listener
              ? new rpc.Server(listener.url, { allowHttp: true })
              : model.server;
            const before = await model.snapshots.capture();
            const estimate = await server.simulateTransaction(f.transaction);
            assert(
              rpc.Api.isSimulationSuccess(estimate),
              JSON.stringify(estimate),
            );
            assertEquals(
              estimate.transactionData.build().toXDR(),
              directEstimate.transactionData.toXDR(),
            );
            assertEquals(
              BigInt(estimate.minResourceFee),
              directEstimate.resourceFee,
            );
            assertEquals(await model.snapshots.capture(), before);
            const sent = await server.sendTransaction(f.transaction);
            assertEquals(sent.status, "PENDING");
            assertEquals(sent.hash, hex(f.transaction.hash()));
            assertEquals(
              (await f.env.accounts.get(f.address))?.toXDR("base64"),
              row.sourceBefore,
            );
            const pending = await model.snapshots.capture();
            assertEquals(pending.pending.length, 1);
            assertEquals(pending.pending[0].envelope, row.envelopeXdr);
            assert(row.closedHeaderXdr && row.resultXdr && row.sourceAfter);
            const closed = xdr.LedgerHeader.fromXDR(
              row.closedHeaderXdr,
              "base64",
            );
            assertEquals(closed.ledgerSeq, f.opening.ledgerSeq + 1);
            const close = await model.close({
              timestamp: closed.scpValue.closeTime,
            });
            assertEquals(close.included, [sent.hash]);
            const found = await server.getTransaction(sent.hash);
            assert(found.status === "SUCCESS" || found.status === "FAILED");
            assertEquals(found.status, row.coreStatus);
            assertEquals(found.resultXdr.toXDR("base64"), row.resultXdr);
            assertEquals(found.envelopeXdr.toXDR("base64"), row.envelopeXdr);
            assertEquals(
              (await f.env.accounts.get(f.address))?.toXDR("base64"),
              row.sourceAfter,
            );
            assert(f.envelope.type === "envelopeTypeTx");
            const operation = f.envelope.value.tx.operations[0].body;
            assert(operation.type === "invokeHostFunction");
            assert(
              operation.value.hostFunction.type ===
                "hostFunctionTypeUploadContractWasm",
            );
            const codeKey = xdr.LedgerKey.contractCode(
              new xdr.LedgerKeyContractCode({
                hash: sha(operation.value.hostFunction.value),
              }),
            );
            const [stored] = await f.env.storage.inspect([codeKey]);
            if (row.codeAfter) {
              assert(stored.state === "live");
              assertEquals(stored.entry.toXDR("base64"), row.codeAfter);
              assertEquals(stored.ttlEntry?.toXDR("base64"), row.ttlAfter);
            } else assertEquals(stored.state, "missing");
            const settled = await model.snapshots.capture();
            await model.snapshots.restore(
              await model.snapshots.import(
                await model.snapshots.export(settled),
              ),
            );
            assertEquals(await model.snapshots.capture(), settled);
            assertEquals(f.transaction.toXDR(), row.envelopeXdr);
            assertEquals(f.env.inspect().config.envelope_auth, "enforce");
            assertEquals(f.env.inspect().config.contract_auth, "enforce");
          } finally {
            await listener?.close();
            if (model) await model.dispose();
            else await f.env.dispose();
          }
        });
      }
      it("rechecks a changed instruction ceiling without rewriting or charging the queued original", async () => {
        const row = rows.find((r) => r.name === "upload-success")!;
        const f = await fixture(profile, row);
        let model: RpcModel | undefined;
        let listener: RpcListener | undefined;
        try {
          model = new RpcModel(f.env, { autoClose: false });
          listener = carrier === "http"
            ? await serveRpc(model, { hostname: "127.0.0.1", port: 0 })
            : undefined;
          const server = listener
            ? new rpc.Server(listener.url, { allowHttp: true })
            : model.server;
          const sent = await server.sendTransaction(f.transaction);
          assertEquals(sent.status, "PENDING");
          assert(f.envelope.type === "envelopeTypeTx");
          const data = f.envelope.value.tx.ext;
          assert(data.type === "sorobanData");
          assert(data.value.resources.instructions > 20_000);
          const selected = await f.env.testing.network.getConfiguration();
          const lowered = Math.floor(data.value.resources.instructions / 2);
          await f.env.testing.network.loadConfiguration({
            configSettingEntries: selected.configSettingEntries.map((s) =>
              s.type === "configSettingContractComputeV0"
                ? xdr.ConfigSettingEntry.configSettingContractComputeV0(
                  new xdr.ConfigSettingContractComputeV0({
                    ...s.value.toXdrObject(),
                    txMaxInstructions: BigInt(lowered),
                  }),
                )
                : s
            ),
            provenance: {
              label: "Explicit post-admission instruction ceiling regression",
            },
          });
          const before = (await f.env.accounts.get(f.address))!.toXDR();
          const close = await model.close();
          assertEquals(close.included, []);
          assertEquals(close.remaining, []);
          assertEquals(
            (await server.getTransaction(sent.hash)).status,
            rpc.Api.GetTransactionStatus.NOT_FOUND,
          );
          assertEquals((await f.env.accounts.get(f.address))!.toXDR(), before);
          assertEquals(f.transaction.toXDR(), row.envelopeXdr);
          // This is a public phase regression, not yet an additional actual-Core upgrade comparison.
        } finally {
          await listener?.close();
          if (model) await model.dispose();
          else await f.env.dispose();
        }
      });
    });
  }
}

const guest = await Deno.readFile(
  new URL(
    import.meta.resolve("colibri-internal/env-engine/fixtures/contract.wasm"),
  ),
);
for (const profile of profiles) {
  describe(`Overlapping resource controls P${profile.protocol}`, () => {
    it("keeps budgets, counters and writes isolated while both world scopes are active", async () => {
      const a = await Env.create({ profile, seed: "resource-isolation-a" });
      const b = await Env.create({ profile, seed: "resource-isolation-b" });
      try {
        const first = await a.contracts.deploy({
          code: await a.contracts.install(guest),
        });
        const second = await b.contracts.deploy({
          code: await b.contracts.install(guest),
        });
        const beforeA = await a.snapshots.capture(),
          beforeB = await b.snapshots.capture();
        let entered = 0, release!: () => void;
        const barrier = new Promise<void>((resolve) => {
          release = resolve;
        });
        const gate = async () => {
          if (++entered === 2) release();
          await barrier;
        };
        let timer: ReturnType<typeof setTimeout> | undefined;
        const jobs = [
          a.testing.budget.withLimits(
            { cpuInstructions: 0 },
            async (scope) => {
              await gate();
              await assertRejects(() =>
                scope.contracts.invoke({
                  contract: first.address,
                  method: "put",
                  args: [xdr.ScVal.scvU32(71)],
                }), ERROR.HostExecutionError);
            },
          ),
          b.testing.budget.withLimits(
            { cpuInstructions: 400_000_000 },
            async (scope) => {
              await gate();
              assertEquals(
                (await scope.contracts.invoke({
                  contract: second.address,
                  method: "put",
                  args: [xdr.ScVal.scvU32(83)],
                })).value,
                83,
              );
            },
          ),
        ];
        try {
          await Promise.race([
            Promise.all(jobs),
            new Promise<never>((_, reject) => {
              timer = setTimeout(
                () =>
                  reject(
                    new Error("Independent budget scopes did not overlap"),
                  ),
                5_000,
              );
            }),
          ]);
        } finally {
          release();
          if (timer !== undefined) clearTimeout(timer);
          await Promise.allSettled(jobs);
        }
        assertEquals(entered, 2);
        assertEquals((await a.snapshots.capture()).bytes, beforeA.bytes);
        assert(
          (await b.snapshots.capture()).bytes.some((v, i) =>
            v !== beforeB.bytes[i]
          ),
        );
        assertEquals(
          (await b.testing.network.getConfiguration()).executionBudgetOverride,
          null,
        );
        assertEquals(
          (await a.testing.network.getConfiguration()).executionBudgetOverride,
          null,
        );
        assertEquals(a.inspect().config.envelope_auth, "enforce");
        assertEquals(b.inspect().config.contract_auth, "enforce");
      } finally {
        await a.dispose();
        await b.dispose();
      }
    });
  });
}
