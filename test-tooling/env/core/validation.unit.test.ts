import {
  assertEquals,
  assertInstanceOf,
  assertNotStrictEquals,
  assertStringIncludes,
  assertThrows,
} from "@std/assert";
import { recordColibriTests } from "colibri-internal/tests/recorder/suite.ts";
import {
  Account,
  Keypair,
  Networks,
  Operation,
  TransactionBuilder,
  xdr,
} from "stellar-sdk";
import * as ERROR from "@/env/core/error.ts";
import { assertSettled } from "@/env/core/state.ts";
import type {
  CoreCheckpoint,
  CoreExecutableManifest,
  CoreUpgrade,
} from "@/env/core/types.ts";
import {
  canonical,
  digest,
  isolatedNetwork,
  timestamp,
  uint32,
  validateCheckpoint,
  validateManifest,
  validateUpgrade,
} from "@/env/core/validation.ts";
const { describe, it } = recordColibriTests(import.meta.url);

const manifest: CoreExecutableManifest = {
  schema: 1,
  version: "v29.0.0",
  sha256: "a".repeat(64),
  platform: "darwin",
  architecture: "arm64",
  protocols: [28, 29],
  provenance: {
    repository: "https://github.com/stellar/stellar-core",
    revision: "v29.0.0",
    qualification: "test data, not an executable qualification",
  },
};
const body = {
  schema: "colibri.core.replay/1" as const,
  manifest,
  networkPassphrase: "isolated-test",
  initialProtocol: 28,
  firstCloseTime: "1700000000",
  transcript: [],
  ledgerHash: "b".repeat(64),
};
function signed(value: unknown): unknown {
  return { ...(value as object), checksum: digest(canonical(value)) };
}

