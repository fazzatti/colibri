/** Signed wrapper clients against installed packages, without fixture bypasses. */
import { deepStrictEqual } from "node:assert";
import { type EngineProfile, Env } from "@colibri/test-tooling/env";
import { RpcModel } from "@colibri/test-tooling/env/rpc";
import { serveRpc } from "@colibri/test-tooling/env/rpc/node";
import {
  Keypair,
  Operation,
  rpc,
  SorobanDataBuilder,
  TransactionBuilder,
} from "stellar-sdk";

function equal(actual: unknown, expected: unknown, context: string): void {
  if (actual !== expected) {
    throw new Error(
      `${context}: expected ${String(expected)}, got ${String(actual)}`,
    );
  }
}

/** Exercise both ordinary SDK wrapper kinds through each public transport. */
export async function runFeeBumpConsumer(
  options: { profile?: EngineProfile; transport: "memory" | "http" },
) {
  const env = await Env.create({
    seed: "installed-signed-wrapper-consumer",
    ...(options.profile ? { profile: options.profile } : {}),
  });
  const model = new RpcModel(env);
  const listener = options.transport === "http"
    ? await serveRpc(model, { port: 0 })
    : undefined;
  const server = listener
    ? new rpc.Server(listener.url, { allowHttp: true })
    : model.server;
  const results = [];
  try {
    equal(env.inspect().config.envelope_auth, "enforce", "strict envelopes");
    equal(
      env.inspect().config.contract_auth,
      "enforce",
      "strict contract auth",
    );
    for (const kind of ["classic", "soroban"] as const) {
      const source = await env.accounts.create({
        balanceStroops: 1_000_000_000n,
      });
      const payer = await env.accounts.create({
        balanceStroops: 1_000_000_000n,
      });
      const destination = Keypair.fromRawEd25519Seed(
        new Uint8Array(32).fill(229),
      );
      const nativeAccount = async (address: string) => {
        const entry = await env.accounts.get(address);
        if (entry?.data.type !== "account") throw new Error("ACCOUNT_MISSING");
        return entry.data.value;
      };
      const sourceBefore = await nativeAccount(source.address);
      const payerBefore = await nativeAccount(payer.address);
      const builder = new TransactionBuilder(
        await server.getAccount(source.address),
        {
          fee: kind === "classic" ? "1000" : "100",
          networkPassphrase: env.networkPassphrase,
        },
      );
      if (kind === "classic") {
        builder.addOperation(Operation.createAccount({
          destination: destination.publicKey(),
          startingBalance: "1",
        }));
      } else {
        builder.addOperation(Operation.restoreFootprint({})).setSorobanData(
          new SorobanDataBuilder().setResourceFee(100000n).build(),
        );
      }
      const inner = builder.setTimeout(0).build();
      // The SDK adds resourceFee itself; its fee option is inclusion per op.
      equal(
        inner.fee,
        kind === "classic" ? "1000" : "100100",
        "inner total fee",
      );
      const unsignedInner = TransactionBuilder.buildFeeBumpTransaction(
        payer.keypair,
        "100000",
        inner,
        env.networkPassphrase,
      );
      unsignedInner.sign(payer.keypair);
      const before = await env.snapshots.capture();
      equal(
        (await server.sendTransaction(unsignedInner)).status,
        "ERROR",
        "missing inner signature",
      );
      equal(
        (await env.snapshots.capture()).bytes.toString(),
        before.bytes.toString(),
        "inner rejection state",
      );
      inner.sign(source.keypair);
      const wrapper = TransactionBuilder.buildFeeBumpTransaction(
        payer.keypair,
        "100000",
        inner,
        env.networkPassphrase,
      );
      equal(
        (await server.sendTransaction(wrapper)).status,
        "ERROR",
        "missing outer signature",
      );
      equal(
        (await env.snapshots.capture()).bytes.toString(),
        before.bytes.toString(),
        "outer rejection state",
      );
      wrapper.sign(payer.keypair);
      const original = wrapper.toXDR();
      const sent = await server.sendTransaction(wrapper);
      equal(sent.status, "PENDING", "signed wrapper admitted");
      equal(wrapper.toXDR(), original, "client preserves original signatures");
      equal(
        (await nativeAccount(source.address)).balance,
        sourceBefore.balance,
        "admission source balance",
      );
      equal(
        (await nativeAccount(source.address)).seqNum,
        sourceBefore.seqNum,
        "admission source sequence",
      );
      equal(
        (await nativeAccount(payer.address)).balance,
        payerBefore.balance,
        "admission payer balance",
      );
      equal(
        (await nativeAccount(payer.address)).seqNum,
        payerBefore.seqNum,
        "admission payer sequence",
      );
      const pending = await model.snapshots.capture();
      const closed = await model.close();
      equal(closed.included.length, 1, "one included wrapper");
      equal(closed.included[0], sent.hash, "outer identity");
      const result = await server.getTransaction(sent.hash);
      if (result.status !== "SUCCESS") {
        throw new Error("WRAPPER_EXECUTION_FAILED");
      }
      equal(
        result.envelopeXdr.toXDR("base64"),
        original,
        "history preserves signed wrapper",
      );
      equal(
        result.resultXdr.result.type,
        "txFeeBumpInnerSuccess",
        "inner success exposed",
      );
      const fee = result.resultXdr.feeCharged;
      if (fee < 200n || fee >= BigInt(wrapper.fee)) {
        throw new Error("WRAPPER_CLEARING_OR_REFUND");
      }
      if (kind === "classic") {
        equal(fee, 200n, "Classic wrapper inclusion charge");
      }
      const sourceAfter = await nativeAccount(source.address);
      const payerAfter = await nativeAccount(payer.address);
      equal(
        sourceAfter.seqNum,
        sourceBefore.seqNum + 1n,
        "inner sequence consumed once",
      );
      equal(
        sourceAfter.balance,
        sourceBefore.balance - (kind === "classic" ? 10_000_000n : 0n),
        "source pays only operation funding",
      );
      equal(
        payerAfter.seqNum,
        payerBefore.seqNum,
        "outer payer sequence unchanged",
      );
      equal(
        payerAfter.balance,
        payerBefore.balance - fee,
        "separate payer net settlement",
      );
      if (kind === "classic") {
        equal(
          (await nativeAccount(destination.publicKey())).balance,
          10_000_000n,
          "created account funding",
        );
      }
      const completed = await model.snapshots.capture();
      await model.snapshots.restore(
        await model.snapshots.import(await model.snapshots.export(completed)),
      );
      deepStrictEqual(
        await model.snapshots.capture(),
        completed,
        "installed history restore",
      );
      await model.restore(pending);
      deepStrictEqual(
        await model.close(),
        closed,
        "signed wrapper replay",
      );
      equal(
        (await nativeAccount(payer.address)).balance,
        payerAfter.balance,
        "replay charges only once",
      );
      results.push({
        kind,
        hash: sent.hash,
        feeCharged: fee.toString(),
        originalEnvelope: original,
        checks: [
          "missing inner and outer signatures reject without state changes",
          "original signed wrapper admitted then settled",
          "inner source and outer payer roles, fee/refund and sequence",
          "exact history snapshot and replay",
        ],
      });
    }
    return {
      protocol: env.profile.protocol,
      engineSha256: env.profile.sha256,
      transport: options.transport,
      results,
    };
  } finally {
    await listener?.close();
    await model.dispose();
  }
}
