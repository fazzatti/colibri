/** Compare rollback-only native application at INT32_MAX with the normal public Env. */
import { assert, assertEquals } from "@std/assert";
import { join } from "node:path";
import {
  Asset,
  Keypair,
  Operation,
  TransactionBuilder,
  xdr,
} from "stellar-sdk";
import { createEngineProfile, Env } from "@colibri/test-tooling/env";
import { CoreEnv, type CoreEnvOptions } from "@colibri/test-tooling/env/core";
import { b64, unb64 } from "colibri-env-internal/engine/codec.ts";
import {
  coreChangeGroups,
  coreMetadata,
} from "colibri-internal/tests/env/core-comparison.ts";
import { recordColibriTests } from "colibri-internal/tests/recorder/suite.ts";

interface Entry {
  keyXdr: string;
  entryXdr: string | null;
}
interface Probe {
  status: "SUCCESS" | "ERROR";
  error?: string;
  applied?: boolean;
  validationResultXdr?: string;
  resultXdr?: string;
  metadataXdr?: string;
  feeChangesXdr?: string;
  changesXdr?: string;
  sourceHeaderXdr?: string;
  applicationHeaderXdr?: string;
  beforeEntries?: Entry[];
  afterEntries?: Entry[];
  rolledBack?: boolean;
  ledgerClosed?: boolean;
  lclHash?: string;
  transactionHash?: string;
}
interface Config {
  synthetic: boolean;
  options: CoreEnvOptions;
  profileManifest: string;
  profileWasm: string;
  outputPath: string;
}
assert(Deno.args[0], "pinned native probe and private profile required");
const config = JSON.parse(await Deno.readTextFile(Deno.args[0])) as Config;
assertEquals(config.synthetic, true);
const profile = createEngineProfile(
  JSON.parse(await Deno.readTextFile(config.profileManifest)),
  async () => b64(await Deno.readFile(config.profileWasm)),
);
assertEquals(config.options.protocolVersion, profile.protocol);
assert(profile.protocol === 28 || profile.protocol === 29);
const MAX = 2_147_483_647;
const network = "Colibri isolated rollback-only INT32_MAX account application";
const key = (seed: number) =>
  Keypair.fromRawEd25519Seed(new Uint8Array(32).fill(seed));
const payer = key(231), destination = key(232);
const results: Record<string, unknown>[] = [];
const { describe, it, afterAll } = recordColibriTests(import.meta.url);
const entries = (values: readonly (xdr.LedgerEntry | null)[]) =>
  values.map((entry) => entry?.toXDR("base64") ?? null);
const entryMap = (rows: Entry[]) =>
  new Map(rows.map((row) => [row.keyXdr, row.entryXdr]));
const changes = (value: string) =>
  xdr.decodeArray(xdr.LedgerEntryChange, unb64(value));

