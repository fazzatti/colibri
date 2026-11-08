/** Additive actual-Core witnesses; never overwrites a fixture or changes original corpora. */
import { assert, assertEquals } from "@std/assert";
import {
  CoreEnv,
  type CoreStateSnapshot,
} from "@colibri/test-tooling/env/core";
import {
  FeeBumpTransaction,
  hash,
  Keypair,
  Operation,
  Transaction,
  xdr,
} from "stellar-sdk";
import {
  creationMatrixBalance,
  type CreationMatrixCase,
  creationMatrixCases,
  creationMatrixNetwork,
} from "colibri-internal/tests/env/creation-matrix.ts";

const output = Deno.args[0],
  binary = Deno.env.get("COLIBRI_CORE_BINARY"),
  manifestPath = Deno.env.get("COLIBRI_CORE_MANIFEST");
assert(output?.startsWith("/") && binary && manifestPath);
const manifest = JSON.parse(await Deno.readTextFile(manifestPath));
assertEquals(
  manifest.sha256,
  "380ab48642bd5ad59f6c3e9fce51413ebc03981c4c4b37917d68104121333e14",
);
assertEquals(creationMatrixCases.length, 260);
assertEquals(new Set(creationMatrixCases.map((c) => c.name)).size, 260);
const options = { binary, manifest };
const identity = (n: number) =>
  Keypair.fromRawEd25519Seed(new Uint8Array(32).fill(n));
const owner = identity(101),
  payer = identity(102),
  sponsor = identity(103),
  cosigner = identity(104),
  missing = identity(107);
const destinations = Array.from({ length: 100 }, (_, n) => identity(128 + n));
const hex = (b: Uint8Array) =>
  Array.from(b, (n) => n.toString(16).padStart(2, "0")).join("");
const mux = (k: Keypair) => xdr.MuxedAccount.keyTypeEd25519(k.rawPublicKey());
const key = (k: Keypair) =>
  xdr.LedgerKey.account(
    new xdr.LedgerKeyAccount({ accountId: k.xdrAccountId() }),
  );
const amount = (n: bigint) =>
  `${n / 10_000_000n}.${String(n % 10_000_000n).padStart(7, "0")}`;
const wrapped = (c: CreationMatrixCase) =>
  c.role === "fee-bump" || c.role === "fee-bump-source";
const baselines = new Map<string, CoreStateSnapshot>();

async function baseline(
  protocol: number,
  c: CreationMatrixCase,
  capacity = 1000,
) {
  const name =
    `${protocol}/${c.baseFee}/${c.baseReserve}/${c.kind}/${capacity}`;
  const prior = baselines.get(name);
  if (prior) return prior;
  const core = await CoreEnv.create({
    ...options,
    protocolVersion: protocol,
    testingHighLimits: false,
    emitClassicEvents: true,
    networkPassphrase: creationMatrixNetwork,
  });
  try {
    await core.upgrade({ baseReserve: c.baseReserve, maxTxSetSize: capacity });
    await core.close(BigInt(core.latest().closeTime) + 1n);
    for (const k of [owner, payer, sponsor]) {
      await core.createAccount(
        k,
        amount(
          k === sponsor && c.kind === "low-sponsor"
            ? 2n * BigInt(c.baseReserve)
            : creationMatrixBalance,
        ),
      );
    }
    if (c.kind === "owner-multisig" || c.kind === "payer-multisig") {
      const who = c.kind === "owner-multisig" ? owner : payer;
      const tx = core.build(who, [Operation.setOptions({
        lowThreshold: 2,
        medThreshold: 2,
        highThreshold: 2,
        signer: { ed25519PublicKey: cosigner.publicKey(), weight: 1 },
      })]);
      const sent = await core.submit(tx);
      assertEquals(sent.status, "PENDING");
      await core.close(BigInt(core.latest().closeTime) + 1n);
      assertEquals(core.transaction(sent.hash).status, "SUCCESS");
    }
    if (c.baseFee !== 100) {
      await core.upgrade({ baseFee: c.baseFee });
      await core.close(BigInt(core.latest().closeTime) + 1n);
    }
    const header = xdr.LedgerHeader.fromXDR(core.latest().headerXdr, "base64");
    assertEquals(header.baseFee, c.baseFee);
    assertEquals(header.baseReserve, c.baseReserve);
    assertEquals(header.maxTxSetSize, capacity);
    const value = await core.captureState();
    baselines.set(name, value);
    return value;
  } finally {
    await core.dispose();
  }
}

