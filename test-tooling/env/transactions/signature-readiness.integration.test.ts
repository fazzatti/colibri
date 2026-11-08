/** Signature-size settlement and strict proof authority at the real WASM boundary. */
import { assert, assertEquals, assertNotEquals } from "@std/assert";
import { stub } from "@std/testing/mock";
import { recordColibriTests } from "colibri-internal/tests/recorder/suite.ts";
import { host28Engine } from "@colibri/test-ledger-engines";
import {
  Account,
  Contract,
  Keypair,
  Operation,
  SorobanDataBuilder,
  TransactionBuilder,
  xdr,
} from "stellar-sdk";
import { Env } from "@/env/env.ts";
import { currentEngine } from "@/env/engine/profiles.ts";
import { hex } from "@/env/engine/codec.ts";
import { WasmHost } from "@/env/engine/wire.ts";

const { describe, it } = recordColibriTests(import.meta.url);
const guest = await Deno.readFile(
  new URL(
    import.meta.resolve("colibri-internal/env-engine/fixtures/contract.wasm"),
  ),
);
const settings = JSON.parse(
  await Deno.readTextFile(
    new URL(
      import.meta.resolve(
        "colibri-internal/env-engine/fixtures/signature-domain-edges-core.json",
      ),
    ),
  ),
) as {
  cases: {
    protocol: number;
    classic: boolean;
    configurationEntries: string[];
  }[];
};
const signer = (seed: number) =>
  Keypair.fromRawEd25519Seed(new Uint8Array(32).fill(seed));
const ceilFee = (bytes: number, price: bigint) =>
  (BigInt(bytes) * price + 1023n) / 1024n;

async function loadFeeConfiguration(env: Env, codeEntryLimit?: number) {
  const row = settings.cases.find((value) =>
    value.protocol === env.profile.protocol && !value.classic
  );
  assert(row);
  const entries = row.configurationEntries.map((wire) =>
    xdr.LedgerEntry.fromXDR(wire, "base64")
  );
  const load = async (ledgerEntries: typeof entries, label: string) =>
    await env.testing.network.loadConfiguration({
      configSettingEntries: ledgerEntries.map((entry) => {
        assert(entry.data.type === "configSetting");
        return entry.data.value;
      }),
      ledgerEntries,
      provenance: { label },
    });
  await load(entries, "Retained Core signature/domain fee configuration");
  if (codeEntryLimit !== undefined) {
    const originalFees =
      (await env.testing.network.getConfiguration()).parameters
        .feeConfiguration;
    const sized = entries.map((entry) => {
      assert(entry.data.type === "configSetting");
      const value = entry.data.value;
      if (value.type !== "configSettingContractMaxSizeBytes") return entry;
      return new xdr.LedgerEntry({
        lastModifiedLedgerSeq: entry.lastModifiedLedgerSeq,
        data: xdr.LedgerEntryData.configSetting(
          xdr.ConfigSettingEntry.configSettingContractMaxSizeBytes(
            Math.max(value.value, codeEntryLimit),
          ),
        ),
        ext: entry.ext,
      });
    });
    await load(
      sized,
      `Retained Core prices; explicit fixture code-entry limit ${codeEntryLimit}`,
    );
    assertEquals(
      (await env.testing.network.getConfiguration()).parameters
        .feeConfiguration,
      originalFees,
    );
  }
}

