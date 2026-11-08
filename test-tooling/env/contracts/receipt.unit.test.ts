import {
  assertEquals,
  assertInstanceOf,
  assertStrictEquals,
  assertThrows,
} from "@std/assert";
import { Address, SorobanDataBuilder, StrKey, xdr } from "stellar-sdk";
import { recordColibriTests } from "colibri-internal/tests/recorder/suite.ts";
import * as ERROR from "@/env/error.ts";
import type { Packet } from "@/env/engine/packet.ts";
import { decodeReceipt } from "@/env/contracts/receipt.ts";

const { describe, it } = recordColibriTests(import.meta.url);
function packet(): Packet {
  return {
    meta: {
      success: true,
      sequence: 100,
      value: 0,
      auth: [],
      events: [],
      diagnostics: [],
      instructions: 12,
      memory: 24,
      effects: [],
      rentFee: "0",
      configurationFingerprint: "ab".repeat(32),
      settlement: { kind: "none" },
    },
    blobs: [xdr.ScVal.scvU32(7).toXDR()],
  };
}

describe("Env successful receipt ABI validation", () => {
  it("retains exact raw and adjusted simulation quotes and rejects a malformed optional quote", () => {
    const input = packet();
    input.meta.quote = {
      basis: "pinned-simulation",
      minimumResourceFee: "17",
      rawMinimumResourceFee: "12",
      adjustments: [{ kind: "restore-disk-read-entry-fee", amount: "5" }],
    };
    assertEquals(decodeReceipt(input).quote, {
      basis: "pinned-simulation",
      minimumResourceFee: 17n,
      rawMinimumResourceFee: 12n,
      adjustments: [{ kind: "restore-disk-read-entry-fee", amount: 5n }],
    });
    input.meta.quote = null;
    assertThrows(() => decodeReceipt(input), ERROR.BridgeFailure);
  });

  it("decodes exact return values and represents actual void results with present XDR", () => {
    const input = packet();
    const result = decodeReceipt(input);
    assertEquals(result.value, 7);
    assertEquals(result.valueXdr.type, "scvU32");
    assertEquals(result.auth, []);
    assertEquals(result.events, []);
    assertEquals(result.diagnostics, []);
    assertEquals(result.instructions, 12);
    assertEquals(result.memory, 24);
    assertEquals(result.resourceFee, undefined);
    assertEquals(result.transactionData, undefined);
    assertEquals(result.effects, []);
    assertEquals(result.rentFee, 0n);
    assertEquals(result.configurationFingerprint, "ab".repeat(32));
    assertEquals(result.settlement, { kind: "none" });
    assertStrictEquals(result.packet, input);
    input.blobs[0] = xdr.ScVal.scvVoid().toXDR();
    const voidResult = decodeReceipt(input);
    assertEquals(voidResult.value, null);
    assertEquals(voidResult.valueXdr.type, "scvVoid");
  });

  it("decodes authorization, contract/diagnostic events and exact simulation transaction data", () => {
    const input = packet();
    const invocation = new xdr.SorobanAuthorizedInvocation({
      function: xdr.SorobanAuthorizedFunction
        .sorobanAuthorizedFunctionTypeContractFn(
          new xdr.InvokeContractArgs({
            contractAddress: Address.fromString(
              StrKey.encodeContract(new Uint8Array(32)),
            ).toScAddress(),
            functionName: "put",
            args: [xdr.ScVal.scvU32(7)],
          }),
        ),
      subInvocations: [],
    });
    const auth = new xdr.SorobanAuthorizationEntry({
      credentials: xdr.SorobanCredentials.sorobanCredentialsSourceAccount(),
      rootInvocation: invocation,
    });
    const event = new xdr.ContractEvent({
      ext: xdr.ExtensionPoint.v0(),
      contractId: null,
      type: xdr.ContractEventType.contract,
      body: xdr.ContractEventBody.v0(
        new xdr.ContractEventV0({
          topics: [xdr.ScVal.scvSymbol("put")],
          data: xdr.ScVal.scvU32(7),
        }),
      ),
    });
    const diagnostic = new xdr.DiagnosticEvent({
      event,
      inSuccessfulContractCall: true,
    });
    const transaction = new SorobanDataBuilder().setResources(12, 24, 48)
      .setResourceFee(9007199254740993n).build();
    input.meta.auth = [input.blobs.push(auth.toXDR()) - 1];
    input.meta.events = [input.blobs.push(event.toXDR()) - 1];
    input.meta.diagnostics = [input.blobs.push(diagnostic.toXDR()) - 1];
    input.meta.transactionData = input.blobs.push(transaction.toXDR()) - 1;
    input.meta.resourceFee = "9007199254740993";
    const result = decodeReceipt(input);
    assertEquals(result.auth[0].toXDR(), auth.toXDR());
    assertEquals(result.events[0].toXDR(), event.toXDR());
    assertEquals(result.diagnostics[0].toXDR(), diagnostic.toXDR());
    assertEquals(result.transactionData?.toXDR(), transaction.toXDR());
    assertEquals(result.resourceFee, 9007199254740993n);
  });

  it("rejects missing success/value/auth/events/diagnostics instead of inventing empty results", () => {
    for (const key of ["success", "value", "auth", "events", "diagnostics"]) {
      const input = packet();
      delete input.meta[key];
      assertThrows(() => decodeReceipt(input), ERROR.BridgeFailure);
    }
    for (const success of [false, 1, "true", null]) {
      const input = packet();
      input.meta.success = success;
      assertThrows(() => decodeReceipt(input), ERROR.BridgeFailure);
    }
  });

  it("requires direct effects, exact rent, configuration identity and an explicit payerless settlement", () => {
    for (
      const key of [
        "effects",
        "rentFee",
        "configurationFingerprint",
        "settlement",
      ]
    ) {
      const input = packet();
      delete input.meta[key];
      assertThrows(
        () => decodeReceipt(input),
        ERROR.BridgeFailure,
        undefined,
        `Missing ${key}`,
      );
    }
    for (const settlement of [null, [], {}, { kind: "charged" }, { kind: 0 }]) {
      const input = packet();
      input.meta.settlement = settlement;
      assertThrows(() => decodeReceipt(input), ERROR.BridgeFailure);
    }
    const input = packet();
    input.meta.rentFee = "9007199254740993";
    assertEquals(decodeReceipt(input).rentFee, 9007199254740993n);
  });

  it("requires safe in-range binary indexes for return values and each XDR collection", () => {
    for (
      const value of [
        undefined,
        null,
        -1,
        0.5,
        "0",
        true,
        Number.MAX_SAFE_INTEGER + 1,
        1,
      ]
    ) {
      const input = packet();
      input.meta.value = value;
      assertThrows(() => decodeReceipt(input), ERROR.BridgeFailure);
    }
    for (const name of ["auth", "events", "diagnostics"]) {
      for (const value of [null, {}, 0, [1]]) {
        const input = packet();
        input.meta[name] = value;
        assertThrows(() => decodeReceipt(input), ERROR.BridgeFailure);
      }
    }
    const transaction = packet();
    transaction.meta.transactionData = 1;
    assertThrows(() => decodeReceipt(transaction), ERROR.BridgeFailure);
  });

  it("validates nonnegative safe resource metrics and exact signed-64-bit fee strings", () => {
    for (const key of ["instructions", "memory"] as const) {
      for (
        const value of [
          undefined,
          null,
          -1,
          0.5,
          "1",
          NaN,
          Infinity,
          Number.MAX_SAFE_INTEGER + 1,
        ]
      ) {
        const input = packet();
        input.meta[key] = value;
        assertThrows(() => decodeReceipt(input), ERROR.BridgeFailure);
      }
      const input = packet();
      input.meta[key] = Number.MAX_SAFE_INTEGER;
      assertEquals(decodeReceipt(input)[key], Number.MAX_SAFE_INTEGER);
    }
    for (const value of [null, "0", "9223372036854775807"]) {
      const input = packet();
      input.meta.resourceFee = value;
      assertEquals(
        decodeReceipt(input).resourceFee,
        value === null ? undefined : BigInt(value),
      );
    }
    for (
      const value of [
        1,
        1n,
        "",
        "-1",
        "01",
        "1.5",
        "9223372036854775808",
        "184467440737095516150",
      ]
    ) {
      const input = packet();
      input.meta.resourceFee = value;
      assertThrows(() => decodeReceipt(input), ERROR.BridgeFailure);
    }
  });

  it("requires a uint32 ledger sequence before a receipt can enter retained history", () => {
    for (const sequence of [undefined, null, "100", -1, 0.5, 4294967296]) {
      const input = packet();
      input.meta.sequence = sequence;
      assertThrows(() => decodeReceipt(input), ERROR.BridgeFailure);
    }
    for (const sequence of [0, 4294967295]) {
      const input = packet();
      input.meta.sequence = sequence;
      assertEquals(decodeReceipt(input).packet.meta.sequence, sequence);
    }
  });

  it("wraps malformed XDR with its original diagnostic cause", () => {
    const input = packet();
    input.blobs[0] = new Uint8Array([255]);
    const failure = assertThrows(
      () => decodeReceipt(input),
      ERROR.BridgeFailure,
    );
    assertInstanceOf(failure.cause, Error);
  });
});
