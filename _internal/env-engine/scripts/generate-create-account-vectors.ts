/** Produce actual Core state-transition witnesses; never writes package fixtures implicitly. */
import { assert, assertEquals } from "@std/assert";
import {
  CoreEnv,
  type CoreStateSnapshot,
} from "@colibri/test-tooling/env/core";
import {
  Account,
  Asset,
  hash,
  Keypair,
  Memo,
  Operation,
  TransactionBuilder,
  xdr,
} from "stellar-sdk";

const output = Deno.args[0];
const binary = Deno.env.get("COLIBRI_CORE_BINARY");
const manifestPath = Deno.env.get("COLIBRI_CORE_MANIFEST");
assert(output?.startsWith("/") && binary && manifestPath);
const manifest = JSON.parse(await Deno.readTextFile(manifestPath));
assertEquals(
  manifest.sha256,
  "380ab48642bd5ad59f6c3e9fce51413ebc03981c4c4b37917d68104121333e14",
);
assert(manifest.protocols.includes(28) && manifest.protocols.includes(29));
const options = { binary, manifest };
const identity = (byte: number) =>
  Keypair.fromRawEd25519Seed(new Uint8Array(32).fill(byte));
const owner = identity(82),
  sponsor = identity(83),
  payer = identity(81),
  destination = identity(85),
  cosigner = identity(84);
const hex = (bytes: Uint8Array) =>
  Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
const accountKey = (id: xdr.AccountId) =>
  xdr.LedgerKey.account(new xdr.LedgerKeyAccount({ accountId: id }));
const keys = [owner, sponsor, payer, destination].map((k) =>
  accountKey(k.xdrAccountId())
);
const amount = (stroops: bigint) =>
  `${stroops / 1_0000000n}.${String(stroops % 1_0000000n).padStart(7, "0")}`;