describe(
  "Core" + profile.protocol + " rollback-only native INT32_MAX application",
  () => {
    afterAll(async () => {
      await Deno.writeTextFile(
        config.outputPath,
        JSON.stringify(
          {
            status: results.length === 2 ? "PASS" : "INCOMPLETE",
            protocol: profile.protocol,
            results,
            applicationLedger: MAX,
            nativeApplicationContext:
              "Explicit scratch header in uncommitted LedgerTxn",
            stockManualCloseGuardPreserved: true,
            fullLedgerCloseAtMaxProved: false,
            consensusOrHistoricalReachabilityProved: false,
            upstreamRpcQualified: false,
            fullTaskAccepted: false,
            publicArtifactsAdopted: false,
          },
          null,
          2,
        ) + "\n",
      );
    });
    for (const wrapped of [false, true]) {
      it(
        (wrapped ? "wrapped" : "ordinary") +
          " signed native application matches public effects and leaves the native root unchanged",
        async () => {
          const core = await CoreEnv.create({
            ...config.options,
            networkPassphrase: network,
            testingHighLimits: false,
            emitClassicEvents: true,
            keepDirectory: false,
          });
          let env: Env | undefined;
          const observe = async (
            phase: string,
            value: Record<string, unknown>,
          ) =>
            await Deno.writeTextFile(
              config.outputPath + ".observations.jsonl",
              JSON.stringify({
                protocol: profile.protocol,
                wrapped,
                phase,
                ...value,
              }) + "\n",
              { append: true },
            );
          try {
            await core.upgrade({ baseReserve: 5_000_000 });
            await core.close(BigInt(core.latest().closeTime) + 1n);
            await core.createAccount(payer, "100");
            // Preserve a real pre-close validation time at/after the source's
            // seqTime while the scratch application uses the next close time.
            const preparation = await core.close(
              BigInt(core.latest().closeTime) + 1n,
            );
            const preparationMeta = xdr.LedgerCloseMeta.fromXDR(
              preparation.metadataXdr,
              "base64",
            );
            assertEquals(preparationMeta.value.txProcessing, []);
            const initial = core.latest();
            const header = xdr.LedgerHeader.fromXDR(
              initial.headerXdr,
              "base64",
            );
            const inner = core.build(core.root, [Operation.createAccount({
              destination: destination.publicKey(),
              startingBalance: "3",
            })], "100");
            const tx = wrapped
              ? TransactionBuilder.buildFeeBumpTransaction(
                payer,
                "100",
                inner,
                network,
              )
              : inner;
            if (wrapped) tx.sign(payer);
            const original = tx.toXDR();
            const unsigned = TransactionBuilder.fromXDR(original, network);
            unsigned.signatures.splice(0);
            const keys = [core.root, ...(wrapped ? [payer] : []), destination]
              .map((actor) =>
                xdr.LedgerKey.account(
                  new xdr.LedgerKeyAccount({ accountId: actor.xdrAccountId() }),
                )
              );
            const before = (await core.readLedgerEntries(keys)).entries;
            assertEquals(before.length, wrapped ? 3 : 2);
            assert(before[0] && !before.at(-1));
            if (wrapped) assert(before[1]);
            await observe("native-preparation", {
              initial,
              keys: keys.map((entry) => entry.toXDR("base64")),
              before: entries(before),
              emptyNativePreparationClose: true,
            });
            const metadataBefore = await Deno.readFile(
              join(core.directory, "meta.xdr"),
            );
            const cfg = await Deno.readTextFile(
              join(core.directory, "core.cfg"),
            );
            const port = /^HTTP_PORT=(\d+)$/m.exec(cfg)?.[1];
            assert(port);
            const request = async (
              route: string,
              values: Record<string, string>,
            ) => {
              const url = new URL("http://127.0.0.1:" + port + "/" + route);
              for (const [name, value] of Object.entries(values)) {
                url.searchParams.set(name, value);
              }
              const response = await fetch(url, {
                signal: AbortSignal.timeout(10000),
                redirect: "error",
              });
              const text = await response.text();
              await observe("native-response", { route, values, text });
              assertEquals(response.status, 200);
              return JSON.parse(text) as Probe & { exception?: string };
            };
            const unchanged = async () => {
              assertEquals(
                entries((await core.readLedgerEntries(keys)).entries),
                entries(before),
              );
              assertEquals(
                await Deno.readFile(join(core.directory, "meta.xdr")),
                metadataBefore,
              );
              assertEquals(core.latest(), initial);
            };
            const base = {
              envelope: original,
              expectedHash: initial.id,
              ledgerSeq: String(MAX),
              revision: "1",
            };
            const payment = core.build(core.root, [Operation.payment({
              destination: payer.publicKey(),
              asset: Asset.native(),
              amount: "1",
            })]);
            const controls: [string, Record<string, string>][] = [
              ["wrong-lcl-hash", { ...base, expectedHash: "0".repeat(64) }],
              ["below-boundary", { ...base, ledgerSeq: String(MAX - 1) }],
              ["above-boundary", { ...base, ledgerSeq: String(MAX + 1) }],
              ["unknown-revision", { ...base, revision: "2" }],
              ["extra-parameter", { ...base, unexpected: "1" }],
              ["oversized-envelope", { ...base, envelope: "A".repeat(16385) }],
              ["non-create-account", { ...base, envelope: payment.toXDR() }],
            ];
            for (const [name, values] of controls) {
              const response = await request(
                "colibri-account-application-probe",
                values,
              );
              assertEquals(response.status, "ERROR", name);
              assert(typeof response.error === "string");
              await unchanged();
            }
            const ceiling = await request("manualclose", {
              ledgerSeq: String(MAX),
              closeTime: String(BigInt(initial.closeTime) + 1n),
            });
            assert(
              ceiling.exception?.includes("beyond max (" + (MAX - 1) + ")"),
            );
            await unchanged();
            const rejected = await request(
              "colibri-account-application-probe",
              {
                ...base,
                envelope: unsigned.toXDR(),
              },
            );
            assertEquals(rejected.status, "SUCCESS");
            assertEquals(rejected.applied, false);
            assertEquals(rejected.rolledBack, true);
            assertEquals(rejected.ledgerClosed, false);
            assertEquals(rejected.afterEntries, rejected.beforeEntries);
            assertEquals(changes(rejected.changesXdr!), []);
            const validation = xdr.TransactionResult.fromXDR(
              rejected.validationResultXdr!,
              "base64",
            );
            assert(
              !["txSuccess", "txFeeBumpInnerSuccess"].includes(
                validation.result.type,
              ),
            );
            await unchanged();
            const native = await request(
              "colibri-account-application-probe",
              base,
            );
            assertEquals(native.status, "SUCCESS", native.error);
            assertEquals(native.applied, true);
            assertEquals(native.rolledBack, true);
            assertEquals(native.ledgerClosed, false);
            assertEquals(native.lclHash, initial.id);
            assertEquals(native.sourceHeaderXdr, initial.headerXdr);
            assert(
              native.applicationHeaderXdr && native.beforeEntries &&
                native.afterEntries,
            );
            const application = xdr.LedgerHeader.fromXDR(
              native.applicationHeaderXdr,
              "base64",
            );
            assertEquals(application.ledgerSeq, MAX);
            const expectedHeader = xdr.LedgerHeader.fromXdrObject({
              ...header.toXdrObject(),
              ledgerSeq: MAX,
            });
            assertEquals(application.toXDR(), expectedHeader.toXDR());
            assertEquals(native.beforeEntries.length, keys.length);
            assertEquals(native.afterEntries.length, keys.length);
            assertEquals(
              keys.map((k) =>
                entryMap(native.beforeEntries!).get(k.toXDR("base64"))
              ),
              entries(before),
            );
            const expectedEntries = keys.map((k) =>
              entryMap(native.afterEntries!).get(k.toXDR("base64")) ?? null
            );
            const destinationEntry = expectedEntries.at(-1);
            assert(destinationEntry);
            const created = xdr.LedgerEntry.fromXDR(
              destinationEntry,
              "base64",
            );
            assert(created.data.type === "account");
            assertEquals(created.lastModifiedLedgerSeq, MAX);
            assertEquals(created.data.value.seqNum, BigInt(MAX) << 32n);
            const expectedResult = xdr.TransactionResult.fromXDR(
              native.resultXdr!,
              "base64",
            );
            assertEquals(
              expectedResult.result.type,
              wrapped ? "txFeeBumpInnerSuccess" : "txSuccess",
            );
            assertEquals(expectedResult.feeCharged, wrapped ? 200n : 100n);
            await unchanged();
            await observe("native-controls-and-application-proved", {
              initial,
              original,
              native,
              rejected,
              scopeControls: controls.map(([name]) => name),
              manualCloseCeilingRefused: true,
              nativeRootAndMetadataUnchanged: true,
            });

            env = await Env.create({
              profile,
              networkPassphrase: network,
              rpc: { autoClose: false },
            });
            assertEquals(env.auth.envelope, "enforce");
            await env.testing.ledger.set({
              sequence: MAX - 1,
              timestamp: BigInt(initial.closeTime) - 1n,
            });
            await env.testing.network.configure({
              base_fee: BigInt(header.baseFee),
              base_reserve: BigInt(header.baseReserve),
            });
            for (const entry of before) {
              if (entry) await env.accounts.import(entry);
            }
            await env.rpc.server.getLatestLedger();
            const clean = await env.snapshots.capture();
            const invalid = await env.rpc.server.sendTransaction(unsigned);
            assertEquals(invalid.status, "ERROR");
            assertEquals(invalid.errorResult?.toXDR(), validation.toXDR());
            assertEquals(await env.snapshots.capture(), clean);
            const sent = await env.rpc.server.sendTransaction(tx);
            assertEquals(sent.status, "PENDING");
            assertEquals(sent.hash, native.transactionHash);
            const pending = await env.snapshots.capture();
            const fork = await env.snapshots.fork(
              await env.snapshots.import(await env.snapshots.export(pending)),
            );
            const compare = async (world: Env) => {
              const closed = await world.rpc.close({
                timestamp: BigInt(initial.closeTime),
              });
              assertEquals(closed.ledger, MAX);
              assertEquals(closed.included, [sent.hash]);
              const actual = await world.rpc.server.getTransaction(sent.hash);
              assert(actual.status === "SUCCESS");
              assertEquals(actual.envelopeXdr.toXDR("base64"), original);
              assertEquals(actual.resultXdr.toXDR(), expectedResult.toXDR());
              assertEquals(
                coreMetadata(actual.resultMetaXdr),
                coreMetadata(
                  xdr.TransactionMeta.fromXDR(native.metadataXdr!, "base64"),
                ),
              );
              const row = (await world.rpc.snapshot()).ledgers.at(-1)
                ?.transactions[0];
              assert(row?.classicReplay);
              assertEquals(
                coreChangeGroups(changes(row.classicReplay.feeChanges)),
                coreChangeGroups(changes(native.feeChangesXdr!)),
              );
              assertEquals(
                (await world.storage.inspect(keys)).map((entry) =>
                  entry.state === "missing" ? null : entry.entry.toXDR("base64")
                ),
                expectedEntries,
              );
            };
            try {
              await compare(env);
              const final = await env.snapshots.capture();
              await env.snapshots.restore(
                await env.snapshots.import(await env.snapshots.export(final)),
              );
              assertEquals(await env.snapshots.capture(), final);
              await compare(fork);
              assertEquals(await env.snapshots.capture(), final);
              await env.snapshots.restore(pending);
              assertEquals(await env.snapshots.capture(), pending);
            } finally {
              await fork.dispose();
            }
            await unchanged();
            assertEquals(tx.toXDR(), original);
            results.push({
              protocol: profile.protocol,
              wrapped,
              original,
              native,
              nativeLedgerTransactionRolledBack: true,
              exactPublicResultMetadataFeeChangesAndAccountEntries: true,
              unsignedValidationMatchesWithoutEffects: true,
              scopeControls: controls.length,
              stockManualCloseCeilingRefused: true,
              pendingAndFinalExportImportRestoreAndFork: true,
            });
          } finally {
            try {
              await env?.dispose();
            } finally {
              await core.dispose();
            }
          }
        },
      );
    }
  },
);
