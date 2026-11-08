/** Produce actual-Core low-bid capacity/fee-upgrade references; no Env parity claim. */
import { assert, assertEquals } from "@std/assert";
import { Keypair, Operation, TransactionBuilder, xdr } from "stellar-sdk";
import { CoreEnv, type CoreEnvOptions } from "@colibri/test-tooling/env/core";

const config = JSON.parse(await Deno.readTextFile(Deno.args[0])) as {
  synthetic: boolean;
  options: CoreEnvOptions;
  outputPath: string;
};
assertEquals(config.synthetic, true);
assert(
  config.options.protocolVersion === 28 ||
    config.options.protocolVersion === 29,
);
const protocol = config.options.protocolVersion;
const network = "Colibri isolated queued account fee-context comparison";
const key = (seed: number) =>
  Keypair.fromRawEd25519Seed(new Uint8Array(32).fill(seed));
const payer = key(231), destination = key(232), blocker = key(233);
const accountKeys = (addresses: readonly Keypair[]) =>
  addresses.map((account) =>
    xdr.LedgerKey.account(
      new xdr.LedgerKeyAccount({ accountId: account.xdrAccountId() }),
    )
  );
const encoded = (entries: readonly (xdr.LedgerEntry | null)[]) =>
  entries.map((e) => e?.toXDR("base64") ?? null);
const cells: Record<string, unknown>[] = [];
const persist = async (
  wrapped: boolean,
  phase: string,
  data: Record<string, unknown>,
) =>
  await Deno.writeTextFile(
    config.outputPath + ".observations.jsonl",
    JSON.stringify({ protocol, wrapped, phase, ...data }) + "\n",
    { append: true },
  );
for (const wrapped of [false, true]) {
  const core = await CoreEnv.create({
    ...config.options,
    networkPassphrase: network,
    testingHighLimits: false,
    emitClassicEvents: true,
    keepDirectory: false,
  });
  try {
    await core.upgrade({ baseReserve: 5_000_000, maxTxSetSize: 2 });
    await core.close(BigInt(core.latest().closeTime) + 1n);
    await core.createAccount(payer, "100");
    await core.createAccount(blocker, "100");
    const initial = core.latest();
    const header = xdr.LedgerHeader.fromXDR(initial.headerXdr, "base64");
    assertEquals(header.baseFee, 100);
    assertEquals(header.maxTxSetSize, 2);
    const watched = accountKeys([core.root, payer, destination]);
    const before = encoded((await core.readLedgerEntries(watched)).entries);
    assertEquals(before[2], null);
    const inner = core.build(core.root, [
      Operation.createAccount({
        destination: destination.publicKey(),
        startingBalance: "1",
      }),
    ], "100");
    const transaction = wrapped
      ? TransactionBuilder.buildFeeBumpTransaction(payer, "100", inner, network)
      : inner;
    if (wrapped) transaction.sign(payer);
    const original = transaction.toXDR();
    const competing = core.build(
      blocker,
      [234, 235].map((seed) =>
        Operation.createAccount({
          destination: key(seed).publicKey(),
          startingBalance: "1",
        })
      ),
      "20000",
    );
    const submitted = await core.submit(transaction);
    assertEquals(submitted.status, "PENDING");
    const competingSubmitted = await core.submit(competing);
    assertEquals(competingSubmitted.status, "PENDING");
    await persist(wrapped, "admission", {
      initial,
      original,
      competing: competing.toXDR(),
      submitted,
      competingSubmitted,
      keys: watched.map((k) => k.toXDR("base64")),
      before,
    });
    await core.upgrade({ baseFee: 137 });
    const first = await core.close(BigInt(initial.closeTime) + 1n);
    const firstMeta = xdr.LedgerCloseMeta.fromXDR(first.metadataXdr, "base64");
    const firstWatched = encoded(
      (await core.readLedgerEntries(watched)).entries,
    );
    await persist(wrapped, "first-close", {
      ledger: first,
      watched: firstWatched,
    });
    assertEquals(first.baseFee, 137);
    assertEquals(firstMeta.value.txProcessing.length, 1);
    assertEquals(
      Array.from(
        firstMeta.value.txProcessing[0].result.transactionHash.toXdrObject(),
        (byte) => byte.toString(16).padStart(2, "0"),
      ).join(""),
      competingSubmitted.hash,
    );
    assertEquals(
      firstMeta.value.txProcessing[0].result.result.result.type,
      "txSuccess",
    );
    assertEquals(firstWatched, before);
    const second = await core.close(BigInt(first.closeTime) + 1n);
    const secondMeta = xdr.LedgerCloseMeta.fromXDR(
      second.metadataXdr,
      "base64",
    );
    const after = encoded((await core.readLedgerEntries(watched)).entries);
    await persist(wrapped, "second-close", { ledger: second, watched: after });
    assertEquals(secondMeta.value.txProcessing.length, 0);
    assertEquals(core.transaction(submitted.hash).status, "NOT_FOUND");
    assertEquals(
      after,
      before,
      "rejected target must not debit or consume source sequence",
    );
    assertEquals(
      firstMeta.value.txProcessing[0].result.result.feeCharged,
      40_000n,
    );
    assertEquals(first.baseFee, 137);
    assertEquals(second.baseFee, 137);
    assertEquals(transaction.toXDR(), original);
    cells.push({
      protocol,
      wrapped,
      bid: 100,
      original,
      competing: competing.toXDR(),
      submitted,
      competingSubmitted,
      before,
      after,
      first,
      second,
      chargedFee: "0",
      competingChargedFee: "40000",
      expectedTargetStatus: "NOT_FOUND",
      envelopeResubmitted: false,
    });
  } finally {
    await core.dispose();
  }
}
assertEquals(cells.length, 2);
await Deno.writeTextFile(
  config.outputPath,
  JSON.stringify(
    {
      status: "PASS",
      protocol,
      cells,
      nativeLowBidReferenceOnly: true,
      qualifiedEnvComparisons: 0,
      F06Accepted: false,
      fullTaskAccepted: false,
    },
    null,
    2,
  ) + "\n",
);
console.log(
  JSON.stringify({
    status: "PASS",
    protocol,
    nativeLowBidReferenceCells: 2,
    qualifiedEnvComparisons: 0,
  }),
);
