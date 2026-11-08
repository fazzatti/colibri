/** Real Core config validation/application witnesses; no DB or policy overrides. */
import { assert, assertEquals } from "@std/assert";
import { xdr } from "stellar-sdk";
import {
  configuration,
  createFixture,
  hex,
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
interface Case {
  name: string;
  settingId: number;
  mode: "field" | "cost-length" | "cost-coefficient";
  field: string;
  value: string;
  overrides: Record<string, string>;
  index?: "first" | "last";
}
const cases: Case[] = JSON.parse(
  await Deno.readTextFile(
    new URL("../fixtures/settings-validity-cases.json", import.meta.url),
  ),
);
assertEquals(cases.length, 175);
assertEquals(new Set(cases.map((c) => c.name)).size, 175);
function number(old: unknown, next: string): number | bigint {
  const value = BigInt(next);
  if (typeof old === "bigint") return value;
  assert(
    typeof old === "number" && value >= 0n && value <= 4_294_967_295n,
    "actual uint32 wire field",
  );
  return Number(value);
}
function requested(
  entry: xdr.ConfigSettingEntry,
  c: Case,
): xdr.ConfigSettingEntry {
  const wire = entry.toXdrObject();
  // Test fixture edits are checked against actual generated wire fields, then
  // decoded back through the SDK schema. No protocol predicate lives in JS.
  const record = wire as unknown as Record<string, unknown>;
  const keys = Object.keys(record).filter((key) => key !== "configSettingID");
  assertEquals(keys.length, 1);
  const key = keys[0], body = record[key];
  if (c.mode === "field") {
    if (c.field === "") record[key] = number(body, c.value);
    else {
      assert(body !== null && typeof body === "object" && !Array.isArray(body));
      const fields = body as Record<string, unknown>;
      for (const [field, value] of Object.entries(c.overrides)) {
        assert(Object.hasOwn(fields, field), "actual override field " + field);
        fields[field] = number(fields[field], value);
      }
      assert(Object.hasOwn(fields, c.field), "actual field " + c.field);
      fields[c.field] = number(fields[c.field], c.value);
    }
  } else {
    assert(Array.isArray(body) && body.length > 0);
    if (c.mode === "cost-length") {
      const delta = Number(c.value);
      assert([-1, 0, 1].includes(delta));
      if (delta < 0) body.pop();
      if (delta > 0) body.push(structuredClone(body[0]));
    } else {
      assert(c.index === "first" || c.index === "last");
      const item = body[c.index === "first" ? 0 : body.length - 1];
      assert(
        item !== null && typeof item === "object" &&
          Object.hasOwn(item, c.field),
      );
      item[c.field] = number(item[c.field], c.value);
    }
  }
  return xdr.ConfigSettingEntry.fromXdrObject(wire);
}
const rows = [];
for (const protocol of [28, 29]) {
  for (const c of cases) {
    const fixture = await createFixture(binary, manifest, protocol);
    const core = fixture.core;
    try {
      const before = await configuration(core);
      const original = before.find((e) =>
        e.data.type === "configSetting" &&
        e.data.value.toXdrObject().configSettingID === c.settingId
      );
      assert(original?.data.type === "configSetting");
      const candidate = requested(original.data.value, c);
      assertEquals(candidate.toXdrObject().configSettingID, c.settingId);
      const delta = xdr.ConfigSettingEntry.configSettingFrozenLedgerKeysDelta(
        new xdr.FrozenLedgerKeysDelta({ keysToFreeze: [], keysToUnfreeze: [] }),
      );
      // Upgrades.cpp:1439 makes this genuine empty delta require application,
      // even when the candidate equals its current value. It changes no keys.
      const upgradeSet = new xdr.ConfigUpgradeSet({
        updatedEntry: [candidate, delta],
      });
      const result = await fixture.upgrade(upgradeSet.updatedEntry);
      const latest = core.latest(),
        header = xdr.LedgerHeader.fromXDR(latest.headerXdr, "base64");
      const upgrades = header.scpValue.upgrades.map((u) =>
        xdr.LedgerUpgrade.fromXDR(u.toXdrObject())
      );
      const applied = upgrades.filter((u) => u.type === "ledgerUpgradeConfig");
      assertEquals(
        applied.length,
        result.accepted ? 1 : 0,
        "actual Core header must distinguish valid no-op from rejection: " +
          c.name,
      );
      if (result.accepted) {
        const upgrade = applied[0];
        assert(upgrade.type === "ledgerUpgradeConfig");
        assertEquals(
          upgrade.value.toXDR("base64"),
          result.reference.toXDR("base64"),
          "same actual upgrade key",
        );
        assertEquals(result.adminError, null);
      } else {assert(
          result.adminError?.includes("Error setting configUpgradeSet"),
        );}
      const after = await configuration(core);
      const actual = after.find((e) =>
        e.data.type === "configSetting" &&
        e.data.value.toXdrObject().configSettingID === c.settingId
      );
      assert(actual?.data.type === "configSetting");
      assertEquals(
        actual.data.value.toXDR("base64"),
        (result.accepted ? candidate : original.data.value).toXDR("base64"),
        "exact accepted value or preserved rejected value: " + c.name,
      );
      const frozen = after.find((e) =>
        e.data.type === "configSetting" &&
        e.data.value.type === "configSettingFrozenLedgerKeys"
      );
      assert(
        frozen?.data.type === "configSetting" &&
          frozen.data.value.type === "configSettingFrozenLedgerKeys",
      );
      assertEquals(
        frozen.data.value.value.keys.length,
        0,
        "empty governance delta does not create a freeze/auth bypass",
      );
      rows.push({
        protocol,
        name: c.name,
        settingId: c.settingId,
        specification: c,
        requestedHex: hex(candidate.toXDR()),
        beforeHex: hex(original.data.value.toXDR()),
        afterHex: hex(actual.data.value.toXDR()),
        accepted: result.accepted,
        adminError: result.adminError,
        upgradeReferenceHex: hex(result.reference.toXDR()),
        upgradeSetHex: hex(upgradeSet.toXDR()),
        headerHex: hex(header.toXDR()),
        configuration: after.map((entry) => {
          assert(entry.data.type === "configSetting");
          return {
            entryHex: hex(entry.toXDR()),
            settingHex: hex(entry.data.value.toXDR()),
          };
        }),
      });
      await Deno.writeTextFile(
        output + ".partial",
        JSON.stringify({ cases: rows }) + "\n",
      );
      console.log(
        "P" + protocol,
        rows.length,
        c.name,
        result.accepted ? "APPLIED" : "REJECTED",
      );
    } finally {
      await core.dispose();
    }
  }
}
await Deno.writeTextFile(
  output,
  JSON.stringify(
    {
      schema: 1,
      coreRevision: "a9d72b0cac3a89ebbcf926af449ac73089e0f8f7",
      coreSha256: manifest.sha256,
      testingHighLimits: false,
      casesPerProtocol: 175,
      caseNames: cases.map((c) => c.name),
      cases: rows,
      scope:
        "Real Core stored-setting predicates through config governance with an empty native delta ensuring upgradeNeeded; no DB edits or expectation substitution. Does not qualify the entire public settings/defaults/capture/consumer API.",
    },
    null,
    2,
  ) + "\n",
  { createNew: true },
);
