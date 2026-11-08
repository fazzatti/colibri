/** Bounded real configuration-governance bootstrap before the full CAP77 matrix. */
import { assert, assertEquals } from "@std/assert";
import { Operation, xdr } from "stellar-sdk";
import {
  accountKey,
  configuration,
  contents,
  createFixture,
  hex,
  signature,
  source,
} from "colibri-internal/env-engine/scripts/core-freeze-fixture.ts";
const output = Deno.args[0],
  binary = Deno.env.get("COLIBRI_CORE_BINARY"),
  manifestPath = Deno.env.get("COLIBRI_CORE_MANIFEST");
assert(output?.startsWith("/") && binary && manifestPath);
const manifest = JSON.parse(await Deno.readTextFile(manifestPath));
assertEquals(
  manifest.sha256,
  "380ab48642bd5ad59f6c3e9fce51413ebc03981c4c4b37917d68104121333e14",
);
const rows = [];
for (const protocol of [28, 29]) {
  const fixture = await createFixture(binary, manifest, protocol);
  const core = fixture.core;
  try {
    const tx = new xdr.Transaction({
      sourceAccount: xdr.MuxedAccount.keyTypeEd25519(source.rawPublicKey()),
      seqNum: core.account(source.publicKey()).seqNum + 1n,
      fee: 100,
      cond: xdr.Preconditions.precondNone(),
      memo: xdr.Memo.memoNone(),
      operations: [Operation.setOptions({ homeDomain: "cap77" })],
      ext: xdr.TransactionExt.v0(),
    });
    const envelope = xdr.TransactionEnvelope.envelopeTypeTx(
      new xdr.TransactionV1Envelope({
        tx,
        signatures: [
          signature(
            source,
            contents(
              core,
              xdr.TransactionSignaturePayloadTaggedTransaction.envelopeTypeTx(
                tx,
              ),
            ),
          ),
        ],
      }),
    );
    await fixture.set([accountKey(source)], []);
    const before = core.latest(),
      beforeAccount = core.account(source.publicKey()).toXDR("base64");
    const actual = await core.submit(envelope.toXDR("base64"));
    assertEquals(actual.status, "ERROR");
    assert(actual.error);
    const result = xdr.TransactionResult.fromXDR(actual.error, "base64");
    assertEquals(result.result.type, "txFrozenKeyAccessed");
    assertEquals(core.latest(), before);
    assertEquals(
      core.account(source.publicKey()).toXDR("base64"),
      beforeAccount,
    );
    const config = await configuration(core);
    rows.push({
      protocol,
      envelopeHex: hex(envelope.toXDR()),
      resultHex: hex(result.toXDR()),
      ledger: before.sequence,
      configuration: config.map((entry) => {
        assert(entry.data.type === "configSetting");
        return {
          entryHex: hex(entry.toXDR()),
          settingHex: hex(entry.data.value.toXDR()),
        };
      }),
    });
    console.log("P" + protocol + " real governance freeze rejection passed");
  } finally {
    await core.dispose();
  }
}
await Deno.writeTextFile(
  output,
  JSON.stringify(
    {
      schema: 1,
      coreSha256: manifest.sha256,
      rows,
      scope:
        "Actual local Core upload/deploy/store/config-upgrade then frozen-source rejection; bootstrap only, not complete CAP77 parity.",
    },
    null,
    2,
  ) + "\n",
  { createNew: true },
);
