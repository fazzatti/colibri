/** Actual Core CAP77 admission witnesses; no applied-result or simulation claim. */
import { assert, assertEquals } from "@std/assert";
import { Address, Asset, hash, Keypair, Operation, xdr } from "stellar-sdk";
import {
  accountKey,
  admin,
  configuration,
  contents,
  createFixture,
  destination,
  hex,
  key,
  operationSource,
  payer,
  signature,
  source,
} from "colibri-internal/env-engine/scripts/core-freeze-fixture.ts";

const output = Deno.args[0],
  binary = Deno.env.get("COLIBRI_CORE_BINARY"),
  manifestPath = Deno.env.get("COLIBRI_CORE_MANIFEST");
assert(output?.startsWith("/") && binary && manifestPath);
const manifest = JSON.parse(await Deno.readTextFile(manifestPath));
assertEquals(
  manifest.sha256,
  "380ab48642bd5ad59f6c3e9fce51413ebc03981c4c4b37917d68104121333e14",
);
const kinds = [
  "create",
  "options",
  "trust",
  "merge",
  "revoke",
  "flags",
  "begin",
  "end",
  "invoke",
  "extend",
  "restore",
] as const;
type Kind = typeof kinds[number];
interface Case {
  name: string;
  kind: Kind;
  mode: string;
}
const cases: Case[] = [];
for (const kind of kinds) {
  for (const mode of ["control", "source", "operation-source"]) {
    cases.push({ name: kind + "-" + mode, kind, mode });
  }
}
for (
  const [kind, modes] of [
    ["create", ["destination"]],
    ["merge", ["destination"]],
    ["trust", ["credit4", "credit12", "issuer-account-control"]],
    ["flags", ["trustor-line", "trustor-account-control"]],
    ["revoke", ["ledger-key", "signer-owner"]],
    ["options", ["signer-account-control"]],
    ["begin", ["sponsored-account-control"]],
    ["end", ["other-account-control"]],
    ["invoke", ["ro-code", "ro-data", "rw-account", "rw-line"]],
    ["extend", ["ro-code", "ro-data"]],
    ["restore", ["rw-data", "rw-code"]],
  ] as const
) {
  for (const mode of modes) cases.push({ name: kind + "-" + mode, kind, mode });
}
for (
  const mode of [
    "bypass",
    "wrong-full-hash",
    "wrong-network-hash",
    "stale-hash",
    "bypass-missing-proof",
    "bypass-extra-proof",
    "bypass-bad-sequence",
    "frozen-bad-sequence",
    "frozen-low-fee",
    "frozen-missing-source",
    "frozen-missing-operation-source",
    "wrapper-none",
    "wrapper-parent",
    "wrapper-inner",
    "wrapper-both",
    "wrapper-parent-missing-proof",
    "wrapper-parent-extra-proof",
    "wrapper-parent-low-fee",
    "wrapper-both-missing-inner-proof",
    "wrapper-stale-parent",
  ]
) cases.push({ name: "options-" + mode, kind: "options", mode });
const catalog = JSON.parse(
  await Deno.readTextFile(
    new URL("../fixtures/freeze-cases.json", import.meta.url),
  ),
);
assertEquals(cases.map((c) => c.name), catalog);
assertEquals(new Set(catalog).size, catalog.length);

const muxed = (who: Keypair) =>
  xdr.MuxedAccount.keyTypeEd25519(who.rawPublicKey());
const asset = (long = false) =>
  new Asset(long ? "FREEZETWELVE" : "FRZ", payer.publicKey());
const line = (who: Keypair, long = false) =>
  xdr.LedgerKey.trustline(
    new xdr.LedgerKeyTrustLine({
      accountId: who.xdrAccountId(),
      asset: asset(long).toTrustLineXDRObject(),
    }),
  );
