/** Construction-only reference inputs. Their expected Core outcomes remain unrun. */
import { assert, assertEquals } from "@std/assert";
import { hash, Keypair, Operation, xdr } from "stellar-sdk";

export interface AdmissionGapInput {
  protocol: 28 | 29;
  /** An original valid ordinary Soroban reference, never mutated by this helper. */
  original: xdr.TransactionEnvelope;
  networkPassphrase: string;
  source: Keypair;
  issuer: Keypair;
  configuration: readonly xdr.ConfigSettingEntry[];
  /** The funded source's next sequence when the future Core capture builds inputs. */
  sequence: bigint;
}
export interface AdmissionGapCase {
  protocol: 28 | 29;
  name: string;
  requirement: "T12" | "T23" | "T33";
  expectedAdmission: "PENDING" | "ERROR";
  envelope: xdr.TransactionEnvelope;
  originalEnvelopeSha256: string;
  envelopeSha256: string;
  /** These are new named variants, not replacements for the original witnesses. */
  changedFields: readonly string[];
  observation: "CORE_NOT_RUN";
  applicationClaimed: false;
}
const hex = (bytes: Uint8Array) =>
  Array.from(bytes, (value) => value.toString(16).padStart(2, "0")).join("");

/** Prepare the missing finite admission variants without starting a Core process. */
export function resourceAdmissionGapCases(
  input: AdmissionGapInput,
): AdmissionGapCase[] {
  assert(input.protocol === 28 || input.protocol === 29);
  assert(input.source.publicKey() !== input.issuer.publicKey());
  assert(input.original.type === "envelopeTypeTx");
  const original = input.original.value.tx;
  assert(original.ext.type === "sorobanData");
  assertEquals(original.operations.length, 1);
  assertEquals(
    original.sourceAccount.toXDR(),
    xdr.MuxedAccount.keyTypeEd25519(input.source.rawPublicKey()).toXDR(),
    "reference variants must retain the original source",
  );
  assert(input.sequence > 0n);
  assertEquals(input.configuration.length, 19);
  assertEquals(
    new Set(input.configuration.map((entry) => entry.type)).size,
    19,
  );
  const compute = input.configuration.find((entry) =>
    entry.type === "configSettingContractComputeV0"
  );
  const ledger = input.configuration.find((entry) =>
    entry.type === "configSettingContractLedgerCostV0"
  );
  assert(compute?.type === "configSettingContractComputeV0");
  assert(ledger?.type === "configSettingContractLedgerCostV0");
  const instructions = Number(compute.value.txMaxInstructions);
  assert(Number.isSafeInteger(instructions) && instructions < 0xffffffff);
  const { txMaxDiskReadEntries, txMaxWriteLedgerEntries } = ledger.value;
  // The pinned target has two equal limits. Above-bound restoration therefore
  // exercises a coupled read/write declaration edge, never an isolated count.
  assertEquals(txMaxDiskReadEntries, txMaxWriteLedgerEntries);
  assert(txMaxDiskReadEntries > 0 && txMaxDiskReadEntries < 400);
  const data = original.ext.value;
  const baseline = input.original.toXDR();
  const originalHash = hex(hash(baseline));
  const cases: AdmissionGapCase[] = [];
  interface Variation {
    name: string;
    requirement: AdmissionGapCase["requirement"];
    accepted: boolean;
    operation?: xdr.Operation;
    readOnly?: xdr.LedgerKey[];
    readWrite?: xdr.LedgerKey[];
    indices?: number[];
    instructions?: number;
    readBytes?: number;
    writeBytes?: number;
    inclusionBid?: number;
    changedFields: string[];
  }
  const add = (variation: Variation) => {
    const inclusion = variation.inclusionBid ?? 100;
    const fullFee = data.resourceFee + BigInt(inclusion);
    assert(fullFee >= 0n && fullFee <= 0xffffffffn);
    const tx = new xdr.Transaction({
      sourceAccount: original.sourceAccount,
      fee: Number(fullFee),
      seqNum: input.sequence,
      cond: original.cond,
      memo: original.memo,
      operations: [variation.operation ?? original.operations[0]],
      ext: xdr.TransactionExt.sorobanData(
        new xdr.SorobanTransactionData({
          ext: variation.indices === undefined
            ? xdr.SorobanTransactionDataExt.v0()
            : xdr.SorobanTransactionDataExt.resourceExt(
              new xdr.SorobanResourcesExtV0({
                archivedSorobanEntries: variation.indices,
              }),
            ),
          resourceFee: data.resourceFee,
          resources: new xdr.SorobanResources({
            footprint: new xdr.LedgerFootprint({
              readOnly: variation.readOnly ?? [
                ...data.resources.footprint.readOnly,
              ],
              readWrite: variation.readWrite ?? [
                ...data.resources.footprint.readWrite,
              ],
            }),
            instructions: variation.instructions ?? instructions,
            diskReadBytes: variation.readBytes ??
              ledger.value.txMaxDiskReadBytes,
            writeBytes: variation.writeBytes ?? ledger.value.txMaxWriteBytes,
          }),
        }),
      ),
    });
    const payload = new xdr.TransactionSignaturePayload({
      networkId: hash(input.networkPassphrase),
      taggedTransaction: xdr.TransactionSignaturePayloadTaggedTransaction
        .envelopeTypeTx(tx),
    });
    const envelope = xdr.TransactionEnvelope.envelopeTypeTx(
      new xdr.TransactionV1Envelope({
        tx,
        signatures: [
          new xdr.DecoratedSignature({
            hint: input.source.signatureHint(),
            signature: input.source.sign(hash(payload.toXDR())),
          }),
        ],
      }),
    );
    cases.push({
      protocol: input.protocol,
      name: variation.name,
      requirement: variation.requirement,
      expectedAdmission: variation.accepted ? "PENDING" : "ERROR",
      envelope,
      originalEnvelopeSha256: originalHash,
      envelopeSha256: hex(hash(envelope.toXDR())),
      changedFields: variation.changedFields,
      observation: "CORE_NOT_RUN",
      applicationClaimed: false,
    });
  };
  for (const mode of ["explicit", "automatic"] as const) {
    for (const delta of [-1, 0, 1]) {
      const count = txMaxDiskReadEntries + delta;
      const keys = Array.from({ length: count }, (_, index) => {
        const digest = new Uint8Array(32).fill(0x71);
        new DataView(digest.buffer).setUint32(28, index, false);
        return xdr.LedgerKey.contractCode(
          new xdr.LedgerKeyContractCode({ hash: digest }),
        );
      });
      add({
        name: `${mode}-restoration-count-${count}`,
        requirement: "T12",
        accepted: delta <= 0,
        operation: mode === "explicit"
          ? Operation.restoreFootprint({})
          : original.operations[0],
        readOnly: [],
        readWrite: keys,
        indices: mode === "automatic"
          ? Array.from({ length: count }, (_, index) => index)
          : undefined,
        changedFields: [
          "sequence",
          "operation for explicit restoration only",
          "read/write footprint",
          "canonical resource declarations",
          "automatic restoration indices when applicable",
          "new reference signature",
        ],
      });
    }
  }
  const credit = (issuer: Keypair, code: Uint8Array) =>
    xdr.TrustLineAsset.assetTypeCreditAlphanum4(
      new xdr.AlphaNum4({ assetCode: code, issuer: issuer.xdrAccountId() }),
    );
  for (
    const [name, asset, accepted] of [
      ["native-asset", xdr.TrustLineAsset.assetTypeNative(), false],
      [
        "issuer-owned",
        credit(input.source, new TextEncoder().encode("READ")),
        false,
      ],
      ["invalid-credit-code", credit(input.issuer, new Uint8Array(4)), false],
      [
        "valid-credit-control",
        credit(input.issuer, new TextEncoder().encode("READ")),
        true,
      ],
    ] as const
  ) {
    add({
      name: `trustline-key-${name}`,
      requirement: "T23",
      accepted,
      readOnly: [
        xdr.LedgerKey.trustline(
          new xdr.LedgerKeyTrustLine({
            accountId: input.source.xdrAccountId(),
            asset,
          }),
        ),
      ],
      changedFields: [
        "sequence",
        "one read-only trustline declaration",
        "canonical resource declarations",
        "new reference signature",
      ],
    });
  }
  for (
    const dimension of [
      "valid-control",
      "instructions",
      "read-bytes",
      "write-bytes",
    ]
  ) {
    add({
      name: `high-inclusion-bid-${dimension}`,
      requirement: "T33",
      accepted: dimension === "valid-control",
      inclusionBid: 1000000,
      instructions: instructions + (dimension === "instructions" ? 1 : 0),
      readBytes: ledger.value.txMaxDiskReadBytes +
        (dimension === "read-bytes" ? 1 : 0),
      writeBytes: ledger.value.txMaxWriteBytes +
        (dimension === "write-bytes" ? 1 : 0),
      changedFields: [
        "sequence",
        "inclusion bid only, not resource-fee allowance",
        "one above-ceiling declaration for negative cases",
        "new reference signature",
      ],
    });
  }
  assertEquals(input.original.toXDR(), baseline);
  assertEquals(cases.length, 14);
  assertEquals(new Set(cases.map((row) => row.name)).size, cases.length);
  return cases;
}
