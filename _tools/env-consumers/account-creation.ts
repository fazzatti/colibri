/** Real Classic creation through public SDK/Colibri APIs in every portable runtime. */
import { createClassicTransactionPipeline } from "@colibri/core/classic-transaction";
import { Env } from "@colibri/test-tooling/env";
import { Keypair, Operation, TransactionBuilder } from "stellar-sdk";
import type { EnvConsumerOptions } from "./bound-network.ts";

function equal(actual: unknown, expected: unknown, context: string): void {
  if (actual !== expected) {
    throw new Error(
      `${context}: expected ${String(expected)}, got ${String(actual)}`,
    );
  }
}

export async function runAccountCreationConsumer(
  options: EnvConsumerOptions = {},
) {
  const env = await Env.create({
    seed: `${options.seed ?? "installed-env-consumer"}-creation`,
    ...(options.engineWasm ? { wasm: options.engineWasm } : {}),
    ...(options.profile ? { profile: options.profile } : {}),
  });
  const checks: string[] = [];
  try {
    const source = await env.accounts.create({
      balanceStroops: 1_000_000_000n,
    });
    const created = Keypair.fromRawEd25519Seed(new Uint8Array(32).fill(216));
    const next = Keypair.fromRawEd25519Seed(new Uint8Array(32).fill(217));
    equal(
      source.keypair.publicKey(),
      source.address,
      "fixture keypair address",
    );
    equal(
      source.account.signer(),
      source.signer,
      "fixture Colibri signer identity",
    );
    const send = createClassicTransactionPipeline({
      networkConfig: env.networkConfig,
    });
    const result = await send({
      operations: [
        Operation.createAccount({
          destination: created.publicKey(),
          startingBalance: "3",
        }),
      ],
      config: {
        source: source.address,
        fee: "1000",
        timeout: 0,
        signers: [source.signer],
      },
    });
    equal(result.feeCharged, 100n, "Classic configured charge, not full bid");
    equal(
      result.operations[0].type,
      "createAccount",
      "Classic result operation",
    );
    equal(
      result.operations[0].result.type,
      "createAccountSuccess",
      "Classic operation success",
    );
    const ledger = env.ledger.info().sequence;
    const entry = await env.accounts.get(created.publicKey());
    if (!entry || entry.data.type !== "account") {
      throw new Error("CREATED_ACCOUNT_MISSING");
    }
    equal(
      entry.data.value.seqNum,
      BigInt(ledger) << 32n,
      "ledger-derived creation sequence",
    );
    equal(entry.data.value.balance, 30_000_000n, "actual transferred funding");
    const funded = await env.accounts.get(source.address);
    if (!funded || funded.data.type !== "account") {
      throw new Error("FUNDING_ACCOUNT_MISSING");
    }
    equal(
      funded.data.value.balance,
      969_999_900n,
      "original funding source debit",
    );
    checks.push(
      "Typed fixture keypair/Colibri signer and normal callable Classic client",
    );
    checks.push(
      "Actual funding, configured inclusion fee and ledger-derived native sequence",
    );

    const transaction = new TransactionBuilder(
      await env.rpc.server.getAccount(created.publicKey()),
      {
        fee: "1000",
        networkPassphrase: env.networkPassphrase,
      },
    ).addOperation(
      Operation.createAccount({
        destination: next.publicKey(),
        startingBalance: "1",
      }),
    )
      .setTimeout(0).build();
    transaction.sign(created);
    const sent = await env.rpc.server.sendTransaction(transaction);
    equal(sent.status, "PENDING", "new account subsequently submits");
    const receipt = await env.rpc.server.getTransaction(sent.hash);
    if (receipt.status !== "SUCCESS") {
      throw new Error("SUBSEQUENT_CREATION_FAILED");
    }
    equal(
      receipt.envelopeXdr.toXDR("base64"),
      transaction.toXDR(),
      "original signed envelope",
    );
    equal(receipt.resultXdr.feeCharged, 100n, "subsequent Classic charge");
    if (receipt.resultMetaXdr.type !== "v4") {
      throw new Error("CLASSIC_V4_METADATA_REQUIRED");
    }
    equal(
      receipt.resultMetaXdr.value.sorobanMeta,
      null,
      "no Soroban resource settlement",
    );
    checks.push(
      "New account signs its next transaction; exact envelope and non-Soroban metadata",
    );

    const rolledBack = Keypair.fromRawEd25519Seed(new Uint8Array(32).fill(218));
    const missing = Keypair.fromRawEd25519Seed(new Uint8Array(32).fill(219));
    const multi = new TransactionBuilder(
      await env.rpc.server.getAccount(source.address),
      {
        fee: "1000",
        networkPassphrase: env.networkPassphrase,
      },
    ).addOperation(
      Operation.createAccount({
        destination: rolledBack.publicKey(),
        startingBalance: "1",
      }),
    )
      .addOperation(
        Operation.createAccount({
          destination: missing.publicKey(),
          startingBalance: "0.9999999",
        }),
      )
      .setTimeout(0).build();
    multi.sign(source.keypair);
    const failed = await env.rpc.server.sendTransaction(multi);
    equal(failed.status, "PENDING", "included failure admission");
    const failure = await env.rpc.server.getTransaction(failed.hash);
    if (failure.status !== "FAILED") {
      throw new Error("MULTI_OPERATION_MUST_FAIL");
    }
    equal(failure.resultXdr.feeCharged, 200n, "included failure charge");
    equal(
      await env.accounts.get(rolledBack.publicKey()),
      undefined,
      "first operation rolled back",
    );
    equal(
      await env.accounts.get(missing.publicKey()),
      undefined,
      "failed operation absent",
    );
    const after = await env.accounts.get(source.address);
    if (!after || after.data.type !== "account") {
      throw new Error("FUNDING_ACCOUNT_MISSING");
    }
    equal(
      after.data.value.balance,
      969_999_700n,
      "failure retains only fee debit",
    );
    checks.push(
      "Multi-creation failure rolls back every operation while retaining canonical fee/sequence phases",
    );

    const snapshot = await env.snapshots.capture();
    const fork = await env.snapshots.fork(snapshot);
    try {
      equal(
        (await fork.snapshots.capture()).bytes.toString(),
        snapshot.bytes.toString(),
        "exact independent fork",
      );
      await fork.reset();
      equal(
        await fork.accounts.get(created.publicKey()),
        undefined,
        "fork reset clears created accounts",
      );
      equal(
        (await env.snapshots.capture()).bytes.toString(),
        snapshot.bytes.toString(),
        "fork/reset isolation",
      );
    } finally {
      await fork.dispose();
    }
    await env.snapshots.restore(await env.snapshots.import(snapshot.bytes));
    equal(
      (await env.snapshots.capture()).bytes.toString(),
      snapshot.bytes.toString(),
      "exact snapshot restore",
    );
    checks.push(
      "Exact public snapshot/import/restore, independent fork/reset and disposal",
    );
    return {
      protocol: env.profile.protocol,
      engineSha256: env.profile.sha256,
      createdLedger: ledger,
      checks,
    };
  } finally {
    await env.dispose();
  }
}