const contract = Address.contract(new Uint8Array(32).fill(193));
const dataKey = xdr.LedgerKey.contractData(
  new xdr.LedgerKeyContractData({
    contract: contract.toScAddress(),
    key: xdr.ScVal.scvU32(7),
    durability: xdr.ContractDataDurability.persistent,
  }),
);
const codeKey = xdr.LedgerKey.contractCode(
  new xdr.LedgerKeyContractCode({ hash: new Uint8Array(32).fill(194) }),
);
function operation(c: Case): xdr.Operation {
  switch (c.kind) {
    case "create":
      return Operation.createAccount({
        destination: destination.publicKey(),
        startingBalance: "1",
      });
    case "options":
      return Operation.setOptions({
        homeDomain: "cap77",
        ...(c.mode === "signer-account-control"
          ? { signer: { ed25519PublicKey: destination.publicKey(), weight: 1 } }
          : {}),
      });
    case "trust":
      return Operation.changeTrust({
        asset: asset(c.mode === "credit12"),
        limit: "10",
      });
    case "merge":
      return Operation.accountMerge({ destination: destination.publicKey() });
    case "revoke":
      return c.mode === "signer-owner"
        ? Operation.revokeSignerSponsorship({
          account: destination.publicKey(),
          signer: { ed25519PublicKey: key(142).publicKey() },
        })
        : Operation.revokeTrustlineSponsorship({
          account: operationSource.publicKey(),
          asset: asset(),
        });
    case "flags":
      return Operation.setTrustLineFlags({
        trustor: operationSource.publicKey(),
        asset: new Asset("FRZ", source.publicKey()),
        flags: { authorized: true },
      });
    case "begin":
      return Operation.beginSponsoringFutureReserves({
        sponsoredId: destination.publicKey(),
      });
    case "end":
      return Operation.endSponsoringFutureReserves({});
    case "invoke":
      return Operation.uploadContractWasm({ wasm: new Uint8Array([1, 2, 3]) });
    case "extend":
      return new xdr.Operation({
        sourceAccount: null,
        body: xdr.OperationBody.extendFootprintTtl(
          new xdr.ExtendFootprintTtlOp({
            ext: xdr.ExtensionPoint.v0(),
            extendTo: 1,
          }),
        ),
      });
    case "restore":
      return new xdr.Operation({
        sourceAccount: null,
        body: xdr.OperationBody.restoreFootprint(
          new xdr.RestoreFootprintOp({ ext: xdr.ExtensionPoint.v0() }),
        ),
      });
  }
}
function frozenKeys(c: Case): xdr.LedgerKey[] {
  switch (c.mode) {
    case "control":
      return [];
    case "operation-source":
    case "frozen-missing-operation-source":
      return [accountKey(operationSource)];
    case "destination":
    case "signer-owner":
    case "signer-account-control":
    case "sponsored-account-control":
    case "other-account-control":
      return [accountKey(destination)];
    case "credit4":
      return [line(source)];
    case "credit12":
      return [line(source, true)];
    case "issuer-account-control":
      return [accountKey(payer)];
    case "trustor-line":
      return [
        xdr.LedgerKey.trustline(
          new xdr.LedgerKeyTrustLine({
            accountId: operationSource.xdrAccountId(),
            asset: new Asset("FRZ", source.publicKey()).toTrustLineXDRObject(),
          }),
        ),
      ];
    case "trustor-account-control":
      return [accountKey(operationSource)];
    case "ledger-key":
      return [line(operationSource)];
    case "ro-code":
    case "rw-code":
      return [codeKey];
    case "ro-data":
    case "rw-data":
      return [dataKey];
    case "rw-account":
      return [accountKey(operationSource)];
    case "rw-line":
      return [line(operationSource)];
    default:
      return c.mode.startsWith("wrapper-")
        ? [accountKey(source), accountKey(payer)]
        : [accountKey(source)];
  }
}
const rows = [];
for (const protocol of [28, 29]) {
  for (const c of cases) {
    const fixture = await createFixture(binary, manifest, protocol, {
      missingSource: c.mode === "frozen-missing-source",
      missingOperationSource: c.mode === "frozen-missing-operation-source",
    });
    const core = fixture.core;
    try {
      const soro = ["invoke", "extend", "restore"].includes(c.kind);
      let op = operation(c);
      const explicit = ["operation-source", "frozen-missing-operation-source"]
        .includes(c.mode);
      if (explicit) {
        op = new xdr.Operation({
          sourceAccount: muxed(operationSource),
          body: op.body,
        });
      }
      const ro = c.mode.startsWith("ro-") ? frozenKeys(c) : [];
      const rw = c.mode.startsWith("rw-") ? frozenKeys(c) : [];
      const seq = c.mode === "frozen-missing-source"
        ? 1n
        : core.account(source.publicKey()).seqNum + 1n;
      let tx = new xdr.Transaction({
        sourceAccount: muxed(source),
        seqNum: seq,
        fee: soro ? 1_000_100 : c.mode === "frozen-low-fee" ? 99 : 100,
        cond: xdr.Preconditions.precondNone(),
        memo: xdr.Memo.memoNone(),
        operations: [op],
        ext: soro
          ? xdr.TransactionExt.sorobanData(
            new xdr.SorobanTransactionData({
              ext: xdr.SorobanTransactionDataExt.v0(),
              resourceFee: 1_000_000n,
              resources: new xdr.SorobanResources({
                instructions: c.kind === "invoke" ? 100 : 0,
                diskReadBytes: 0,
                writeBytes: 0,
                footprint: new xdr.LedgerFootprint({
                  readOnly: ro,
                  readWrite: rw,
                }),
              }),
            }),
          )
          : xdr.TransactionExt.v0(),
      });
      const txHash = (body: xdr.Transaction) =>
        contents(
          core,
          xdr.TransactionSignaturePayloadTaggedTransaction.envelopeTypeTx(body),
        );
      const stale = txHash(tx);
      if (
        ["stale-hash", "bypass-bad-sequence", "frozen-bad-sequence"].includes(
          c.mode,
        )
      ) {
        tx = xdr.Transaction.fromXdrObject({
          ...tx.toXdrObject(),
          seqNum: tx.seqNum + 1n,
        });
      }
      const innerHash = txHash(tx);
      let proofs = [
        signature(source, innerHash),
        ...(explicit ? [signature(operationSource, innerHash)] : []),
      ];
      if (
        c.mode === "bypass-missing-proof" ||
        c.mode === "wrapper-both-missing-inner-proof"
      ) proofs = [];
      if (
        c.mode === "bypass-extra-proof" || c.mode === "wrapper-stale-parent"
      ) proofs.push(signature(key(142), innerHash));
      const inner = new xdr.TransactionV1Envelope({ tx, signatures: proofs });
      let envelope: xdr.TransactionEnvelope = xdr.TransactionEnvelope
        .envelopeTypeTx(inner);
      const bypass: Uint8Array[] = [];
      if (c.mode.startsWith("bypass")) bypass.push(innerHash);
      if (c.mode === "wrong-full-hash") bypass.push(hash(envelope.toXDR()));
      if (c.mode === "wrong-network-hash") {
        bypass.push(
          hash(
            new xdr.TransactionSignaturePayload({
              networkId: hash("wrong isolated network"),
              taggedTransaction: xdr
                .TransactionSignaturePayloadTaggedTransaction.envelopeTypeTx(
                  tx,
                ),
            }).toXDR(),
          ),
        );
      }
      if (c.mode === "stale-hash") bypass.push(stale);
      if (c.mode.startsWith("wrapper-")) {
        const parent = new xdr.FeeBumpTransaction({
          feeSource: muxed(payer),
          fee: c.mode === "wrapper-parent-low-fee" ? 199n : 200n,
          innerTx: xdr.FeeBumpTransactionInnerTx.envelopeTypeTx(inner),
          ext: xdr.FeeBumpTransactionExt.v0(),
        });
        const parentHash = contents(
          core,
          xdr.TransactionSignaturePayloadTaggedTransaction
            .envelopeTypeTxFeeBump(parent),
        );
        let outerProofs = [signature(payer, parentHash)];
        if (c.mode === "wrapper-parent-missing-proof") outerProofs = [];
        if (c.mode === "wrapper-parent-extra-proof") {
          outerProofs.push(signature(key(142), parentHash));
        }
        const outer = new xdr.FeeBumpTransactionEnvelope({
          tx: parent,
          signatures: outerProofs,
        });
        if (
          [
            "wrapper-parent",
            "wrapper-both",
            "wrapper-both-missing-inner-proof",
            "wrapper-stale-parent",
          ].includes(c.mode)
        ) bypass.push(parentHash);
        if (
          [
            "wrapper-inner",
            "wrapper-both",
            "wrapper-both-missing-inner-proof",
            "wrapper-stale-parent",
          ].includes(c.mode)
        ) bypass.push(innerHash);
        if (c.mode === "wrapper-stale-parent") {
          const originalInner = new xdr.TransactionV1Envelope({
            tx: inner.tx,
            signatures: inner.signatures.slice(0, 1),
          });
          const original = new xdr.FeeBumpTransaction({
            feeSource: parent.feeSource,
            fee: parent.fee,
            innerTx: xdr.FeeBumpTransactionInnerTx.envelopeTypeTx(
              originalInner,
            ),
            ext: parent.ext,
          });
          bypass[0] = contents(
            core,
            xdr.TransactionSignaturePayloadTaggedTransaction
              .envelopeTypeTxFeeBump(original),
          );
        }
        envelope = xdr.TransactionEnvelope.envelopeTypeTxFeeBump(outer);
      }
      await fixture.set(frozenKeys(c), bypass);
      const before = core.latest();
      const uniqueKeys = [
        ...new Map(
          [
            ...([source, payer, operationSource, destination, admin].map(
              accountKey,
            )),
            ...frozenKeys(c),
          ].map((k) => [hex(k.toXDR()), k]),
        ).values(),
      ];
      const state = async () => {
        const result = await core.readLedgerEntries(uniqueKeys);
        return result.entries.map((e, n) => ({
          keyHex: hex(uniqueKeys[n].toXDR()),
          entryHex: e ? hex(e.toXDR()) : null,
        }));
      };
      const beforeTransaction = await state(),
        config = await configuration(core);
      const actual = await core.submit(envelope.toXDR("base64"));
      assert(
        ["PENDING", "ERROR"].includes(actual.status),
        c.name + " must reach transaction validation",
      );
      assertEquals(
        core.latest(),
        before,
        c.name + " admission preserves header",
      );
      assertEquals(
        await state(),
        beforeTransaction,
        c.name + " admission preserves all captured entries",
      );
      const result = actual.error
        ? xdr.TransactionResult.fromXDR(actual.error, "base64")
        : null;
      if (
        [
          "source",
          "operation-source",
          "destination",
          "credit4",
          "credit12",
          "trustor-line",
          "ledger-key",
          "signer-owner",
          "ro-code",
          "ro-data",
          "rw-code",
          "rw-data",
          "rw-account",
          "rw-line",
          "wrong-full-hash",
          "wrong-network-hash",
          "stale-hash",
          "frozen-bad-sequence",
          "frozen-missing-operation-source",
          "wrapper-none",
          "wrapper-inner",
          "wrapper-parent-extra-proof",
          "wrapper-stale-parent",
        ].includes(c.mode)
      ) assertEquals(result?.result.type, "txFrozenKeyAccessed", c.name);
      rows.push({
        protocol,
        name: c.name,
        kind: c.kind,
        mode: c.mode,
        networkIdHex: hex(hash(core.networkPassphrase)),
        envelopeHex: hex(envelope.toXDR()),
        beforeTransaction,
        configuration: config.map((e) => {
          assert(e.data.type === "configSetting");
          return {
            entryHex: hex(e.toXDR()),
            settingHex: hex(e.data.value.toXDR()),
          };
        }),
        admission: {
          ledger: before.sequence,
          headerHex: hex(
            xdr.LedgerHeader.fromXDR(before.headerXdr, "base64").toXDR(),
          ),
        },
        status: actual.status,
        resultHex: result ? hex(result.toXDR()) : null,
      });
      await Deno.writeTextFile(
        output + ".partial",
        JSON.stringify({ cases: rows }) + "\n",
      );
      console.log(
        "P" + protocol,
        rows.length,
        c.name,
        actual.status,
        result?.result.type ?? "no result",
      );
    } finally {
      await core.dispose();
    }
  }
}
await Deno.writeTextFile(
  output,
  JSON.stringify(
    {
      schema: 1,
      coreRevision: "a9d72b0cac3a89ebbcf926af449ac73089e0f8f7",
      coreSha256: manifest.sha256,
      testingHighLimits: false,
      casesPerProtocol: cases.length,
      caseNames: catalog,
      cases: rows,
      scope:
        "Actual configuration governance and canonical signed admission only; no applied-result/simulation/full-queue parity claim.",
    },
    null,
    2,
  ) + "\n",
  { createNew: true },
);
