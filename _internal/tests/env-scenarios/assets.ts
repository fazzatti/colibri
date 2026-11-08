import { assert, assertEquals, assertRejects } from "@std/assert";
import {
  Event,
  sendTransaction,
  SEP41Events,
  StellarAsset,
  StellarAssetContract,
} from "@colibri/core";
import { type Call } from "@colibri/test-tooling/env";
import {
  Address,
  Asset,
  nativeToScVal,
  Operation,
  TransactionBuilder,
  xdr,
} from "stellar-sdk";
import { Api, assembleTransaction } from "stellar-sdk/rpc";
import { definition } from "colibri-internal/tests/env-scenarios/inventory.ts";
import { jsonValue } from "colibri-internal/tests/env-scenarios/harness.ts";
import { config } from "colibri-internal/tests/env-scenarios/shared.ts";
import type { ScenarioContext } from "colibri-internal/tests/env-scenarios/types.ts";

const address = (value: string) => Address.fromString(value).toScVal();
const amount = (value: bigint) => nativeToScVal(value, { type: "i128" });
/** Signed SAC transactions use real host asset/auth logic and the declared payer subset. */
export async function assetContracts(context: ScenarioContext) {
  const control = context.provider.controls?.assets;
  if (!control) {
    for (const check of definition("C15").checks) {
      context.unsupported(
        check,
        "Direct SAC/trust fixture setup has not been supplied by this provider",
        context.provider.identity,
      );
    }
    return;
  }
  const networkConfig = context.provider.networkConfig;
  const issuer = context.source;
  const alice = context.admin;
  const bob = context.stranger;
  const signed = async (call: Call, signer: typeof issuer) => {
    const simulation = await control.contracts.simulate(call);
    const latest = await nativeClient.contract.rpc.getLatestLedger();
    const auth = await Promise.all(simulation.auth.map(async (entry) => {
      const signed = await signer.signSorobanAuthEntry(
        entry,
        latest.sequence + 50,
        networkConfig.networkPassphrase,
      );
      return xdr.SorobanAuthorizationEntry.fromXdr(
        signed.toXdr("base64"),
        "base64",
      );
    }));
    return control.contracts.invoke({ ...call, auth });
  };
  const native = await control.assets.deploySAC(Asset.native());
  assertEquals(
    native.address,
    Asset.native().contractId(networkConfig.networkPassphrase),
  );
  const nativeClient = new StellarAssetContract({
    asset: Asset.native(),
    networkConfig,
  });
  const beforeAlice = await nativeClient.balance({ id: alice.publicKey() });
  const beforeBob = await nativeClient.balance({ id: bob.publicKey() });
  // A separate ordinary fee source prevents unsupported operation mutation of its own payer.
  const transferred = await nativeClient.transfer({
    from: alice.publicKey(),
    to: bob.publicKey(),
    amount: 123n,
    config: { ...config(context), signers: [issuer, alice] },
  });
  context.check("native-balance-transfer", {
    senderDelta: beforeAlice -
      await nativeClient.balance({ id: alice.publicKey() }),
    recipientDelta: await nativeClient.balance({ id: bob.publicKey() }) -
      beforeBob,
  }, { senderDelta: 123n, recipientDelta: 123n });
  const issuedAsset = new Asset("USD", issuer.publicKey());
  const issued = await control.assets.deploySAC(issuedAsset);
  assertEquals(
    issued.address,
    issuedAsset.contractId(networkConfig.networkPassphrase),
  );
  const issuedClient = new StellarAssetContract({
    asset: issuedAsset,
    networkConfig,
  });
  for (const holder of [alice, bob]) {
    await issuedClient.trust({
      address: holder.publicKey(),
      config: { ...config(context), signers: [issuer, holder] },
    });
  }
  const mint = {
    contract: issued.address,
    method: "mint",
    args: [address(alice.publicKey()), amount(500n)],
  };
  const beforeWrong = await control.capture();
  await assertRejects(() => signed(mint, alice));
  assertEquals(await control.capture(), beforeWrong);
  await issuedClient.mint({
    to: alice.publicKey(),
    amount: 500n,
    config: config(context),
  });
  const moved = await issuedClient.transfer({
    from: alice.publicKey(),
    to: bob.publicKey(),
    amount: 123n,
    config: { ...config(context), signers: [issuer, alice] },
  });
  const classicClient = new StellarAsset({ asset: issuedAsset, networkConfig });
  const actual = {
    symbol: await issuedClient.symbol(),
    decimals: await issuedClient.decimals(),
    alice: await issuedClient.balance({ id: alice.publicKey() }),
    bob: await issuedClient.balance({ id: bob.publicKey() }),
    classicAlice: await classicClient.balance({ id: alice.publicKey() }),
    classicBob: await classicClient.balance({ id: bob.publicKey() }),
  };
  assertEquals(actual, {
    symbol: "USD",
    decimals: 7,
    alice: 377n,
    bob: 123n,
    classicAlice: 377n,
    classicBob: 123n,
  });
  const beforeDeployment = await control.capture();
  const deployEnvelope = new TransactionBuilder(
    await nativeClient.contract.rpc.getAccount(issuer.publicKey()),
    { fee: "100", networkPassphrase: networkConfig.networkPassphrase },
  ).addOperation(
    Operation.createStellarAssetContract({
      asset: new Asset("NEW", issuer.publicKey()),
    }),
  ).setTimeout(0).build();
  const deploymentSimulation = await nativeClient.contract.rpc
    .simulateTransaction(deployEnvelope);
  assert(Api.isSimulationSuccess(deploymentSimulation));
  assertEquals(await control.capture(), beforeDeployment);
  const signedDeployment = assembleTransaction(
    deployEnvelope,
    deploymentSimulation,
  ).build();
  issuer.signTransaction(signedDeployment);
  const { response: deploymentResult } = await sendTransaction({
    transaction: signedDeployment,
    rpc: nativeClient.contract.rpc,
    options: { waitIntervalInMs: 100, timeoutInSeconds: 10 },
  });
  assertEquals(deploymentResult.status, "SUCCESS");
  const deployedClient = new StellarAssetContract({
    asset: new Asset("NEW", issuer.publicKey()),
    networkConfig,
  });
  assertEquals(await deployedClient.admin(), issuer.publicKey());
  context.check("issued-metadata-transfer", actual, {
    symbol: "USD",
    decimals: 7,
    alice: 377n,
    bob: 123n,
    classicAlice: 377n,
    classicBob: 123n,
  });
  context.run.raw.signedDeployment = jsonValue({
    status: deploymentResult.status,
    feeCharged: deploymentResult.resultXdr.feeCharged,
  });
  context.check("authorization", {
    rejectedWrongIssuer: true,
    sourceBalance: await issuedClient.balance({ id: alice.publicKey() }),
    recipientBalance: await issuedClient.balance({ id: bob.publicKey() }),
  }, {
    rejectedWrongIssuer: true,
    sourceBalance: 377n,
    recipientBalance: 123n,
  });
  const nativeEvents = (await nativeClient.contract.rpc.getEvents({
    startLedger: transferred.ledger,
    filters: [{ type: "contract", contractIds: [native.address] }],
  })).events.map((event) => Event.fromEventResponse(event));
  const nativeTransfer = nativeEvents.map((event) =>
    SEP41Events.TransferEvent.tryFromEvent(event)
  ).find((event) => event !== undefined);
  assert(nativeTransfer);
  const issuedEvents = (await issuedClient.contract.rpc.getEvents({
    startLedger: moved.ledger,
    filters: [{ type: "contract", contractIds: [issued.address] }],
  })).events.map((event) => Event.fromEventResponse(event));
  const issuedEvent = issuedEvents.map((event) =>
    SEP41Events.TransferEvent.tryFromEvent(event)
  ).find((event) => event !== undefined);
  assert(issuedEvent);
  context.check("classic-state-events", {
    nativeAmount: nativeTransfer.amount,
    nativeSender: nativeTransfer.from,
    nativeRecipient: nativeTransfer.to,
    issuedAmount: issuedEvent.amount,
    balancesAgree: actual.alice === actual.classicAlice &&
      actual.bob === actual.classicBob,
  }, {
    nativeAmount: 123n,
    nativeSender: alice.publicKey(),
    nativeRecipient: bob.publicKey(),
    issuedAmount: 123n,
    balancesAgree: true,
  });
  context.run.raw.routes = jsonValue({
    native: "ordinary signed RPC with independent fee payer",
    issued:
      "ordinary signed RPC trust/mint/transfer with independent fee payer",
    issuedAmount: issuedEvent.amount,
  });
}