function build(core: CoreEnv, c: CreationMatrixCase) {
  const innerSource = c.role === "operation-source" ? payer : owner;
  const outerSource = c.role === "fee-bump-source" ? owner : payer;
  const sponsorshipSource = c.sameSponsor ? owner : sponsor;
  const operationCount = c.sponsored ? 3 : c.count;
  const fee = BigInt(c.baseFee) *
    BigInt(Math.max(operationCount, 1) + Number(wrapped(c)));
  const bid = c.bid === undefined ? fee : BigInt(c.bid);
  const funderPays = !wrapped(c)
    ? innerSource === owner
    : outerSource === owner;
  const starting = c.fundingDelta === undefined
    ? c.starting === undefined ? 2n * BigInt(c.baseReserve) : BigInt(c.starting)
    : creationMatrixBalance - 2n * BigInt(c.baseReserve) -
      (funderPays ? fee : 0n) + BigInt(c.fundingDelta);
  const operations: xdr.Operation[] = [];
  const signers = new Map<string, Keypair>([[
    innerSource.publicKey(),
    innerSource,
  ]]);
  const watched = new Map(
    [owner, payer, sponsor].map((k) => [k.publicKey(), k]),
  );
  const add = (source: Keypair, destination: Keypair, balance: bigint) => {
    operations.push(
      new xdr.Operation({
        sourceAccount: mux(source),
        body: xdr.OperationBody.createAccount(
          new xdr.CreateAccountOp({
            destination: destination.xdrAccountId(),
            startingBalance: balance,
          }),
        ),
      }),
    );
    signers.set(source.publicKey(), source);
    watched.set(source.publicKey(), source);
    watched.set(destination.publicKey(), destination);
  };
  if (c.sponsored) {
    operations.push(
      Operation.beginSponsoringFutureReserves({
        sponsoredId: destinations[0].publicKey(),
        source: sponsorshipSource.publicKey(),
      }),
    );
    add(owner, destinations[0], starting);
    operations.push(
      Operation.endSponsoringFutureReserves({
        source: destinations[0].publicKey(),
      }),
    );
    for (const k of [sponsorshipSource, destinations[0]]) {
      signers.set(k.publicKey(), k);
    }
  } else {
    for (let n = 0; n < c.count; n++) {
      const cascade = c.shape === "cascading" ||
        c.shape === "cascading-underfunded";
      const source = c.shape === "missing-source"
        ? missing
        : cascade && n === 1
        ? destinations[0]
        : owner;
      const dest = c.shape === "self"
        ? owner
        : c.shape === "duplicate"
        ? destinations[0]
        : c.shape === "first-existing" && n === 0
        ? payer
        : destinations[n];
      const balance = c.shape === "first-underfunded" && n === 0 ||
          c.shape === "last-underfunded" && n === 1
        ? 0x7fffffffffffffffn
        : cascade && n === 0
        ? 4n * BigInt(c.baseReserve) -
          BigInt(c.shape === "cascading-underfunded")
        : starting;
      add(source, dest, balance);
    }
  }
  if (c.kind === "owner-multisig" && !c.omitCosigner) {
    signers.set(cosigner.publicKey(), cosigner);
  }
  const inner = new Transaction(
    xdr.TransactionEnvelope.envelopeTypeTx(
      new xdr.TransactionV1Envelope({
        tx: new xdr.Transaction({
          sourceAccount: mux(innerSource),
          fee: wrapped(c)
            ? c.innerBid ?? c.baseFee * Math.max(operationCount, 1)
            : Number(bid),
          seqNum: core.account(innerSource.publicKey()).seqNum + 1n,
          cond: xdr.Preconditions.precondNone(),
          memo: xdr.Memo.memoNone(),
          operations,
          ext: xdr.TransactionExt.v0(),
        }),
        signatures: [],
      }),
    ),
    core.networkPassphrase,
  );
  for (const signer of signers.values()) inner.sign(signer);
  let transaction: Transaction | FeeBumpTransaction = inner;
  if (wrapped(c)) {
    const inside = inner.toEnvelope();
    assert(inside.type === "envelopeTypeTx");
    transaction = new FeeBumpTransaction(
      xdr.TransactionEnvelope.envelopeTypeTxFeeBump(
        new xdr.FeeBumpTransactionEnvelope({
          tx: new xdr.FeeBumpTransaction({
            feeSource: mux(outerSource),
            fee: bid,
            innerTx: xdr.FeeBumpTransactionInnerTx.envelopeTypeTx(inside.value),
            ext: xdr.FeeBumpTransactionExt.v0(),
          }),
          signatures: [],
        }),
      ),
      core.networkPassphrase,
    );
    transaction.sign(outerSource);
    if (c.kind === "payer-multisig" && !c.omitCosigner) {
      transaction.sign(cosigner);
    }
  }
  return {
    transaction,
    keys: [...watched.values()].map(key).sort((a, b) =>
      hex(a.toXDR()).localeCompare(hex(b.toXDR()))
    ),
  };
}
async function entries(core: CoreEnv, keys: xdr.LedgerKey[]) {
  return (await core.readLedgerEntries(keys)).entries.flatMap((entry) => {
    if (!entry) return [];
    assert(entry.data.type === "account");
    const k = xdr.LedgerKey.account(
      new xdr.LedgerKeyAccount({ accountId: entry.data.value.accountId }),
    );
    return [{ keyHex: hex(k.toXDR()), entryHex: hex(entry.toXDR()) }];
  }).sort((a, b) => a.keyHex.localeCompare(b.keyHex));
}

