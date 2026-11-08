/** Local API-review example. Uses the existing lifecycle guest, without rebuilding it. */
import { Contract, LedgerEntries, type TransactionConfig } from "@colibri/core";
import { type Call, Env, HostExecutionError } from "@colibri/test-tooling/env";
import { Address, Asset, xdr } from "stellar-sdk";

function check(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

const env = await Env.create({
  seed: "colibri-functional-review",
  networkPassphrase: "Colibri functional review; isolated fixture only",
});
try {
  // Explicit fixture configuration, before a client binds the RPC model.
  await env.testing.ledger.set({ sequence: 1000, timestamp: 1700000000n });
  await env.testing.network.configure({
    min_ttl: 32,
    min_temp_ttl: 16,
    max_ttl: 512,
    rent_price: 100,
    persistent_rent_denominator: 10,
    temporary_rent_denominator: 10,
  });
  const alice = await env.accounts.create({
    name: "alice",
    balanceStroops: 1_000_000_000n,
  });
  const bob = await env.accounts.create({
    name: "bob",
    balanceStroops: 1_000_000_000n,
  });
  const config: TransactionConfig = {
    source: alice.account.address(),
    signers: [alice.account.signer()],
    fee: "100",
    timeout: 0,
  };
  const wasm = await Deno.readFile(
    new URL(import.meta.resolve(
      "colibri-internal/env-engine/fixtures/lifecycle/contract.wasm",
    )),
  );

  // Ordinary Colibri calls: real guest WASM, signed envelopes, model settlement.
  const client = new Contract({
    networkConfig: env.networkConfig,
    contractConfig: { wasm },
  });
  await client.loadSpecFromWasm();
  const uploaded = await client.uploadWasm(config);
  const deployed = await client.deploy({
    config,
    salt: new Uint8Array(32).fill(1),
  });
  await client.invoke({
    method: "put",
    methodArgs: { value: 7, temporary: false },
    config,
  });
  check(
    await client.read({
      method: "get",
      methodArgs: { temporary: false },
    }) === 7,
    "Colibri must read the executed guest's value",
  );
  const contract = client.getContractId();
  const nativeToken = await env.assets.deploySAC(Asset.native());
  const balance = await env.contracts.invoke({
    contract: nativeToken.address,
    method: "balance",
    args: [Address.fromString(bob.address).toScVal()],
  });
  check(
    balance.value === 1_000_000_000n,
    "The real native SAC must see the funded fixture account",
  );
  const persistent = xdr.LedgerKey.contractData(
    new xdr.LedgerKeyContractData({
      contract: Address.fromString(contract).toScAddress(),
      key: xdr.ScVal.scvSymbol("value"),
      durability: xdr.ContractDataDurability.persistent,
    }),
  );
  const baseline = await env.snapshots.capture();

  // Direct fixtures execute the host without charging an implicit transaction.
  const entries = new LedgerEntries({ networkConfig: env.networkConfig });
  const payerBefore = await entries.account({
    accountId: alice.account.address(),
  });
  const clockBefore = env.ledger.info();
  const call: Call = {
    contract,
    method: "auth_put",
    source: alice.address,
    args: [Address.fromString(bob.address).toScVal(), xdr.ScVal.scvU32(42)],
  };
  const mocked = await env.testing.auth.withImpersonatedAccount({
    address: bob.address,
    expected: [{ invocation: call }],
  }, (scope) => scope.contracts.invoke(call));
  check(
    mocked.settlement.kind === "none",
    "A fixture call must not charge fees",
  );
  const payerAfter = await entries.account({
    accountId: alice.account.address(),
  });
  check(
    payerBefore.balance === payerAfter.balance &&
      payerBefore.sequenceNumber === payerAfter.sequenceNumber,
    "Impersonation must not consume payer balance or sequence",
  );
  check(
    env.ledger.info().sequence === clockBefore.sequence &&
      env.ledger.info().timestamp === clockBefore.timestamp,
    "Direct fixture invocation must keep the ledger and time fixed",
  );

  // Recording is pure; the actual host verifies the signed authorization.
  const signedCall: Call = {
    ...call,
    args: [Address.fromString(bob.address).toScVal(), xdr.ScVal.scvU32(43)],
  };
  const digestBeforeSimulation = env.storage.digest();
  const simulation = await env.contracts.simulate(signedCall);
  check(
    env.storage.digest() === digestBeforeSimulation,
    "Simulation must not commit the predicted write",
  );
  const auth = await Promise.all(
    simulation.auth.map((entry) =>
      env.testing.auth.sign(entry, bob.keypair, env.ledger.info().sequence + 50)
    ),
  );
  await env.contracts.invoke({ ...signedCall, auth });
  check(
    await client.read({ method: "get", methodArgs: { temporary: false } }) ===
      43,
    "The host must accept the fixture's real signature",
  );

  // Guest failure after a write must roll that write back.
  const beforeFailure = env.storage.digest();
  let rejected = false;
  try {
    await env.contracts.invoke({
      contract,
      method: "extend_fail",
      source: alice.address,
      args: [
        xdr.ScVal.scvBool(false),
        xdr.ScVal.scvU32(100),
        xdr.ScVal.scvU32(200),
      ],
    });
  } catch (error) {
    check(
      error instanceof HostExecutionError,
      "The rollback check must observe an actual host execution failure",
    );
    rejected = true;
  }
  check(
    rejected && env.storage.digest() === beforeFailure,
    "Failed guest execution must leave storage unchanged",
  );

  // Explicit model closes advance time. Sweeping is named test maintenance.
  const live = (await env.storage.inspect([persistent]))[0];
  check(
    live.state === "live" && live.liveUntilLedger !== undefined,
    "The persistent value must have a live TTL",
  );
  while (env.ledger.info().sequence <= live.liveUntilLedger) {
    await env.rpc.close({ timestamp: env.ledger.info().timestamp + 1n });
  }
  await env.testing.storage.sweepExpired({ keys: [persistent], maxEntries: 1 });
  check(
    (await env.storage.inspect([persistent]))[0].state === "archived",
    "Explicit expiry maintenance must archive persistent data",
  );
  const quote = await env.storage.simulateRestore({ keys: [persistent] });
  const restored = await env.storage.restore({ keys: [persistent] });
  check(
    restored.settlement.kind === "none" &&
      (await env.storage.inspect([persistent]))[0].state === "live",
    "Direct restoration must recover the entry without an implicit payer",
  );

  // Restore the complete original model, then fork an independent test world.
  await env.snapshots.restore(baseline);
  check(
    await client.read({ method: "get", methodArgs: { temporary: false } }) ===
      7,
    "An existing client must read the restored baseline",
  );
  const child = await env.snapshots.fork(baseline);
  try {
    await child.contracts.invoke({
      contract,
      method: "put",
      source: alice.address,
      args: [xdr.ScVal.scvU32(99), xdr.ScVal.scvBool(false)],
    });
    check(
      await client.read({ method: "get", methodArgs: { temporary: false } }) ===
        7,
      "A fork must not change its parent",
    );
  } finally {
    await child.dispose();
  }
  console.log(JSON.stringify(
    {
      status: "PASS_FUNCTIONAL_DEMO",
      provider: env.kind,
      protocol: env.profile.protocol,
      contract,
      upload: uploaded.hash,
      deployment: deployed.hash,
      restoreQuote: String(quote.minimumResourceFee),
      checks: [
        "Colibri deployment and invocation",
        "funded accounts",
        "native SAC",
        "configuration",
        "scoped impersonation",
        "signed host authorization",
        "pure simulation",
        "rollback",
        "explicit ledger/time",
        "archive and restore",
        "snapshot and fork",
      ],
    },
    null,
    2,
  ));
} finally {
  await env.dispose();
}