describe("Core identity and replay validation", () => {
  it("retains rejected raw operation XDR without treating SDK interpretation as protocol validity", () => {
    const key = Keypair.fromRawEd25519Seed(new Uint8Array(32).fill(82));
    const parameters = xdr.LiquidityPoolParameters.liquidityPoolConstantProduct(
      new xdr.LiquidityPoolConstantProductParameters({
        assetA: xdr.Asset.assetTypeNative(),
        assetB: xdr.Asset.assetTypeNative(),
        fee: 31,
      }),
    );
    const envelope = xdr.TransactionEnvelope.envelopeTypeTx(
      new xdr.TransactionV1Envelope({
        tx: new xdr.Transaction({
          sourceAccount: xdr.MuxedAccount.keyTypeEd25519(key.rawPublicKey()),
          fee: 100,
          seqNum: 1n,
          cond: xdr.Preconditions.precondNone(),
          memo: xdr.Memo.memoNone(),
          operations: [
            new xdr.Operation({
              sourceAccount: null,
              body: xdr.OperationBody.changeTrust(
                new xdr.ChangeTrustOp({
                  line: xdr.ChangeTrustAsset.assetTypePoolShare(parameters),
                  limit: 1n,
                }),
              ),
            }),
          ],
          ext: xdr.TransactionExt.v0(),
        }),
        signatures: [],
      }),
    );
    const envelopeXdr = envelope.toXDR("base64");
    assertThrows(() =>
      TransactionBuilder.fromXDR(envelopeXdr, body.networkPassphrase)
    );
    const checkpoint = validateCheckpoint(
      signed({
        ...body,
        transcript: [{ kind: "submit", envelopeXdr, status: "ERROR" }],
      }),
    );
    assertEquals(checkpoint.transcript, [{
      kind: "submit",
      envelopeXdr,
      status: "ERROR",
    }]);
    assertSettled(checkpoint, []);
    const pending = validateCheckpoint(
      signed({
        ...body,
        transcript: [{ kind: "submit", envelopeXdr, status: "PENDING" }],
      }),
    );
    assertThrows(() => assertSettled(pending, []), ERROR.INVALID_CHECKPOINT);
  });
  it("pins the standalone extension and rejects unsupported runtime declarations", () => {
    const declared = {
      ...manifest,
      testRuntime: "colibri-standalone-v1" as const,
    };
    const copy = validateManifest(declared);
    assertEquals(copy.testRuntime, "colibri-standalone-v1");
    assertNotStrictEquals(copy, declared);
    for (const testRuntime of [null, false, "", "other", 1]) {
      assertThrows(
        () =>
          validateManifest(
            { ...manifest, testRuntime } as unknown as CoreExecutableManifest,
          ),
        ERROR.INVALID_CONFIGURATION,
        "Unknown Core test runtime",
      );
    }
  });

  it("canonicalizes object keys, preserves arrays and checks exact integers", () => {
    assertEquals(
      canonical({ z: 1, a: [false, null, "x"] }),
      '{"a":[false,null,"x"],"z":1}',
    );
    assertEquals(
      digest("abc"),
      "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
    );
    assertEquals(digest(new TextEncoder().encode("abc")), digest("abc"));
    assertThrows(() => canonical(undefined), ERROR.INVALID_CONFIGURATION);
    for (const value of [-1, 0, 0.1, 2 ** 32, NaN, Infinity, "1", null]) {
      assertThrows(() => uint32(value, "test"), ERROR.INVALID_CONFIGURATION);
    }
    assertEquals(uint32(0, "test", 0), 0);
    assertEquals(uint32(0xffffffff, "test"), 0xffffffff);
    for (
      const value of [
        1,
        -1n,
        "00",
        "01",
        "-1",
        "1e3",
        "9223372036854775808",
        "1.5",
      ]
    ) assertThrows(() => timestamp(value), ERROR.INVALID_CONFIGURATION);
    assertEquals(timestamp(9007199254740993n), "9007199254740993");
    assertEquals(timestamp("9223372036854775807"), "9223372036854775807");
    assertEquals(timestamp(0n), "0");
  });

  it("rejects public networks, controls and malformed manifests before execution", () => {
    for (
      const network of [
        ...Object.values(Networks),
        "",
        "abc\n",
        "x".repeat(1025),
        null,
      ]
    ) assertThrows(() => isolatedNetwork(network), ERROR.INVALID_CONFIGURATION);
    assertEquals(
      isolatedNetwork("local private network"),
      "local private network",
    );
    const copied = validateManifest(manifest);
    assertEquals(copied, manifest);
    assertNotStrictEquals(copied, manifest);
    assertNotStrictEquals(copied.protocols, manifest.protocols);
    for (
      const patch of [
        { schema: 2 },
        { version: "latest" },
        { sha256: "A".repeat(64) },
        { platform: "win32" },
        { architecture: "ia32" },
        { protocols: [] },
        { protocols: [29, 29] },
        { protocols: [29.5] },
        { provenance: {} },
        {
          provenance: {
            ...manifest.provenance,
            repository: "https://attacker.invalid",
          },
        },
        { provenance: { ...manifest.provenance, revision: "" } },
        { provenance: { ...manifest.provenance, qualification: "" } },
      ]
    ) {
      assertThrows(
        () =>
          validateManifest({ ...manifest, ...patch } as CoreExecutableManifest),
        ERROR.INVALID_CONFIGURATION,
      );
    }
    assertThrows(
      () => validateManifest(null as unknown as CoreExecutableManifest),
      ERROR.INVALID_CONFIGURATION,
    );
  });

  it("only permits explicit exact stock upgrade fields", () => {
    const patch = {
      protocolVersion: 29,
      baseFee: 100,
      baseReserve: 5000000,
      maxTxSetSize: 0,
      maxSorobanTxSetSize: 1,
    };
    assertEquals(validateUpgrade(patch), patch);
    assertNotStrictEquals(validateUpgrade(patch), patch);
    for (
      const value of [null, [], {}, { baseFee: 0 }, { arbitrary: "command" }]
    ) {
      assertThrows(
        () => validateUpgrade(value as CoreUpgrade),
        ERROR.INVALID_CONFIGURATION,
      );
    }
  });

  it("preserves canonical stored configuration keys and rejects ambiguous encodings", () => {
    const key = new xdr.ConfigUpgradeSetKey({
      contractId: new xdr.ContractId(new Uint8Array(32).fill(17)),
      contentHash: new Uint8Array(32).fill(19),
    }).toXdr("base64");
    const patch = { configUpgradeSetKey: key, baseFee: 200 };
    assertEquals(validateUpgrade(patch), patch);
    assertNotStrictEquals(validateUpgrade(patch), patch);
    for (
      const bad of [
        null,
        1,
        "",
        key + "\n",
        "?".repeat(88),
        "A".repeat(88),
        key.slice(0, -3) + "x==",
      ]
    ) {
      assertThrows(
        () => validateUpgrade({ configUpgradeSetKey: bad } as CoreUpgrade),
        ERROR.INVALID_CONFIGURATION,
        "configuration upgrade key",
      );
    }
  });

  it("checks checksum, schema, exact time, profile and transcript shape", () => {
    const snapshot = signed(body);
    const verified = validateCheckpoint(snapshot);
    assertEquals(verified, snapshot);
    assertNotStrictEquals(verified, snapshot);
    for (
      const value of [
        null,
        1,
        { ...snapshot as object, checksum: "0".repeat(64) },
        signed({ ...body, schema: "future" }),
        signed({ ...body, extra: true }),
        signed({ ...body, initialProtocol: 27 }),
        signed({ ...body, ledgerHash: "x" }),
        signed({ ...body, transcript: {} }),
        signed({ ...body, transcript: Array(100001).fill(null) }),
        signed({ ...body, transcript: [null] }),
        signed({ ...body, transcript: [{ kind: "exec" }] }),
        signed({
          ...body,
          transcript: [{ kind: "close", closeTime: "1700000000" }],
        }),
        signed({
          ...body,
          transcript: [{ kind: "close", closeTime: "1700000001", extra: 1 }],
        }),
        signed({
          ...body,
          transcript: [{ kind: "upgrade", patch: { protocolVersion: 27 } }],
        }),
        signed({
          ...body,
          transcript: [{ kind: "upgrade", patch: { baseFee: 100 }, extra: 1 }],
        }),
        signed({
          ...body,
          transcript: [{ kind: "submit", envelopeXdr: "x", status: "PENDING" }],
        }),
        signed({
          ...body,
          transcript: [{
            kind: "submit",
            envelopeXdr: "x",
            status: "INVENTED",
          }],
        }),
      ]
    ) assertThrows(() => validateCheckpoint(value), ERROR.INVALID_CHECKPOINT);
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    assertThrows(() => validateCheckpoint(cyclic), ERROR.INVALID_CHECKPOINT);
  });

  it("binds replay limits and RPC to the exact qualified initial protocol", () => {
    for (const emitClassicEvents of [false, true]) {
      const valid = signed({ ...body, emitClassicEvents });
      assertEquals(validateCheckpoint(valid), valid);
    }
    for (const emitClassicEvents of [null, 0, "true", {}]) {
      const error = assertThrows(
        () => validateCheckpoint(signed({ ...body, emitClassicEvents })),
        ERROR.INVALID_CHECKPOINT,
      );
      assertInstanceOf(error.cause, ERROR.INVALID_CONFIGURATION);
      assertStringIncludes(error.cause.message, "Classic-event policy");
    }
    for (const testingHighLimits of [false, null, 1, "true"]) {
      const error = assertThrows(
        () => validateCheckpoint(signed({ ...body, testingHighLimits })),
        ERROR.INVALID_CHECKPOINT,
      );
      assertInstanceOf(error.cause, ERROR.INVALID_CONFIGURATION);
      assertStringIncludes(error.cause.message, "test-limit policy");
    }
    const rpcManifest = {
      schema: 1,
      version: "stellar-rpc 29.0.1",
      sha256: "c".repeat(64),
      platform: "darwin",
      architecture: "arm64",
      protocols: [28, 29],
      provenance: {
        repository: "https://github.com/stellar/stellar-rpc",
        revision: "validation-fixture",
        qualification: "Validation only; no upstream RPC execution",
      },
    };
    const overlay = { ...manifest, testRuntime: "colibri-overlay-v1" };
    const valid = signed({
      ...body,
      manifest: overlay,
      rpcManifest,
      testingHighLimits: true,
    });
    assertEquals(validateCheckpoint(valid), valid);
    for (
      const patch of [
        { manifest, rpcManifest },
        { manifest: overlay, rpcManifest: { ...rpcManifest, protocols: [29] } },
      ]
    ) {
      const error = assertThrows(
        () => validateCheckpoint(signed({ ...body, ...patch })),
        ERROR.INVALID_CHECKPOINT,
      );
      assertInstanceOf(error.cause, ERROR.INVALID_CONFIGURATION);
      assertStringIncludes(error.cause.message, "qualified overlay protocol");
    }
  });

  it("preserves valid signed-envelope, close and upgrade replay commands exactly", () => {
    const signer = Keypair.fromRawEd25519Seed(new Uint8Array(32).fill(91));
    const transaction = new TransactionBuilder(
      new Account(signer.publicKey(), "0"),
      { networkPassphrase: body.networkPassphrase, fee: "100" },
    ).setTimeout(0).addOperation(Operation.bumpSequence({ bumpTo: "2" }))
      .build();
    transaction.sign(signer);
    const snapshot = signed({
      ...body,
      transcript: [
        { kind: "submit", envelopeXdr: transaction.toXDR(), status: "PENDING" },
        { kind: "close", closeTime: "1700001000" },
        { kind: "upgrade", patch: { protocolVersion: 29 } },
        { kind: "upgrade", patch: { baseFee: 200 } },
      ],
    }) as CoreCheckpoint;
    assertEquals(validateCheckpoint(snapshot), snapshot);
  });

  it("preflights replay upgrades against both Core and RPC protocol manifests", () => {
    const snapshot = {
      ...body,
      manifest: { ...manifest, testRuntime: "colibri-overlay-v1" },
      rpcManifest: {
        ...manifest,
        version: "stellar-rpc 28.0.1 fixture",
        protocols: [28],
        provenance: {
          ...manifest.provenance,
          repository: "https://github.com/stellar/stellar-rpc",
        },
      },
      transcript: [{ kind: "upgrade", patch: { protocolVersion: 29 } }],
    };
    assertThrows(
      () => validateCheckpoint(signed(snapshot)),
      ERROR.INVALID_CHECKPOINT,
    );
    snapshot.rpcManifest.protocols.push(29);
    assertEquals(validateCheckpoint(signed(snapshot)), signed(snapshot));
  });

  it("exposes concrete stable errors with causes and diagnostics", () => {
    const cause = new Error("underlying");
    const errors = [
      new ERROR.INVALID_CONFIGURATION("invalid", cause),
      new ERROR.EXECUTABLE_MISMATCH("hash", cause),
      new ERROR.PROCESS_FAILURE("process", cause),
      new ERROR.DISPOSED(),
      new ERROR.UNSUPPORTED_CAPABILITY("capability"),
      new ERROR.INVALID_CHECKPOINT("snapshot", cause),
      new ERROR.INVALID_METADATA("xdr", cause),
      new ERROR.ADMIN_FAILURE("admin", cause),
      new ERROR.RPC_FAILURE({
        code: -32601,
        message: "upstream",
        data: { parameter: 1 },
      }),
    ];
    assertEquals(errors.map((error) => error.code), Object.values(ERROR.Code));
    for (const error of errors) {
      assertInstanceOf(error, ERROR.CoreProviderError);
      assertEquals(error.domain, "tools");
      assertEquals(error.source, "@colibri/test-tooling/env/core");
      assertEquals(
        ERROR.ERROR_TTO_COR[error.code].name,
        error.constructor.name,
      );
    }
    class LocalError extends ERROR.CoreProviderError {
      constructor() {
        super({
          code: ERROR.Code.ADMIN_FAILURE,
          details: "local",
          data: { operation: 1 },
        });
      }
    }
    assertEquals(new LocalError().meta.data, { operation: 1 });
  });
});