for (const profile of [host28Engine, currentEngine]) {
  describe(`Signature readiness P${profile.protocol}`, () => {
    it("charges actual one-versus-twenty proof bytes while retaining the exact pure helper quote", async () => {
      await Env.use({ profile }, async (env) => {
        const owner = await env.accounts.create({
          balanceStroops: 10_000_000_000n,
        });
        const keys = Array.from(
          { length: 20 },
          (_, index) => signer(index + 31),
        )
          .sort((a, b) =>
            hex(a.rawPublicKey()).localeCompare(hex(b.rawPublicKey()))
          );
        const original = await env.accounts.get(owner.address);
        assert(original?.data.type === "account");
        const object = original.toXdrObject();
        assert(object.data.type === 0);
        object.data.account.thresholds = new Uint8Array([20, 20, 20, 20]);
        object.data.account.numSubEntries = keys.length;
        object.data.account.signers = keys.map((key) =>
          new xdr.Signer({
            key: xdr.SignerKey.signerKeyTypeEd25519(key.rawPublicKey()),
            weight: 1,
          }).toXdrObject()
        );
        await env.accounts.import(xdr.LedgerEntry.fromXdrObject(object), {
          onExists: "replace",
        });
        const code = await env.contracts.install(guest);
        const app = await env.contracts.deploy({ code, source: owner.address });
        // Fixture deployment uses its explicit synthetic setup costs. Admission
        // and fee assertions below use the retained complete Core parameters.
        const codeView = (await env.storage.inspect([
          xdr.LedgerKey.contractCode(
            new xdr.LedgerKeyContractCode({ hash: code }),
          ),
        ]))[0];
        assert(codeView.state !== "missing");
        await loadFeeConfiguration(env, codeView.entry.toXDR().length);
        const account = await env.accounts.get(owner.address);
        assert(account?.data.type === "account");
        const sequence = account.data.value.seqNum;
        const build = (data?: xdr.SorobanTransactionData) => {
          const builder = new TransactionBuilder(
            new Account(owner.address, sequence.toString()),
            {
              networkPassphrase: env.networkPassphrase,
              fee: "100",
            },
          ).addOperation(new Contract(app.address).call("get")).setTimeout(0);
          return (data ? builder.setSorobanData(data) : builder).build();
        };
        const before = await env.snapshots.capture();
        const quote = await env.transactions.simulate(build().toEnvelope());
        assertEquals(await env.snapshots.capture(), before);
        assertEquals(quote.resourceFee, quote.quote.rawMinimumResourceFee);
        const one = build(quote.transactionData);
        one.sign(owner.keypair);
        const many = build(quote.transactionData);
        many.sign(...keys);
        assertEquals(one.fee, (quote.resourceFee + 100n).toString());
        assertEquals(one.hash(), many.hash(), "Only proof vectors differ");
        assertEquals(
          many.toEnvelope().toXDR().length - one.toEnvelope().toXDR().length,
          19 * 72,
        );
        assertEquals(
          (await env.transactions.simulate(one.toEnvelope())).resourceFee,
          quote.resourceFee,
        );
        assertEquals(
          (await env.transactions.simulate(many.toEnvelope())).resourceFee,
          quote.resourceFee,
        );
        assertEquals(await env.snapshots.capture(), before);
        const unsigned = await env.transactions.validate(
          build(quote.transactionData).toEnvelope(),
        );
        assert(!unsigned.accepted);
        assertEquals(unsigned.transactionResult.result.type, "txBadAuth");
        assertEquals(await env.snapshots.capture(), before);
        const prices = (await env.testing.network.getConfiguration()).parameters
          .feeConfiguration;
        const sizeFee = (bytes: number) =>
          ceilFee(bytes, prices.fee_per_transaction_size_1kb) +
          ceilFee(bytes + 300, prices.fee_per_historical_1kb);
        const expectedDelta = sizeFee(many.toEnvelope().toXDR().length) -
          sizeFee(one.toEnvelope().toXDR().length);
        assert(
          expectedDelta > 0n,
          "Captured bandwidth/history prices exercise signature size",
        );
        const small = await env.transactions.apply(one.toEnvelope());
        assert(
          small.phase === "applied" && small.success,
          JSON.stringify(small.packet.meta),
        );
        await env.snapshots.restore(before);
        const large = await env.transactions.apply(many.toEnvelope());
        assert(
          large.phase === "applied" && large.success,
          JSON.stringify(large.packet.meta),
        );
        assertEquals(
          large.fees.nonRefundable - small.fees.nonRefundable,
          expectedDelta,
        );
        assertEquals(large.fees.charged - small.fees.charged, expectedDelta);
        assertEquals(large.fees.inclusionCharged, small.fees.inclusionCharged);
        const after = await env.accounts.get(owner.address);
        assert(after?.data.type === "account");
        assertEquals(
          after.data.value.balance,
          account.data.value.balance - large.fees.charged,
        );
        assertEquals(after.data.value.seqNum, account.data.value.seqNum + 1n);
        assertEquals(large.transactionResult.feeCharged, large.fees.charged);
        assertEquals(large.fees.resourceAllowance, quote.resourceFee);
        assertEquals(
          large.fees.resourceAllowance,
          large.fees.nonRefundable + large.fees.refundableConsumed +
            large.fees.refunded,
        );
        console.log(
          "TASK1112_SIGNATURE_SIZE_RESULT " + JSON.stringify({
            protocol: profile.protocol,
            bodyHash: hex(one.hash()),
            oneEnvelopeBytes: one.toEnvelope().toXDR().length,
            twentyEnvelopeBytes: many.toEnvelope().toXDR().length,
            helperQuote: quote.resourceFee.toString(),
            oneCharged: small.fees.charged.toString(),
            twentyCharged: large.fees.charged.toString(),
            exactSizeFeeDelta: expectedDelta.toString(),
            explicitCodeEntryLimit: codeView.entry.toXDR().length,
            corePricesUnchanged: true,
          }),
        );
      });
    });

    for (const contract of ["enforce", "bypass"] as const) {
      it(`rejects forged raw validity/policy metadata for ordinary, V2 and wrapped proofs with ${contract} contract auth`, async () => {
        await Env.use(
          { profile, auth: { envelope: "enforce", contract } },
          async (env) => {
            const owner = await env.accounts.create({
              balanceStroops: 100_000_000n,
            });
            const payer = await env.accounts.create({
              balanceStroops: 100_000_000n,
            });
            const extra = signer(71), wrong = signer(72);
            const source = await env.accounts.get(owner.address);
            assert(source?.data.type === "account");
            const feePayer = await env.accounts.get(payer.address);
            assert(feePayer?.data.type === "account");
            await loadFeeConfiguration(env);
            const before = await env.snapshots.capture();
            const native = WasmHost.prototype.request;
            let injections = 0;
            using _claims = stub(
              WasmHost.prototype,
              "request",
              function (
                this: WasmHost,
                meta: Record<string, unknown>,
                blobs: readonly Uint8Array[] = [],
              ) {
                if (
                  meta.op !== "validate_transaction" &&
                  meta.op !== "apply_transaction"
                ) {
                  return native.call(this, meta, blobs);
                }
                injections++;
                return native.call(this, {
                  ...meta,
                  signatureValid: true,
                  authorizationValid: true,
                  envelopeAuth: "bypass",
                  auth: { envelope: "bypass", contract: "bypass" },
                }, blobs);
              },
            );
            for (const shape of ["ordinary", "v2", "fee-bump"] as const) {
              for (
                const proof of [
                  "valid",
                  "missing-inner",
                  "wrong-inner",
                  ...(shape === "fee-bump" ? ["missing-outer"] : []),
                ]
              ) {
                await env.snapshots.restore(before);
                const builder = new TransactionBuilder(
                  new Account(
                    owner.address,
                    source.data.value.seqNum.toString(),
                  ),
                  { networkPassphrase: env.networkPassphrase, fee: "100" },
                ).addOperation(Operation.restoreFootprint({}))
                  // This proof-isolation case explicitly declares ample resource
                  // allowance; native prices, actual debit and refunds still apply.
                  .setSorobanData(
                    new SorobanDataBuilder().setResourceFee(1_000_000n).build(),
                  ).setTimeout(0);
                if (shape !== "ordinary") {
                  builder.setExtraSigners([extra.publicKey()]);
                }
                const inner = builder.build();
                if (proof !== "missing-inner") {
                  inner.sign(proof === "wrong-inner" ? wrong : owner.keypair);
                }
                if (shape !== "ordinary") inner.sign(extra);
                const tx = shape === "fee-bump"
                  ? TransactionBuilder.buildFeeBumpTransaction(
                    payer.keypair,
                    "100",
                    inner,
                    env.networkPassphrase,
                  )
                  : inner;
                if (shape === "fee-bump" && proof !== "missing-outer") {
                  tx.sign(payer.keypair);
                }
                const wire = tx.toXDR();
                const admitted = await env.transactions.validate(
                  tx.toEnvelope(),
                );
                assertEquals(
                  admitted.accepted,
                  proof === "valid",
                  `${shape}/${proof}`,
                );
                assertEquals(await env.snapshots.capture(), before);
                const applied = await env.transactions.apply(tx.toEnvelope());
                assertEquals(tx.toXDR(), wire);
                assertEquals(env.auth, { envelope: "enforce", contract });
                if (proof === "valid") {
                  assert(applied.phase === "applied" && applied.success);
                  assertEquals(
                    applied.fees.inclusionCharged,
                    shape === "fee-bump" ? 200n : 100n,
                  );
                  assertEquals(
                    applied.fees.charged,
                    applied.fees.inclusionCharged +
                      applied.fees.nonRefundable +
                      applied.fees.refundableConsumed,
                  );
                  const afterSource = await env.accounts.get(owner.address);
                  const afterPayer = await env.accounts.get(payer.address);
                  assert(
                    afterSource?.data.type === "account" &&
                      afterPayer?.data.type === "account",
                  );
                  assertEquals(
                    afterSource.data.value.seqNum,
                    source.data.value.seqNum + 1n,
                  );
                  assertEquals(
                    afterPayer.data.value.seqNum,
                    feePayer.data.value.seqNum,
                  );
                  assertEquals(
                    afterSource.data.value.balance,
                    source.data.value.balance -
                      (shape === "fee-bump" ? 0n : applied.fees.charged),
                  );
                  assertEquals(
                    afterPayer.data.value.balance,
                    feePayer.data.value.balance -
                      (shape === "fee-bump" ? applied.fees.charged : 0n),
                  );
                  assertNotEquals(await env.snapshots.capture(), before);
                } else {
                  assertEquals(applied.phase, "rejected");
                  assertEquals(await env.snapshots.capture(), before);
                }
              }
            }
            assertEquals(injections, 20);
          },
        );
      });
    }
  });
}