interface Entry {
  keyHex: string;
  entryHex: string;
}
interface Row {
  protocol: number;
  name: string;
  configuration: CreationMatrixCase;
  admitted: boolean;
  baseFee: number;
  baseReserve: number;
  networkIdHex: string;
  admission: { ledger: number; timestamp: string; headerHex: string };
  closedLedger: {
    ledger: number;
    timestamp: string;
    headerHex: string;
    fullMetadataHex?: string;
  } | null;
  keysHex: string[];
  beforeTransaction: Entry[];
  after: Entry[];
  envelopeHex: string;
  transactionResultHex: string | null;
  transactionMetaHex: string | null;
  feeProcessingHex: string[];
  // Legacy prefix observations predate these additive diagnostics; their
  // original producer already asserted the processing count before recording.
  lookupStatus?: string;
  processingCount?: number;
}
const bytes = (value: string) =>
  Uint8Array.from(value.match(/../g) ?? [], (v) => Number.parseInt(v, 16));
async function observe(
  core: CoreEnv,
  protocol: number,
  c: CreationMatrixCase,
): Promise<Row> {
  const { transaction, keys } = build(core, c);
  const latest = core.latest(), before = await entries(core, keys);
  const header = xdr.LedgerHeader.fromXDR(latest.headerXdr, "base64");
  assertEquals(header.baseFee, c.baseFee);
  assertEquals(header.baseReserve, c.baseReserve);
  const submit = await core.submit(transaction);
  assert(submit.status === "ERROR" || submit.status === "PENDING");
  let result: xdr.TransactionResult | null = null,
    metadataHex: string | null = null;
  let feeProcessingHex: string[] = [],
    processingCount: number | undefined,
    lookupStatus: string = submit.status;
  let closedLedger: Row["closedLedger"] = null;
  if (submit.status === "PENDING") {
    const closed = await core.close(BigInt(latest.closeTime) + 1n),
      actual = core.transaction(submit.hash);
    lookupStatus = actual.status;
    const metadata = xdr.LedgerCloseMeta.fromXDR(closed.metadataXdr, "base64");
    processingCount = metadata.value.txProcessing.length;
    assertEquals(metadata.value.ledgerHeader.header.baseFee, c.baseFee);
    assertEquals(metadata.value.ledgerHeader.header.baseReserve, c.baseReserve);
    closedLedger = {
      ledger: closed.sequence,
      timestamp: closed.closeTime,
      headerHex: hex(metadata.value.ledgerHeader.header.toXDR()),
      ...(actual.status === "NOT_FOUND"
        ? { fullMetadataHex: hex(metadata.toXDR()) }
        : {}),
    };
    if (actual.status !== "NOT_FOUND") {
      result = xdr.TransactionResult.fromXDR(actual.resultXdr, "base64");
      assertEquals(processingCount, 1);
      metadataHex = hex(
        metadata.value.txProcessing[0].txApplyProcessing.toXDR(),
      );
      feeProcessingHex = metadata.value.txProcessing[0].feeProcessing.map((v) =>
        hex(v.toXDR())
      );
    }
  } else {
    assert(submit.error, c.name);
    result = xdr.TransactionResult.fromXDR(submit.error, "base64");
    assertEquals(core.latest(), latest);
  }
  return {
    protocol,
    name: c.name,
    configuration: c,
    admitted: submit.status === "PENDING",
    baseFee: header.baseFee,
    baseReserve: header.baseReserve,
    networkIdHex: hex(hash(core.networkPassphrase)),
    admission: {
      ledger: latest.sequence,
      timestamp: latest.closeTime,
      headerHex: hex(header.toXDR()),
    },
    closedLedger,
    keysHex: keys.map((k) => hex(k.toXDR())),
    beforeTransaction: before,
    after: await entries(core, keys),
    envelopeHex: hex(transaction.toEnvelope().toXDR()),
    transactionResultHex: result ? hex(result.toXDR()) : null,
    transactionMetaHex: metadataHex,
    feeProcessingHex,
    lookupStatus,
    processingCount,
  };
}
function verifyCell(row: Row, protocol: number, c: CreationMatrixCase) {
  assertEquals(row.protocol, protocol);
  assertEquals(row.name, c.name);
  assertEquals(row.configuration, c);
  assertEquals(row.baseFee, c.baseFee);
  assertEquals(row.baseReserve, c.baseReserve);
  assertEquals(row.networkIdHex, hex(hash(creationMatrixNetwork)));
  assertEquals(row.admitted, c.expected.admitted, c.name);
  // Normal cells are deliberately uncongested. Admission alone never proves
  // inclusion; excluded rows are retained as counterexamples rather than hidden.
  assertEquals(row.transactionMetaHex !== null, c.expected.admitted, c.name);
  assert(row.transactionResultHex !== null, c.name);
  const result = xdr.TransactionResult.fromXDR(bytes(row.transactionResultHex));
  assertEquals(result.result.type, c.expected.outer, c.name);
  const body = result.result.type === "txFeeBumpInnerSuccess" ||
      result.result.type === "txFeeBumpInnerFailed"
    ? result.result.value.result.result
    : result.result;
  if (c.expected.inner) assertEquals(body.type, c.expected.inner, c.name);
  if (c.expected.operation) {
    assert(body.type === "txSuccess" || body.type === "txFailed");
    const operation = body.value[c.expected.operationIndex ?? 0];
    let code: string = operation.type;
    if (operation.type === "opInner") {
      assert(operation.value.type === "createAccount");
      code = operation.value.value.type;
    }
    assertEquals(code, c.expected.operation, c.name);
  }
  if (row.admitted) {
    assertEquals(
      result.feeCharged,
      BigInt(row.baseFee) *
        BigInt((c.sponsored ? 3 : c.count) + Number(wrapped(c))),
      c.name,
    );
    const header = xdr.LedgerHeader.fromXDR(bytes(row.admission.headerHex));
    assert(header.maxTxSetSize >= c.count + Number(wrapped(c)), c.name);
  } else assertEquals(row.after, row.beforeTransaction, c.name);
}
const rows: Row[] = [],
  failures: { protocol: number; name: string; error: string }[] = [];
