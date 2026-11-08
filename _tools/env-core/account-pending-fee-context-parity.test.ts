/** Observe original queued creation across an actual native base-fee upgrade. */
import { assert, assertEquals } from "@std/assert";
import {
  Account,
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

const configPath = Deno.args[0];
assert(
  configPath,
  "explicit private Core executable and engine profile required",
);
const config = JSON.parse(await Deno.readTextFile(configPath)) as {
  synthetic: boolean;
  options: CoreEnvOptions;
  profileManifest: string;
  profileWasm: string;
  outputPath: string;
};
assertEquals(config.synthetic, true);
const profile = createEngineProfile(
  JSON.parse(await Deno.readTextFile(config.profileManifest)),
  async () => b64(await Deno.readFile(config.profileWasm)),
);
assertEquals(config.options.protocolVersion, profile.protocol);
assert(profile.protocol === 28 || profile.protocol === 29);
const network = "Colibri isolated queued account fee-context comparison";
const payer = Keypair.fromRawEd25519Seed(new Uint8Array(32).fill(231));
const destination = Keypair.fromRawEd25519Seed(new Uint8Array(32).fill(232));
const encode = (entries: readonly (xdr.LedgerEntry | null)[]) =>
  entries.map((entry) => entry?.toXDR("base64") ?? null);
const results: Record<string, unknown>[] = [];
const { describe, it, afterAll } = recordColibriTests(import.meta.url);

describe(`Actual Core${profile.protocol} queued creation fee-context transition`, () => {
  afterAll(async () => {
    await Deno.writeTextFile(
      config.outputPath,
      JSON.stringify(
        {
          status: results.length === 4 ? "PASS" : "INCOMPLETE",
          protocol: profile.protocol,
          results,
          nativeSetup:
            "Actual Core BumpSequence; only CreateAccount is compared in Env",
          portableContextControl:
            "Apply observed header fee after the same empty close",
          nativeGovernanceEmulationQualified: false,
          upstreamRpcQualified: false,
          fullTaskAccepted: false,
        },
        null,
        2,
      ) + "\n",
    );
  });
  for (const wrapped of [false, true]) {
    for (const bid of [100, 1000]) {
      it(`${wrapped ? "wrapped" : "ordinary"} original bid ${bid} survives its first nomination boundary and uses the upgraded fee context`, async () => {
        const core = await CoreEnv.create({
          ...config.options,
          networkPassphrase: network,
          testingHighLimits: false,
          emitClassicEvents: true,
          keepDirectory: false,
        });
        let env: Env | undefined;
        const observe = async (phase: string, value: Record<string, unknown>) =>
          await Deno.writeTextFile(
            config.outputPath + ".observations.jsonl",
            JSON.stringify({
              protocol: profile.protocol,
              wrapped,
              bid,
              phase,
              ...value,
            }) + "\n",
            { append: true },
          );
        try {
          await core.upgrade({ baseReserve: 5_000_000 });
          await core.close(BigInt(core.latest().closeTime) + 1n);
          await core.createAccount(payer, "100");
          const bumpApplicationLedger = core.latest().sequence + 1;
          const bumpedSequence = (BigInt(bumpApplicationLedger + 1) << 32n) -
            1n;
          const bump = core.build(core.root, [Operation.bumpSequence({
            bumpTo: String(bumpedSequence),
          })]);
          const setup = await core.submit(bump);
          assertEquals(setup.status, "PENDING");
          await core.close(BigInt(core.latest().closeTime) + 1n);
          assertEquals(core.transaction(setup.hash).status, "SUCCESS");
          const initial = core.latest();
          const initialHeader = xdr.LedgerHeader.fromXDR(
            initial.headerXdr,
            "base64",
          );
          assertEquals(initialHeader.baseFee, 100);
          const keys = [core.root, payer, destination].map((account) =>
            xdr.LedgerKey.account(
              new xdr.LedgerKeyAccount({
                accountId: account.xdrAccountId(),
              }),
            )
          );
          const before = (await core.readLedgerEntries(keys)).entries;
          assert(before[0]?.data.type === "account");
          assertEquals(before[0].data.value.seqNum, bumpedSequence);
          assertEquals(before[2], null);
          const inner = new TransactionBuilder(
            new Account(core.root.publicKey(), String(bumpedSequence)),
            { fee: String(bid), networkPassphrase: network },
          ).addOperation(Operation.createAccount({
            destination: destination.publicKey(),
            startingBalance: "1",
          })).setTimeout(0).build();
          inner.sign(core.root);
          const transaction = wrapped
            ? TransactionBuilder.buildFeeBumpTransaction(
              payer,
              String(bid),
              inner,
              network,
            )
            : inner;
          if (wrapped) transaction.sign(payer);
          const original = transaction.toXDR();
          const submitted = await core.submit(transaction);
          await observe("native-admission", {
            original,
            submitted,
            initialHeaderXdr: initial.headerXdr,
            setupEnvelopeXdr: bump.toXDR(),
            setupMetadataXdr: initial.metadataXdr,
            before: encode(before),
          });
          assertEquals(submitted.status, "PENDING");

          env = await Env.create({
            profile,
            networkPassphrase: network,
            rpc: { autoClose: false },
          });
          assertEquals(env.auth.envelope, "enforce");
          await env.testing.ledger.set({
            sequence: initial.sequence,
            timestamp: BigInt(initial.closeTime),
          });
          await env.testing.network.configure({
            base_fee: BigInt(initialHeader.baseFee),
            base_reserve: BigInt(initialHeader.baseReserve),
          });
          for (const entry of before) {
            if (entry) await env.accounts.import(entry);
          }
          const rpc = env.rpc;
          const sent = await rpc.server.sendTransaction(transaction);
          assertEquals(sent.status, "PENDING");
          assertEquals(sent.hash, submitted.hash);
          assertEquals((await rpc.snapshot()).pending[0].envelope, original);

          await core.upgrade({ baseFee: 137 });
          const first = await core.close(BigInt(initial.closeTime) + 1n);
          const firstMeta = xdr.LedgerCloseMeta.fromXDR(
            first.metadataXdr,
            "base64",
          );
          await observe("native-first-close", { ledger: first });
          assertEquals(firstMeta.value.txProcessing, []);
          assertEquals(first.baseFee, 137);
          assertEquals(
            encode((await core.readLedgerEntries(keys)).entries),
            encode(before),
          );
          const firstPortable = await rpc.close({
            timestamp: BigInt(first.closeTime),
          });
          await observe("portable-first-close", { firstPortable });
          assertEquals(firstPortable.ledger, first.sequence);
          assertEquals(firstPortable.included, []);
          assertEquals(firstPortable.remaining, [sent.hash]);
          assertEquals((await rpc.snapshot()).pending[0].envelope, original);
          // Align the held post-close header input. This is an explicit fixture
          // control; Env does not claim to execute Core's upgrade governance.
          await env.testing.network.configure({
            base_fee: BigInt(first.baseFee),
          });
          const pending = await env.snapshots.capture();
          await env.snapshots.restore(pending);
          assertEquals(await env.snapshots.capture(), pending);
          assertEquals((await rpc.snapshot()).pending[0].envelope, original);
          const second = await core.close(BigInt(first.closeTime) + 1n);
          const secondMeta = xdr.LedgerCloseMeta.fromXDR(
            second.metadataXdr,
            "base64",
          );
          await observe("native-second-close", { ledger: second });
          const closed = await rpc.close({
            timestamp: BigInt(second.closeTime),
          });
          await observe("portable-second-close", { closed });
          assertEquals(closed.ledger, second.sequence);
          assertEquals(closed.remaining, []);
          const after = (await core.readLedgerEntries(keys)).entries;
          const actual = await rpc.server.getTransaction(sent.hash);
          if (bid === 100) {
            assertEquals(secondMeta.value.txProcessing, []);
            assertEquals(closed.included, []);
            assertEquals(core.transaction(submitted.hash).status, "NOT_FOUND");
            assertEquals(actual.status, "NOT_FOUND");
            assertEquals(encode(after), encode(before));
          } else {
            assertEquals(secondMeta.value.txProcessing.length, 1);
            assertEquals(closed.included, [sent.hash]);
            assertEquals(actual.status, "SUCCESS");
            assert(actual.status !== "NOT_FOUND");
            const processed = secondMeta.value.txProcessing[0];
            assertEquals(
              processed.result.result.feeCharged,
              wrapped ? 274n : 137n,
            );
            assertEquals(actual.envelopeXdr.toXDR("base64"), original);
            assertEquals(
              actual.resultXdr.toXDR(),
              processed.result.result.toXDR(),
            );
            assertEquals(
              coreMetadata(actual.resultMetaXdr),
              coreMetadata(processed.txApplyProcessing),
            );
            const replay =
              (await rpc.snapshot()).ledgers[1].transactions[0].classicReplay;
            assert(replay);
            assertEquals(
              coreChangeGroups(
                xdr.decodeArray(
                  xdr.LedgerEntryChange,
                  unb64(replay.feeChanges),
                ),
              ),
              coreChangeGroups(processed.feeProcessing),
            );
          }
          assertEquals(
            (await env.storage.inspect(keys)).map((entry) =>
              entry.state === "missing" ? null : entry.entry.toXDR("base64")
            ),
            encode(after),
          );
          assertEquals(transaction.toXDR(), original);
          const final = await env.snapshots.capture();
          await env.snapshots.restore(final);
          assertEquals(await env.snapshots.capture(), final);
          results.push({
            wrapped,
            bid,
            original,
            submitted,
            setupEnvelopeXdr: bump.toXDR(),
            setupMetadataXdr: initial.metadataXdr,
            bumpedSequence: String(bumpedSequence),
            initialHeaderXdr: initial.headerXdr,
            keys: keys.map((key) => key.toXDR("base64")),
            before: encode(before),
            after: encode(after),
            firstMetadataXdr: first.metadataXdr,
            secondMetadataXdr: second.metadataXdr,
            firstPortable,
            closed,
            status: actual.status,
            chargedFee: actual.status === "NOT_FOUND"
              ? null
              : String(actual.resultXdr.feeCharged),
            originalEnvelopePreserved: true,
            pendingRestoreVerified: true,
          });
        } finally {
          await env?.dispose();
          await core.dispose();
        }
      });
    }
  }
});
