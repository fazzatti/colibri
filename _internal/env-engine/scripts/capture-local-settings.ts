/** Actual complete normal Core genesis configuration; isolated and read only after startup. */
import { assert, assertEquals } from "@std/assert";
import { CoreEnv } from "@colibri/test-tooling/env/core";
import { xdr } from "stellar-sdk";
const output = Deno.args[0],
  binary = Deno.env.get("COLIBRI_CORE_BINARY"),
  manifestPath = Deno.env.get("COLIBRI_CORE_MANIFEST");
assert(output?.startsWith("/") && binary && manifestPath);
const manifest = JSON.parse(await Deno.readTextFile(manifestPath));
assertEquals(
  manifest.sha256,
  "380ab48642bd5ad59f6c3e9fce51413ebc03981c4c4b37917d68104121333e14",
);
const hex = (bytes: Uint8Array) =>
  Array.from(bytes, (n) => n.toString(16).padStart(2, "0")).join("");
const ids = Array.from({ length: 21 }, (_, id) => id).filter((id) =>
  id !== 18 && id !== 20
);
const profiles = [];
for (const protocol of [28, 29]) {
  const core = await CoreEnv.create({
    binary,
    manifest,
    protocolVersion: protocol,
    testingHighLimits: false,
    networkPassphrase:
      "Colibri complete configuration; isolated synthetic ledger only",
  });
  try {
    const before = core.latest();
    const response = await core.readLedgerEntries(
      ids.map((id) =>
        xdr.LedgerKey.configSetting(
          new xdr.LedgerKeyConfigSetting({
            configSettingId: xdr.ConfigSettingId.fromValue(id),
          }),
        )
      ),
    );
    assertEquals(response.entries.length, 19);
    const records = response.entries.map((entry, index) => {
      assert(entry?.data.type === "configSetting");
      assertEquals(entry.data.value.toXdrObject().configSettingID, ids[index]);
      return {
        settingHex: hex(entry.data.value.toXDR()),
        entryHex: hex(entry.toXDR()),
      };
    });
    assertEquals(core.latest(), before, "read-only capture");
    profiles.push({
      protocol,
      ledgerSequence: before.sequence,
      headerHex: hex(
        xdr.LedgerHeader.fromXDR(before.headerXdr, "base64").toXDR(),
      ),
      records,
    });
  } finally {
    await core.dispose();
  }
}
await Deno.writeTextFile(
  output,
  JSON.stringify(
    {
      schema: 1,
      coreRevision: "a9d72b0cac3a89ebbcf926af449ac73089e0f8f7",
      coreSha256: manifest.sha256,
      scope:
        "Exact full normal native Core configuration, including native ledger entry metadata. These private genesis values are NOT Mainnet/Testnet presets.",
      profiles,
    },
    null,
    2,
  ) + "\n",
  { createNew: true },
);
console.log(
  "Captured exact19 native records for both P28/P29; no account transactions",
);
