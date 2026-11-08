import { assertEquals, assertRejects, assertStrictEquals } from "@std/assert";
import {
  Account,
  Asset,
  Keypair,
  Operation,
  TransactionBuilder,
} from "stellar-sdk";
import { recordColibriTests } from "colibri-internal/tests/recorder/suite.ts";
import * as ERROR from "@/env/core/error.ts";
import { hex } from "@/env/core/metadata.ts";
import { validateRpcManifest } from "@/env/core/validation.ts";
import type { CoreRpcManifest } from "@/env/core/types.ts";
import { assertThrows } from "@std/assert";
import { submitViaRpc } from "@/env/core/rpc-submission.ts";

const { describe, it } = recordColibriTests(import.meta.url);
const network = "Controlled RPC admission fixture";
const signer = Keypair.fromRawEd25519Seed(new Uint8Array(32).fill(196));
const transaction = new TransactionBuilder(
  new Account(signer.publicKey(), "1"),
  {
    networkPassphrase: network,
    fee: "100",
  },
).addOperation(Operation.payment({
  destination: signer.publicKey(),
  asset: Asset.native(),
  amount: "1",
})).setTimeout(0).build();
transaction.sign(signer);
const params = { transaction: transaction.toXDR() };
const hash = hex(transaction.hash());

describe("Owned RPC identity and submission acknowledgement", () => {
  it("rejects incomplete or foreign RPC provenance before trusting its identity", () => {
    const manifest: CoreRpcManifest = {
      schema: 1,
      version: "stellar-rpc 29.0.1 fixture",
      sha256: "a".repeat(64),
      platform: "darwin",
      architecture: "arm64",
      protocols: [29],
      provenance: {
        repository: "https://github.com/stellar/stellar-rpc",
        revision: "fixture",
        qualification: "Controlled unit identity",
      },
    };
    for (
      const provenance of [
        undefined,
        null,
        {},
        { ...manifest.provenance, repository: "https://example.invalid/rpc" },
        { ...manifest.provenance, revision: 1 },
        { ...manifest.provenance, revision: "" },
        { ...manifest.provenance, qualification: 1 },
        { ...manifest.provenance, qualification: "" },
      ]
    ) {
      assertThrows(
        () =>
          validateRpcManifest({ ...manifest, provenance } as CoreRpcManifest),
        ERROR.INVALID_CONFIGURATION,
      );
    }
    assertEquals(validateRpcManifest(manifest), manifest);
  });
  it("retains each upstream admission status and data without claiming inclusion", async () => {
    for (const status of ["PENDING", "DUPLICATE", "ERROR", "TRY_AGAIN_LATER"]) {
      const response = {
        hash,
        status,
        errorResultXdr: "upstream fixture bytes",
      };
      let calls = 0;
      let uncertain = 0;
      const received = await submitViaRpc(
        {
          request(method, input) {
            calls++;
            assertEquals(method, "sendTransaction");
            assertStrictEquals(input, params);
            return Promise.resolve(response);
          },
        },
        params,
        network,
        () => uncertain++,
      );
      assertEquals(calls, 1);
      assertEquals(uncertain, 0);
      assertEquals(received.envelopeXdr, params.transaction);
      assertStrictEquals(received.response, response);
    }
  });

  it("rejects missing or malformed envelopes before any dispatch or uncertainty", async () => {
    let calls = 0;
    let uncertain = 0;
    for (const transaction of [undefined, null, 123, "", "bad-xdr", "AAAA"]) {
      await assertRejects(() =>
        submitViaRpc(
          {
            request() {
              calls++;
              return Promise.resolve({});
            },
          },
          { transaction },
          network,
          () => uncertain++,
        ), ERROR.INVALID_CONFIGURATION);
    }
    assertEquals(calls, 0);
    assertEquals(uncertain, 0);
  });

  it("marks malformed acknowledgements uncertain without recording accepted state", async () => {
    for (
      const response of [null, 0, [], {}, { hash }, { hash, status: null }, {
        hash,
        status: "SUCCESS",
      }, { hash: "0".repeat(64), status: "PENDING" }]
    ) {
      let uncertain = 0;
      await assertRejects(() =>
        submitViaRpc(
          {
            request: () => Promise.resolve(response),
          },
          params,
          network,
          () => uncertain++,
        ), ERROR.ADMIN_FAILURE);
      assertEquals(uncertain, 1);
    }
  });

  it("preserves definite upstream errors and marks transport failures uncertain", async () => {
    for (
      const cause of [
        new ERROR.RPC_FAILURE({
          code: -32602,
          message: "bad params",
          data: { field: "transaction" },
        }),
        new Error("connection closed before acknowledgement"),
      ]
    ) {
      let uncertain = 0;
      const error = await assertRejects(() =>
        submitViaRpc(
          {
            request: () => Promise.reject(cause),
          },
          params,
          network,
          () => uncertain++,
        )
      );
      assertStrictEquals(error, cause);
      assertEquals(uncertain, cause instanceof ERROR.RPC_FAILURE ? 0 : 1);
    }
  });
});
