/** Actual Core receive-capacity settlement; offers only prepare native liabilities. */
import { assert, assertEquals } from "@std/assert";
import { createEngineProfile, Env } from "@colibri/test-tooling/env";
import { CoreEnv, type CoreEnvOptions } from "@colibri/test-tooling/env/core";
import {
  Address,
  Asset,
  Contract,
  hash,
  Keypair,
  Operation,
  xdr,
} from "stellar-sdk";
import { b64, hex } from "colibri-env-internal/engine/codec.ts";
import { recordColibriTests } from "colibri-internal/tests/recorder/suite.ts";
import {
  accountKey,
  admin,
  applySetup,
  configuration,
  createFixture,
  operationSource,
  signature,
} from "colibri-internal/env-engine/scripts/core-freeze-fixture.ts";

interface Input {
  options: CoreEnvOptions;
  artifactRoot: string;
  outputPath: string;
}
const input = JSON.parse(await Deno.readTextFile(Deno.args[0])) as Input;
assertEquals(
  input.options.manifest.sha256,
  "380ab48642bd5ad59f6c3e9fce51413ebc03981c4c4b37917d68104121333e14",
);
assertEquals(
  input.options.manifest.provenance?.revision,
  "a9d72b0cac3a89ebbcf926af449ac73089e0f8f7",
);
const network = "Colibri CAP77 actual Core; isolated synthetic ledger only";
const contract = new Contract(Asset.native().contractId(network));
const instance = xdr.LedgerKey.contractData(
  new xdr.LedgerKeyContractData({
    contract: new Address(contract.contractId()).toScAddress(),
    key: xdr.ScVal.scvLedgerKeyContractInstance(),
    durability: xdr.ContractDataDurability.persistent,
  }),
);
const ttl = xdr.LedgerKey.ttl(
  new xdr.LedgerKeyTtl({ keyHash: hash(instance.toXDR()) }),
);
const resourceIds = new Set([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 12, 15]);
const maximum = (1n << 63n) - 1n;
const allowance = 1_000_000n;
const reserved = allowance + 100n;
const stroops = (value: bigint) =>
  (value / 10_000_000n).toString() + "." +
  (value % 10_000_000n).toString().padStart(7, "0");
