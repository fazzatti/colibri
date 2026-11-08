/** Queued expiry boundaries through installed public packages and real engines. */
import { deepStrictEqual, ok, strictEqual } from "node:assert";
import { type EngineProfile, Env } from "@colibri/test-tooling/env";
import { RpcModel } from "@colibri/test-tooling/env/rpc";
import {
  Keypair,
  Operation,
  SorobanDataBuilder,
  TransactionBuilder,
  xdr,
} from "stellar-sdk";

/** Exercise the explicit timeout policy without changing authentication defaults. */
export async function runExpiryConsumer(profile?: EngineProfile) {
  const rows = [];
  const realNow = Date.now;
  let clock = 1_700_000_000;
  Date.now = () => clock * 1000;
  try {
    for (const kind of ["classic", "soroban"] as const) {
      for (const wrapped of [false, true]) {
        for (const expired of [false, true]) {
          clock = 1_700_000_000;
          const env = await Env.create({
            profile,
            enforceTimeout: true,
            seed: "queued-expiry-boundary",
          });
          const model = new RpcModel(env);
          try {
            strictEqual(env.inspect().config.enforce_timeout, true);
            strictEqual(env.inspect().config.envelope_auth, "enforce");
            strictEqual(env.inspect().config.contract_auth, "enforce");
            const source = await env.accounts.create({
              balanceStroops: 1_000_000_000n,
            });
            const payer = wrapped
              ? await env.accounts.create({ balanceStroops: 1_000_000_000n })
              : source;
            const account = async (address: string) => {
              const entry = await env.accounts.get(address);
              ok(entry?.data.type === "account");
              return entry.data.value;
            };
            const sourceBefore = await account(source.address);
            const payerBefore = await account(payer.address);
            const destination = Keypair.fromRawEd25519Seed(
              new Uint8Array(32).fill(237),
            ).publicKey();
            const maximum = clock + 20;
            const builder = new TransactionBuilder(
              await model.server.getAccount(source.address),
              { fee: "1000", networkPassphrase: env.networkPassphrase },
            ).setTimebounds(0, maximum);
            if (kind === "classic") {
              builder.addOperation(Operation.createAccount({
                destination,
                startingBalance: "1",
              }));
            } else {
              builder.addOperation(Operation.restoreFootprint({}))
                .setSorobanData(
                  new SorobanDataBuilder().setResourceFee(100000n).build(),
                );
            }
            const inner = builder.build();
            inner.sign(source.keypair);
            const tx = wrapped
              ? TransactionBuilder.buildFeeBumpTransaction(
                payer.keypair,
                "100000",
                inner,
                env.networkPassphrase,
              )
              : inner;
            if (wrapped) tx.sign(payer.keypair);
            const original = tx.toXDR();
            const sent = await model.server.sendTransaction(tx);
            strictEqual(sent.status, "PENDING");
            deepStrictEqual(await account(source.address), sourceBefore);
            deepStrictEqual(await account(payer.address), payerBefore);
            const pending = await model.snapshot();
            strictEqual(pending.pending.length, 1);
            strictEqual(pending.pending[0].envelope, original);

            // Timeout policy samples local time. Logical ledger time advances
            // independently, so equality cannot pass by checking the wrong clock.
            clock = maximum + Number(expired);
            const closingTime = env.ledger.info().timestamp + 5n;
            ok(closingTime < BigInt(maximum));
            const closed = await model.close({ timestamp: closingTime });
            ok(closed.nativeLedger);
            deepStrictEqual(closed.remaining, []);
            let charged = 0n;
            let code: string;
            if (expired) {
              deepStrictEqual(closed.included, []);
              strictEqual(closed.nativeLedger.rejected.length, 1);
              const rejected = closed.nativeLedger.rejected[0];
              strictEqual(rejected.hash, sent.hash);
              strictEqual(rejected.reason, "validation");
              ok(rejected.resultXdr);
              const result = xdr.TransactionResult.fromXDR(
                rejected.resultXdr,
                "base64",
              );
              strictEqual(
                result.result.type,
                wrapped ? "txFeeBumpInnerFailed" : "txTooLate",
              );
              code = result.result.type === "txFeeBumpInnerFailed"
                ? result.result.value.result.result.type
                : result.result.type;
              strictEqual(code, "txTooLate");
              deepStrictEqual(await account(source.address), sourceBefore);
              deepStrictEqual(await account(payer.address), payerBefore);
              strictEqual(closed.nativeLedger.feePoolDelta, "0");
              strictEqual(
                (await model.server.getTransaction(sent.hash)).status,
                "NOT_FOUND",
              );
              strictEqual(await env.accounts.get(destination), undefined);
            } else {
              deepStrictEqual(closed.included, [sent.hash]);
              deepStrictEqual(closed.nativeLedger.rejected, []);
              const result = await model.server.getTransaction(sent.hash);
              ok(result.status === "SUCCESS");
              strictEqual(result.envelopeXdr.toXDR("base64"), original);
              code = result.resultXdr.result.type;
              strictEqual(
                code,
                wrapped ? "txFeeBumpInnerSuccess" : "txSuccess",
              );
              charged = result.resultXdr.feeCharged;
              ok(charged > 0n && charged < BigInt(tx.fee));
              const bodyCost = kind === "classic" ? 10_000_000n : 0n;
              const sourceAfter = await account(source.address);
              strictEqual(sourceAfter.seqNum, sourceBefore.seqNum + 1n);
              strictEqual(
                sourceAfter.balance,
                sourceBefore.balance - bodyCost - (wrapped ? 0n : charged),
              );
              if (wrapped) {
                const payerAfter = await account(payer.address);
                strictEqual(payerAfter.balance, payerBefore.balance - charged);
                strictEqual(payerAfter.seqNum, payerBefore.seqNum);
              }
              strictEqual(closed.nativeLedger.feePoolDelta, charged.toString());
              if (kind === "classic") {
                strictEqual((await account(destination)).balance, 10_000_000n);
              }
            }
            const completed = await model.snapshot();
            strictEqual(completed.pending.length, 0);
            strictEqual(
              completed.ledgers.at(-1)?.transactions.length,
              expired ? 0 : 1,
            );
            await model.restore(completed);
            deepStrictEqual(await model.snapshot(), completed);
            rows.push({
              protocol: env.profile.protocol,
              engineSha256: env.profile.sha256,
              kind,
              wrapped,
              maximum,
              localTime: clock,
              closingTime: closingTime.toString(),
              expired,
              result: code,
              charged: charged.toString(),
              originalEnvelope: original,
              historyRestoredExactly: true,
            });
          } finally {
            await model.dispose();
          }
        }
      }
    }
  } finally {
    Date.now = realNow;
  }
  return rows;
}
