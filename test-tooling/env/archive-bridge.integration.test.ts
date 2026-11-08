/** Raw native-envelope errors exercise the real pinned engine boundary. */
import { assertEquals, assertThrows } from "@std/assert";
import { host28Engine } from "@colibri/test-ledger-engines";
import { recordColibriTests } from "colibri-internal/tests/recorder/suite.ts";
import {
  Account,
  Asset,
  Keypair,
  Operation,
  TransactionBuilder,
} from "stellar-sdk";
import { currentEngine } from "@/env/engine/profiles.ts";
import { WasmHost } from "@/env/engine/wire.ts";
import * as ERROR from "@/env/error.ts";

const { describe, it } = recordColibriTests(import.meta.url);
const signer = Keypair.fromRawEd25519Seed(new Uint8Array(32).fill(83));
const unsupportedEnvelope = new TransactionBuilder(
  new Account(signer.publicKey(), "0"),
  {
    networkPassphrase: "raw subset guard fixture",
    fee: "100",
  },
).addOperation(
  Operation.payment({
    destination: signer.publicKey(),
    asset: Asset.native(),
    amount: "1",
  }),
).setTimeout(0).build().toEnvelope().toXDR();

for (const profile of [currentEngine, host28Engine]) {
  describe(`Env raw transaction capability boundary on protocol ${profile.protocol}`, () => {
    it("preserves typed unsupported subsets separately from malformed XDR and unrelated control failures", async () => {
      const host = await WasmHost.create(await profile.load());
      try {
        const before = host.request({ op: "export" });
        for (
          const op of [
            "simulate_transaction",
            "validate_transaction",
            "apply_transaction",
          ]
        ) {
          assertThrows(
            () =>
              host.request({ op, signatureValid: false }, [
                unsupportedEnvelope,
              ]),
            ERROR.Unsupported,
            "UNSUPPORTED_TRANSACTION: ",
          );
          assertEquals(host.request({ op: "export" }), before);
          assertThrows(
            () =>
              host.request({ op, signatureValid: false }, [
                new Uint8Array([0]),
              ]),
            ERROR.BridgeFailure,
          );
          assertEquals(host.request({ op: "export" }), before);
        }
        assertThrows(
          () =>
            host.request({
              op: "UNSUPPORTED_TRANSACTION: arbitrary operation",
            }),
          ERROR.BridgeFailure,
        );
        assertEquals(host.request({ op: "export" }), before);
      } finally {
        host.dispose();
      }
    });
  });
}
