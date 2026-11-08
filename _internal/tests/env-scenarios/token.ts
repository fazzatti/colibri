import { assert, assertEquals } from "@std/assert";
import {
  Contract,
  Event,
  type MuxedAddress,
  SEP41Events,
  SEP41TokenContract,
} from "@colibri/core";
import {
  encodeMuxedAccount,
  encodeMuxedAccountToAddress,
  hash,
} from "stellar-sdk";
import { SEP41_TOKEN_SPEC } from "colibri-internal/tests/specs/sep41-token.ts";
import { jsonValue } from "colibri-internal/tests/env-scenarios/harness.ts";
import {
  config,
  hex,
  nativeXdr,
  rejected,
} from "colibri-internal/tests/env-scenarios/shared.ts";
import type { ScenarioContext } from "colibri-internal/tests/env-scenarios/types.ts";

/** Same signed SEP-41 workflow for any provider; no private clock or mocked auth. */
export async function standardizedToken(context: ScenarioContext) {
  const { ApproveEvent, BurnEvent, TransferEvent } = SEP41Events;
  const wasm = await Deno.readFile(
    new URL(import.meta.resolve(
      "colibri-internal/tests/compiled-contracts/sep41_token_contract.wasm",
    )),
  );
  const deployment = new Contract({
    networkConfig: context.provider.networkConfig,
    contractConfig: { wasm, spec: SEP41_TOKEN_SPEC },
  });
  const upload = await deployment.uploadWasm(config(context));
  const deployed = await deployment.deploy({
    config: config(context),
    constructorArgs: { recipient: context.source.publicKey() },
    salt: new Uint8Array(32).fill(16),
  });
  context.run.raw.deployment = jsonValue({
    guestSha256: hex(hash(wasm)),
    uploadResult: nativeXdr(upload.response.resultXdr),
    deployResult: nativeXdr(deployed.response.resultXdr),
    contractId: deployment.getContractId(),
  });
  const token = new SEP41TokenContract({
    networkConfig: context.provider.networkConfig,
    contractId: deployment.getContractId(),
  });
  const from = context.source.publicKey();
  const spender = context.admin.publicKey();
  const to = context.stranger.publicKey();
  const authorized = {
    ...config(context),
    signers: [context.source, context.admin],
  };
  context.check("metadata", {
    decimals: await token.decimals(),
    name: await token.name(),
    symbol: await token.symbol(),
    initialBalance: await token.balance({ id: from }),
  }, {
    decimals: 7,
    name: "Colibri SEP-41 Test Token",
    symbol: "CLB41",
    initialBalance: 1_000_000_000n,
  });
  const muxed = encodeMuxedAccountToAddress(
    encodeMuxedAccount(to, "42"),
  ) as MuxedAddress;
  const transfer = await token.transfer({
    from,
    to: muxed,
    amount: 100n,
    config: config(context),
  });
  const liveUntilLedger =
    (await token.contract.rpc.getLatestLedger()).sequence + 100;
  await token.approve({
    from,
    spender,
    amount: 50n,
    liveUntilLedger,
    config: config(context),
  });
  assertEquals(await token.allowance({ from, spender }), 50n);
  await token.transferFrom({
    spender,
    from,
    to,
    amount: 20n,
    config: authorized,
  });
  assertEquals(await token.allowance({ from, spender }), 30n);
  await token.burn({ from, amount: 10n, config: config(context) });
  await token.burnFrom({ spender, from, amount: 5n, config: authorized });
  context.check("approve-transfer-burn", {
    sourceBalance: await token.balance({ id: from }),
    recipientBalance: await token.balance({ id: to }),
    allowance: await token.allowance({ from, spender }),
  }, { sourceBalance: 999_999_865n, recipientBalance: 120n, allowance: 25n });
  const rawEvents = await token.contract.rpc.getEvents({
    startLedger: transfer.ledger,
    filters: [{
      type: "contract",
      contractIds: [token.contract.getContractId()],
    }],
  });
  const decoded = rawEvents.events.map((event) =>
    Event.fromEventResponse(event)
  );
  const transfers = decoded.map((event) => TransferEvent.tryFromEvent(event))
    .filter((event) => event !== undefined);
  const approvals = decoded.map((event) => ApproveEvent.tryFromEvent(event))
    .filter((event) => event !== undefined);
  const burns = decoded.map((event) => BurnEvent.tryFromEvent(event)).filter((
    event,
  ) => event !== undefined);
  context.check("events", {
    topics: decoded.map((event) => event.topics[0]),
    transfers: transfers.map((event) => ({
      from: event.from,
      to: event.to,
      amount: event.amount,
    })),
    muxedId: transfers[0]?.toMuxedId,
    approvals: approvals.map((event) => ({
      from: event.from,
      spender: event.spender,
      amount: event.amount,
      exactExpiry: event.liveUntilLedger === liveUntilLedger,
    })),
    burns: burns.map((event) => ({ from: event.from, amount: event.amount })),
    successful: decoded.every((event) =>
      event.inSuccessfulContractCall &&
      event.contractId === token.contract.getContractId()
    ),
  }, {
    topics: ["transfer", "approve", "transfer", "burn", "burn"],
    transfers: [100n, 20n].map((amount) => ({ from, to, amount })),
    muxedId: 42n,
    approvals: [{ from, spender, amount: 50n, exactExpiry: true }],
    burns: [10n, 5n].map((amount) => ({ from, amount })),
    successful: true,
  });
  const expiry = (await token.contract.rpc.getLatestLedger()).sequence + 2;
  const expiring = await token.approve({
    from,
    spender,
    amount: 9n,
    liveUntilLedger: expiry,
    config: config(context),
  });
  const advances: number[] = [];
  let latest = await token.contract.rpc.getLatestLedger();
  for (let i = 0; latest.sequence <= expiry && i < 4; i++) {
    const receipt = await token.transfer({
      from,
      to: from,
      amount: 0n,
      config: config(context),
    });
    advances.push(receipt.ledger);
    latest = await token.contract.rpc.getLatestLedger();
  }
  assert(
    latest.sequence > expiry,
    "Signed advancement did not cross the allowance expiry within four transactions",
  );
  const allowance = await token.allowance({ from, spender });
  await rejected(
    context,
    "expiredAllowance",
    () =>
      token.transferFrom({ spender, from, to, amount: 1n, config: authorized }),
  );
  context.run.raw.allowanceExpiry = jsonValue({
    expiry,
    approvalLedger: expiring.ledger,
    observedLedger: latest.sequence,
    signedAdvanceLedgers: advances,
  });
  context.check("allowance-expiry", {
    allowance,
    sourceBalance: await token.balance({ id: from }),
    recipientBalance: await token.balance({ id: to }),
  }, { allowance: 0n, sourceBalance: 999_999_865n, recipientBalance: 120n });
}