async function record(value: unknown) {
  await Deno.writeTextFile(input.outputPath, JSON.stringify(value) + "\n", {
    append: true,
  });
}
async function entry(core: CoreEnv, who: Keypair) {
  const found = (await core.readLedgerEntries([accountKey(who)])).entries[0];
  assert(found?.data.type === "account");
  return { entry: found, account: found.data.value };
}
function transaction(payer: Keypair, sequence: bigint) {
  const op = contract.call(
    "transfer",
    new Address(operationSource.publicKey()).toScVal(),
    new Address(payer.publicKey()).toScVal(),
    xdr.ScVal.scvI128(new xdr.Int128Parts({ hi: 0n, lo: reserved })),
  );
  assert(op.body.type === "invokeHostFunction");
  assert(op.body.value.hostFunction.type === "hostFunctionTypeInvokeContract");
  const fn = op.body.value.hostFunction;
  const auth = new xdr.SorobanAuthorizationEntry({
    credentials: xdr.SorobanCredentials.sorobanCredentialsSourceAccount(),
    rootInvocation: new xdr.SorobanAuthorizedInvocation({
      function: xdr.SorobanAuthorizedFunction
        .sorobanAuthorizedFunctionTypeContractFn(fn.value),
      subInvocations: [],
    }),
  });
  const rw = [accountKey(payer), accountKey(operationSource)].sort((a, b) => {
    const x = a.toXDR(), y = b.toXDR();
    for (let i = 0; i < Math.min(x.length, y.length); i++) {
      if (x[i] !== y[i]) return x[i] - y[i];
    }
    return x.length - y.length;
  });
  const tx = new xdr.Transaction({
    sourceAccount: xdr.MuxedAccount.keyTypeEd25519(payer.rawPublicKey()),
    fee: Number(reserved),
    seqNum: sequence + 1n,
    cond: xdr.Preconditions.precondNone(),
    memo: xdr.Memo.memoNone(),
    operations: [
      new xdr.Operation({
        sourceAccount: xdr.MuxedAccount.keyTypeEd25519(
          operationSource.rawPublicKey(),
        ),
        body: xdr.OperationBody.invokeHostFunction(
          new xdr.InvokeHostFunctionOp({ hostFunction: fn, auth: [auth] }),
        ),
      }),
    ],
    ext: xdr.TransactionExt.sorobanData(
      new xdr.SorobanTransactionData({
        ext: xdr.SorobanTransactionDataExt.v0(),
        resourceFee: allowance,
        resources: new xdr.SorobanResources({
          instructions: 10_000_000,
          diskReadBytes: 4096,
          writeBytes: 4096,
          footprint: new xdr.LedgerFootprint({
            readOnly: [instance],
            readWrite: rw,
          }),
        }),
      }),
    ),
  });
  const digest = hash(new xdr.TransactionSignaturePayload({
    networkId: hash(network),
    taggedTransaction: xdr.TransactionSignaturePayloadTaggedTransaction
      .envelopeTypeTx(tx),
  }).toXDR());
  return xdr.TransactionEnvelope.envelopeTypeTx(
    new xdr.TransactionV1Envelope({
      tx,
      signatures: [
        signature(payer, digest),
        signature(operationSource, digest),
      ],
    }),
  );
}
// The governance writer must fit before installing the complete target set.
// These setup-only capacities are replaced by all thirteen target settings.
function bootstrap(entries: readonly xdr.ConfigSettingEntry[]) {
  const cost = entries.find((e) =>
    e.type === "configSettingContractLedgerCostV0"
  );
  assert(cost?.type === "configSettingContractLedgerCostV0");
  return [
    xdr.ConfigSettingEntry.configSettingContractLedgerCostV0(
      xdr.ConfigSettingContractLedgerCostV0.fromXdrObject({
        ...cost.value.toXdrObject(),
        ledgerMaxWriteBytes: Math.max(8192, cost.value.ledgerMaxWriteBytes),
        txMaxWriteBytes: Math.max(8192, cost.value.txMaxWriteBytes),
      }),
    ),
    xdr.ConfigSettingEntry.configSettingContractDataEntrySizeBytes(8192),
  ];
}
async function preflight() {
  for (const n of [101, 102]) {
    const payer = Keypair.fromRawEd25519Seed(new Uint8Array(32).fill(n));
    const tx = transaction(payer, 42n), wire = tx.toXDR();
    assertEquals(xdr.TransactionEnvelope.fromXDR(wire).toXDR(), wire);
    assert(tx.type === "envelopeTypeTx");
    assertEquals(tx.value.tx.fee, Number(reserved));
    assertEquals(tx.value.signatures.length, 2);
    assert(wire.length < 71680);
    assertEquals(stroops(maximum), "922337203685.4775807");
  }
  // Prove private payload inputs are available; these supply versioned settings
  // only. No current implementation result is used as the Core oracle.
  for (const protocol of [28, 29]) {
    const stem = input.artifactRoot + "/artifacts-p" + protocol + "/host-" +
      (protocol === 28 ? "28-0-2" : "29-0-1");
    const profile = createEngineProfile(
      JSON.parse(await Deno.readTextFile(stem + ".json")),
      () => Deno.readFile(stem + ".wasm.gz").then(b64),
    );
    const env = await Env.create({ profile });
    try {
      const settings = (await env.testing.network.getConfiguration())
        .configSettingEntries
        .filter((s) => resourceIds.has(s.toXdrObject().configSettingID));
      assertEquals(settings.length, 13);
    } finally {
      await env.dispose();
    }
  }
}
if (Deno.args[1] === "--preflight-only") {
  await preflight();
  await record({
    stage: "preflight",
    status: "PASS_FOUR_ORIGINAL_SIGNED_INPUTS_AND_BOTH_SETTING_PROFILES",
    coreStarted: false,
  });
} else {
  const { describe, it } = recordColibriTests(import.meta.url);
  for (const protocol of [28, 29]) {
    describe("Core refund receive capacity P" + protocol, () => {
      it("retains a successful operation when buying liabilities block the refund, with a positive control", async () => {
        const stem = input.artifactRoot + "/artifacts-p" + protocol + "/host-" +
          (protocol === 28 ? "28-0-2" : "29-0-1");
        const profile = createEngineProfile(
          JSON.parse(await Deno.readTextFile(stem + ".json")),
          () => Deno.readFile(stem + ".wasm.gz").then(b64),
        );
        const env = await Env.create({ profile });
        let core: CoreEnv | undefined;
        try {
          const target = (await env.testing.network.getConfiguration())
            .configSettingEntries
            .filter((s) => resourceIds.has(s.toXdrObject().configSettingID));
          assertEquals(target.length, 13);
          const fixture = await createFixture(
            input.options.binary!,
            input.options.manifest,
            protocol,
            {
              parentDirectory: input.options.parentDirectory,
              emitClassicEvents: true,
              initialConfiguration: bootstrap,
            },
          );
          core = fixture.core;
          // The ledger-size window is maintained by Core, not governance.
          // Capture it for replay, but upgrade every governance-settable input.
          const upgrades = target.filter((s) =>
            s.toXdrObject().configSettingID !== 12
          );
          assertEquals(upgrades.length, 12);
          const upgraded = await fixture.upgrade(upgrades);
          await record({
            stage: "governance",
            protocol,
            accepted: upgraded.accepted,
            adminError: upgraded.adminError,
            reference: upgraded.reference.toXDR("base64"),
          });
          assert(
            upgraded.accepted,
            "Core must accept target resource settings",
          );
          const installed = await configuration(core);
          for (const expected of upgrades) {
            const found = installed.find((e) =>
              e.data.type === "configSetting" &&
              e.data.value.toXdrObject().configSettingID ===
                expected.toXdrObject().configSettingID
            );
            assert(found?.data.type === "configSetting");
            assertEquals(found.data.value.toXDR(), expected.toXDR());
          }
          await applySetup(
            core,
            Operation.createStellarAssetContract({ asset: Asset.native() }),
            [],
            [instance],
          );
          const asset = new Asset("REFUND", admin.publicKey());
          for (const [index, headroom] of [0n, 1_000_000n].entries()) {
            const payer = Keypair.fromRawEd25519Seed(
              new Uint8Array(32).fill(101 + index),
            );
            await core.createAccount(payer, "1000");
            const balance = (await entry(core, payer)).account.balance;
            const setup = core.build(core.root, [
              Operation.changeTrust({
                asset,
                limit: stroops(maximum),
                source: payer.publicKey(),
              }),
              Operation.payment({
                destination: payer.publicKey(),
                asset,
                amount: stroops(maximum),
                source: admin.publicKey(),
              }),
              Operation.manageSellOffer({
                selling: asset,
                buying: Asset.native(),
                amount: stroops(maximum - balance - headroom),
                price: "1",
                source: payer.publicKey(),
              }),
            ]);
            setup.sign(payer, admin);
            const submittedSetup = await core.submit(setup);
            assertEquals(submittedSetup.status, "PENDING");
            await core.close(BigInt(core.latest().closeTime) + 1n);
            assertEquals(
              core.transaction(submittedSetup.hash).status,
              "SUCCESS",
            );
            const payerBefore = await entry(core, payer),
              actorBefore = await entry(core, operationSource);
            assertEquals(payerBefore.account.balance, balance);
            const ext = payerBefore.account.ext;
            assert(ext.type === "v1");
            assertEquals(
              ext.value.liabilities.buying,
              maximum - balance - headroom,
            );
            const original = transaction(payer, payerBefore.account.seqNum),
              bytes = original.toXDR();
            const settings = await configuration(core);
            const storageBefore =
              (await core.readLedgerEntries([instance, ttl])).entries;
            assert(storageBefore.every(Boolean));
            const headerBefore = core.latest().headerXdr;
            await record({
              stage: "original",
              protocol,
              headroom: headroom.toString(),
              envelopeXdr: original.toXDR("base64"),
              envelopeSha256: hex(hash(bytes)),
              headerBefore,
              configuration: settings.map((e) => e.toXDR("base64")),
              accountsBefore: [payerBefore, actorBefore].map((e) =>
                e.entry.toXDR("base64")
              ),
              storageBefore: storageBefore.map((e) => e!.toXDR("base64")),
              storageKeys: [instance, ttl].map((e) => e.toXDR("base64")),
            });
            const submitted = await core.submit(original.toXDR("base64"));
            assertEquals(
              submitted.status,
              "PENDING",
              JSON.stringify(submitted),
            );
            const closed = await core.close(
              BigInt(core.latest().closeTime) + 1n,
            );
            const result = core.transaction(submitted.hash);
            assert(result.status !== "NOT_FOUND");
            const payerAfter = await entry(core, payer),
              actorAfter = await entry(core, operationSource);
            await record({
              stage: "application",
              protocol,
              headroom: headroom.toString(),
              hash: submitted.hash,
              coreStatus: result.status,
              coreResultXdr: result.resultXdr,
              coreMetaXdr: result.resultMetaXdr,
              closedHeaderXdr: closed.headerXdr,
              accountsAfter: [payerAfter, actorAfter].map((e) =>
                e.entry.toXDR("base64")
              ),
              storageAfter: (await core.readLedgerEntries([instance, ttl]))
                .entries.map((e) => e?.toXDR("base64") ?? null),
            });
            assertEquals(result.status, "SUCCESS");
            const decoded = xdr.TransactionResult.fromXDR(
                result.resultXdr,
                "base64",
              ),
              refunded = reserved - decoded.feeCharged;
            assertEquals(decoded.result.type, "txSuccess");
            if (headroom === 0n) assertEquals(refunded, 0n);
            else assert(refunded > 0n && refunded <= headroom);
            assertEquals(payerAfter.account.balance, balance + refunded);
            assertEquals(
              payerAfter.account.seqNum,
              payerBefore.account.seqNum + 1n,
            );
            assertEquals(
              actorAfter.account.balance,
              actorBefore.account.balance - reserved,
            );
            assertEquals(
              actorAfter.account.seqNum,
              actorBefore.account.seqNum,
            );
            assertEquals(original.toXDR(), bytes);
            assertEquals(env.inspect().config.contract_auth, "enforce");
            assertEquals(env.inspect().config.envelope_auth, "enforce");
            await record({
              stage: "accepted",
              protocol,
              headroom: headroom.toString(),
              refunded: refunded.toString(),
              coreApplicationVerified: true,
              portableApplicationCompared: false,
              offerSetupOnly:
                "Core fixture prepares native liabilities; standalone offers remain outside Env's supported-operation scope.",
            });
          }
        } finally {
          await env.dispose();
          await core?.dispose();
        }
      });
    });
  }
}