const resumePath = Deno.args[1];
assert(resumePath === undefined || resumePath.startsWith("/"));
const resumeBytes = resumePath ? await Deno.readFile(resumePath) : undefined;
const resumed: Row[] = resumeBytes
  ? new TextDecoder().decode(resumeBytes).trim().split("\n").map((s) =>
    JSON.parse(s)
  )
  : [];
assert(resumed.length <= creationMatrixCases.length * 2);

// Preserve the original capacity boundary as an independent observed control.
// This is the documented aggregate-operation limitation, not a body/fee bypass.
const controlCase = creationMatrixCases.find((c) =>
  c.name === "fee-100-fee-bump-100-exact"
)!;
const controlCore = await CoreEnv.fromState(
  await baseline(28, controlCase, 100),
  options,
);
let capacityControl: Row;
try {
  capacityControl = await observe(controlCore, 28, controlCase);
  await Deno.writeTextFile(
    output + ".capacity-control.json",
    JSON.stringify(capacityControl, null, 2) + "\n",
    { createNew: true },
  );
  assertEquals(capacityControl.admitted, true);
  assertEquals(capacityControl.lookupStatus, "NOT_FOUND");
  assertEquals(capacityControl.processingCount, 0);
  assertEquals(capacityControl.transactionResultHex, null);
  assertEquals(capacityControl.transactionMetaHex, null);
  assertEquals(capacityControl.after, capacityControl.beforeTransaction);
  assertEquals(
    xdr.LedgerHeader.fromXDR(bytes(capacityControl.admission.headerHex))
      .maxTxSetSize,
    100,
  );
  console.log(
    "Verified original capacity100 control: accepted101-resource wrapper, empty Core ledger, exact no-fee/no-sequence state",
  );
} finally {
  await controlCore.dispose();
}
let position = 0;
for (const protocol of [28, 29]) {
  for (const c of creationMatrixCases) {
    let row = resumed[position++];
    if (!row) {
      const core = await CoreEnv.fromState(
        await baseline(protocol, c),
        options,
      );
      try {
        row = await observe(core, protocol, c);
      } finally {
        await core.dispose();
      }
      await Deno.writeTextFile(
        output + ".rows.jsonl",
        JSON.stringify(row) + "\n",
        { append: true },
      );
    }
    rows.push(row);
    try {
      verifyCell(row, protocol, c);
    } catch (cause) {
      failures.push({ protocol, name: c.name, error: String(cause) });
    }
    console.log(
      `P${protocol} ${c.name}: ${row.admitted ? "PENDING" : "ERROR"}/${
        row.transactionMetaHex !== null ? "included" : "not-included"
      }${position <= resumed.length ? " (preserved)" : ""}`,
    );
  }
}
assertEquals(rows.length, creationMatrixCases.length * 2);
await Deno.writeTextFile(
  output,
  JSON.stringify(
    {
      schema: 1,
      coreRevision: "a9d72b0cac3a89ebbcf926af449ac73089e0f8f7",
      coreSha256: manifest.sha256,
      testingHighLimits: false,
      classicEventsEnabled: true,
      networkPassphrase: creationMatrixNetwork,
      casesPerProtocol: creationMatrixCases.length,
      caseNames: creationMatrixCases.map((c) => c.name),
      resumedPrefix: resumeBytes
        ? { rows: resumed.length, sha256: hex(hash(resumeBytes)) }
        : null,
      capacityControl,
      failures,
      cases: rows,
    },
    null,
    2,
  ) + "\n",
  { createNew: true },
);
assertEquals(
  failures,
  [],
  "Declared Core cells disagree; retain witnesses and diagnose without changing assertions",
);
console.log(
  `Wrote ${rows.length} original actual-Core witnesses (${resumed.length} unchanged observations preserved) to ${output}`,
);