async function apply(
  core: CoreEnv,
  source: Keypair,
  operations: xdr.Operation[],
  signers: Keypair[] = [],
  memo?: "text" | "id" | "hash" | "return",
) {
  let tx;
  if (memo) {
    const builder = new TransactionBuilder(
      new Account(
        source.publicKey(),
        String(core.account(source.publicKey()).seqNum),
      ),
      { fee: "100", networkPassphrase: core.networkPassphrase },
    ).setTimeout(0);
    for (const operation of operations) builder.addOperation(operation);
    builder.addMemo(
      memo === "text"
        ? Memo.text("Core memo witness")
        : memo === "id"
        ? Memo.id("18446744073709551615")
        : memo === "hash"
        ? Memo.hash(new Uint8Array(32).fill(17))
        : Memo.return(new Uint8Array(32).fill(19)),
    );
    tx = builder.build();
    tx.sign(source);
  } else tx = core.build(source, operations);
  for (const key of new Map(signers.map((k) => [k.publicKey(), k])).values()) {
    if (key.publicKey() !== source.publicKey()) tx.sign(key);
  }
  const submitted = await core.submit(tx);
  assertEquals(submitted.status, "PENDING");
  const ledger = await core.close(BigInt(core.latest().closeTime) + 1n);
  const result = core.transaction(submitted.hash);
  assert(result.status !== "NOT_FOUND");
  return { tx, ledger, result };
}
async function baseline(
  protocol: number,
  kind: "plain" | "low-sponsor" | "rich",
  emitClassicEvents: boolean,
): Promise<CoreStateSnapshot> {
  const core = await CoreEnv.create({
    ...options,
    protocolVersion: protocol,
    testingHighLimits: false,
    emitClassicEvents,
    networkPassphrase:
      "Colibri CreateAccount transition witnesses; isolated synthetic ledger only",
  });
  let snapshot: CoreStateSnapshot;
  try {
    await core.upgrade({ baseReserve: 5_000_000 });
    await core.close(BigInt(core.latest().closeTime) + 1n);
    for (const id of [owner, payer, sponsor]) {
      await core.createAccount(
        id,
        id === sponsor && kind === "low-sponsor" ? "1" : "100",
      );
    }
    if (kind === "rich") {
      const asset = new Asset("FIFO", payer.publicKey());
      assertEquals(
        (await apply(core, owner, [
          Operation.setOptions({
            signer: { ed25519PublicKey: cosigner.publicKey(), weight: 1 },
          }),
        ])).result.status,
        "SUCCESS",
      );
      assertEquals(
        (await apply(core, sponsor, [
          Operation.beginSponsoringFutureReserves({
            sponsoredId: owner.publicKey(),
          }),
          Operation.changeTrust({
            asset,
            limit: "1000",
            source: owner.publicKey(),
          }),
          Operation.endSponsoringFutureReserves({ source: owner.publicKey() }),
        ], [owner])).result.status,
        "SUCCESS",
      );
      assertEquals(
        (await apply(core, payer, [
          Operation.payment({
            destination: owner.publicKey(),
            asset,
            amount: "100",
          }),
        ])).result.status,
        "SUCCESS",
      );
      assertEquals(
        (await apply(core, owner, [
          Operation.manageSellOffer({
            selling: Asset.native(),
            buying: asset,
            amount: "10",
            price: "2",
          }),
          Operation.manageSellOffer({
            selling: asset,
            buying: Asset.native(),
            amount: "5",
            price: "1",
          }),
        ])).result.status,
        "SUCCESS",
      );
    }
    snapshot = await core.captureState();
    assertEquals(snapshot.checkpoint.emitClassicEvents, emitClassicEvents);
  } finally {
    await core.dispose();
  }
  const replay = await CoreEnv.fromCheckpoint(snapshot.checkpoint, options);
  try {
    assertEquals(
      (await replay.checkpoint()).emitClassicEvents,
      emitClassicEvents,
    );
    const last =
      xdr.LedgerCloseMeta.fromXDR(replay.latest().metadataXdr, "base64").value
        .txProcessing[0].txApplyProcessing;
    assert(last.type === "v4");
    assertEquals(last.value.events.length, emitClassicEvents ? 1 : 0);
  } finally {
    await replay.dispose();
  }
  return snapshot;
}
interface Case {
  name: string;
  kind: "plain" | "low-sponsor" | "rich";
  starting: bigint;
  sponsored?: boolean;
  sameSponsor?: boolean;
  alternatePayer?: boolean;
  existing?: boolean;
  success: boolean;
  code: string;
  memo?: "text" | "id" | "hash" | "return";
}
const cases: Case[] = [
  {
    name: "zero-unsponsored",
    kind: "plain",
    starting: 0n,
    success: false,
    code: "createAccountLowReserve",
  },
  {
    name: "destination-reserve-below",
    kind: "plain",
    starting: 9_999_999n,
    success: false,
    code: "createAccountLowReserve",
  },
  {
    name: "destination-reserve-exact",
    kind: "plain",
    starting: 10_000_000n,
    success: true,
    code: "createAccountSuccess",
  },
  {
    name: "destination-reserve-above",
    kind: "plain",
    starting: 10_000_001n,
    success: true,
    code: "createAccountSuccess",
  },
  {
    name: "funding-below",
    kind: "plain",
    starting: 989_999_899n,
    success: true,
    code: "createAccountSuccess",
  },
  {
    name: "funding-exact",
    kind: "plain",
    starting: 989_999_900n,
    success: true,
    code: "createAccountSuccess",
  },
  {
    name: "funding-above",
    kind: "plain",
    starting: 989_999_901n,
    success: false,
    code: "createAccountUnderfunded",
  },
  {
    name: "existing-before-reserve",
    kind: "plain",
    starting: 0n,
    existing: true,
    success: false,
    code: "createAccountAlreadyExist",
  },
  {
    name: "maximum-starting-balance",
    kind: "plain",
    starting: 9_223_372_036_854_775_807n,
    success: false,
    code: "createAccountUnderfunded",
  },
  {
    name: "alternate-payer-exact",
    kind: "plain",
    starting: 990_000_000n,
    alternatePayer: true,
    success: true,
    code: "createAccountSuccess",
  },
  {
    name: "sponsored-zero-distinct",
    kind: "plain",
    starting: 0n,
    sponsored: true,
    alternatePayer: true,
    success: true,
    code: "createAccountSuccess",
  },
  {
    name: "sponsored-zero-same-source",
    kind: "plain",
    starting: 0n,
    sponsored: true,
    sameSponsor: true,
    success: true,
    code: "createAccountSuccess",
  },
  {
    name: "sponsor-source-exact",
    kind: "plain",
    starting: 979_999_700n,
    sponsored: true,
    sameSponsor: true,
    success: true,
    code: "createAccountSuccess",
  },
  {
    name: "sponsor-source-above",
    kind: "plain",
    starting: 979_999_701n,
    sponsored: true,
    sameSponsor: true,
    success: false,
    code: "createAccountUnderfunded",
  },
  {
    name: "sponsor-low-reserve",
    kind: "low-sponsor",
    starting: 0n,
    sponsored: true,
    alternatePayer: true,
    success: false,
    code: "createAccountLowReserve",
  },
  {
    name: "rich-native-funding",
    kind: "rich",
    starting: 10_000_000n,
    success: true,
    code: "createAccountSuccess",
  },
  {
    name: "rich-native-sponsored-funding",
    kind: "rich",
    starting: 10_000_000n,
    sponsored: true,
    alternatePayer: true,
    success: true,
    code: "createAccountSuccess",
  },
];
const rows: Record<string, unknown>[] = [];
for (const memo of ["text", "id", "hash", "return"] as const) {
  cases.push({
    name: `memo-${memo}`,
    kind: "plain",
    starting: 10_000_000n,
    success: true,
    code: "createAccountSuccess",
    memo,
  });
}
for (const protocol of [28, 29]) {
  for (const emitClassicEvents of [false, true]) {
    for (const kind of ["plain", "low-sponsor", "rich"] as const) {
      const snapshot = await baseline(protocol, kind, emitClassicEvents);
      for (const c of cases.filter((c) => c.kind === kind)) {
        const core = await CoreEnv.fromState(snapshot, options);
        try {
          assertEquals(
            (await core.checkpoint()).emitClassicEvents,
            emitClassicEvents,
          );
          const funding = c.sameSponsor ? sponsor : owner;
          const feeSource = c.alternatePayer ? payer : funding;
          const dest = c.existing ? payer : destination;
          const creation = Operation.createAccount({
            destination: dest.publicKey(),
            startingBalance: amount(c.starting),
            source: funding.publicKey(),
          });
          const operations = c.sponsored
            ? [
              Operation.beginSponsoringFutureReserves({
                sponsoredId: dest.publicKey(),
                source: sponsor.publicKey(),
              }),
              creation,
              Operation.endSponsoringFutureReserves({
                source: dest.publicKey(),
              }),
            ]
            : [creation];
          const initial = await core.readLedgerEntries(keys);
          const beforeTransaction = initial.entries.flatMap((entry) => {
            if (!entry) return [];
            assert(entry.data.type === "account");
            return [{
              keyHex: hex(accountKey(entry.data.value.accountId).toXDR()),
              entryHex: hex(entry.toXDR()),
            }];
          }).sort((a, b) => a.keyHex.localeCompare(b.keyHex));
          const state = new Map<string, xdr.LedgerEntry>();
          for (const entry of initial.entries) {
            if (entry) {
              assert(entry.data.type === "account");
              state.set(
                hex(accountKey(entry.data.value.accountId).toXDR()),
                entry,
              );
            }
          }
          const signed = await apply(core, feeSource, operations, [
            funding,
            ...c.sponsored ? [sponsor, dest] : [],
          ], c.memo);
          assertEquals(
            signed.result.status,
            c.success ? "SUCCESS" : "FAILED",
            c.name,
          );
          const close = xdr.LedgerCloseMeta.fromXDR(
            signed.ledger.metadataXdr,
            "base64",
          );
          assertEquals(close.value.ledgerHeader.header.ledgerVersion, protocol);
          assertEquals(close.value.ledgerHeader.header.baseReserve, 5_000_000);
          assertEquals(close.value.txProcessing.length, 1);
          const processing = close.value.txProcessing[0];
          const meta = processing.txApplyProcessing;
          assert(meta.type === "v4");
          const changes = (list: readonly xdr.LedgerEntryChange[]) => {
            for (const change of list) {
              if (
                change.type === "ledgerEntryCreated" ||
                change.type === "ledgerEntryUpdated" ||
                change.type === "ledgerEntryRestored"
              ) {
                assert(change.value.data.type === "account");
                state.set(
                  hex(accountKey(change.value.data.value.accountId).toXDR()),
                  change.value,
                );
              } else if (change.type === "ledgerEntryRemoved") {
                state.delete(hex(change.value.toXDR()));
              }
            }
          };
          changes(processing.feeProcessing);
          changes(meta.value.txChangesBefore);
          const operationIndex = c.sponsored ? 1 : 0;
          for (const op of meta.value.operations.slice(0, operationIndex)) {
            changes(op.changes);
          }
          const result = xdr.TransactionResult.fromXDR(
            signed.result.resultXdr,
            "base64",
          );
          assert(
            result.result.type === "txSuccess" ||
              result.result.type === "txFailed",
          );
          const operationResult = result.result.value[operationIndex];
          assert(
            operationResult.type === "opInner" &&
              operationResult.value.type === "createAccount",
          );
          assertEquals(operationResult.value.value.type, c.code, c.name);
          assertEquals(result.feeCharged, BigInt(operations.length) * 100n);
          assert(creation.body.type === "createAccount");
          const after = await core.readLedgerEntries(keys);
          const actual = after.entries.flatMap((entry) => {
            if (!entry) return [];
            assert(entry.data.type === "account");
            return [{
              keyHex: hex(accountKey(entry.data.value.accountId).toXDR()),
              entryHex: hex(entry.toXDR()),
            }];
          });
          rows.push({
            protocol,
            classicEventsEnabled: emitClassicEvents,
            name: c.name,
            ledger: signed.ledger.sequence,
            timestamp: signed.ledger.closeTime,
            networkIdHex: hex(hash(core.networkPassphrase)),
            baseReserve: close.value.ledgerHeader.header.baseReserve,
            beforeTransaction,
            feeProcessingHex: processing.feeProcessing.map((change) =>
              hex(change.toXDR())
            ),
            sourceHex: hex(funding.xdrAccountId().toXDR()),
            sponsorHex: c.sponsored
              ? hex(sponsor.xdrAccountId().toXDR())
              : null,
            operationHex: hex(creation.body.value.toXDR()),
            resultHex: hex(operationResult.toXDR()),
            before: [...state].sort(([a], [b]) => a.localeCompare(b)).map((
              [keyHex, entry],
            ) => ({ keyHex, entryHex: hex(entry.toXDR()) })),
            after: actual.sort((a, b) => a.keyHex.localeCompare(b.keyHex)),
            envelopeHex: hex(signed.tx.toEnvelope().toXDR()),
            transactionResultHex: hex(result.toXDR()),
            transactionMetaHex: hex(meta.toXDR()),
          });
          console.log(`captured P${protocol} ${c.name} ${c.code}`);
        } finally {
          await core.dispose();
        }
      }
    }
  }
}
assertEquals(rows.length, cases.length * 4);
await Deno.writeTextFile(
  output,
  JSON.stringify(
    {
      schema: 1,
      coreRevision: "a9d72b0cac3a89ebbcf926af449ac73089e0f8f7",
      coreSha256: manifest.sha256,
      testingHighLimits: false,
      classicEventModes: [false, true],
      scope:
        "Actual Core original signed CreateAccount transactions and complete state/result/V4 metadata/fee-processing witnesses, in both explicit Classic event modes and every memo variant. Private native comparison input; not portable public transaction or RPC integration proof.",
      cases: rows,
    },
    null,
    2,
  ) + "\n",
  { createNew: true },
);
console.log(`Wrote ${rows.length} actual Core witnesses to ${output}`);
