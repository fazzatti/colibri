import { assert, assertEquals } from "@std/assert";
import { CoreEnv } from "@colibri/test-tooling/env/core";
import { Keypair, xdr } from "stellar-sdk";
import { join } from "node:path";
import { recordColibriTests } from "colibri-internal/tests/recorder/suite.ts";
import { FixtureCandidate } from "colibri-native-core-internal/fixture-candidate.ts";
import { accountDelta } from "colibri-native-core-internal/fixture-host.ts";
import { ledger } from "colibri-native-core-internal/metadata.ts";
import type { CoreEnvOptions } from "colibri-native-core-internal/types.ts";

const configPath = Deno.args[0];
assert(configPath, "supply the explicit private native fixture configuration");
const config = JSON.parse(await Deno.readTextFile(configPath)) as {
  synthetic: boolean;
  options: CoreEnvOptions;
  outputPath: string;
};
assertEquals(config.synthetic, true);
assert(config.options.parentDirectory);
assertEquals(config.options.testingHighLimits, undefined);
assertEquals(config.options.rpc, undefined);
assertEquals(config.options.protocolVersion, 29);
const parent = config.options.parentDirectory;
await Deno.mkdir(parent, { recursive: true, mode: 0o700 });
const { describe, it } = recordColibriTests(import.meta.url);

async function worlds(): Promise<string[]> {
  const names: string[] = [];
  for await (const entry of Deno.readDir(parent)) {
    if (entry.isDirectory && entry.name.startsWith("colibri-core-")) {
      names.push(entry.name);
    }
  }
  return names;
}

describe("Native account fixture normal node limits", () => {
  it("preserves omitted high-limit policy and captures canonical account input without settlement", async () => {
    assertEquals(await worlds(), []);
    const options = {
      ...structuredClone(config.options),
      keepDirectory: false,
    };
    const core = await CoreEnv.create(options);
    let candidate: FixtureCandidate | undefined;
    try {
      const identity = Keypair.fromRawEd25519Seed(new Uint8Array(32).fill(238));
      const accountKey = (account: xdr.AccountId) =>
        xdr.LedgerKey.account(new xdr.LedgerKeyAccount({ accountId: account }));
      const keys = [
        accountKey(core.root.xdrAccountId()),
        accountKey(identity.xdrAccountId()),
      ];
      const before = core.latest();
      assertEquals(before.protocolVersion, 29);
      const original = await core.readLedgerEntries(keys);
      assert(original.entries[0]?.data.type === "account");
      assertEquals(original.entries[1], null);
      const previous = await core.captureState();
      const saved = JSON.stringify(previous);
      assertEquals(previous.checkpoint.testingHighLimits, undefined);
      assertEquals(previous.checkpoint.rpcManifest, undefined);
      assertEquals(core.latest(), before);
      const initialConfiguration = await Deno.readTextFile(
        join(core.directory, "core.cfg"),
      );
      assert(/^TESTING_SOROBAN_HIGH_LIMIT_OVERRIDE=false$/m.test(
        initialConfiguration,
      ));
      await core.dispose();
      assertEquals(await worlds(), []);

      const envelope = xdr.LedgerCloseMeta.fromXDR(
        previous.recordsXdr.at(-1)!,
        "base64",
      );
      assertEquals(ledger(envelope), before);
      candidate = await FixtureCandidate.create({
        previous,
        config: previous.checkpoint,
        before,
        envelope,
      }, options);
      const owned = await worlds();
      assertEquals(owned.length, 1);
      const restoredConfiguration = await Deno.readTextFile(
        join(parent, owned[0], "core.cfg"),
      );
      assert(/^TESTING_SOROBAN_HIGH_LIMIT_OVERRIDE=false$/m.test(
        restoredConfiguration,
      ));
      const captured = await candidate.capture(keys);
      assertEquals(captured.sequence, before.sequence);
      assertEquals(captured.timestamp, BigInt(before.closeTime));
      assertEquals(captured.networkPassphrase, core.networkPassphrase);
      assert(captured.settings.length > 0);
      assertEquals(
        captured.entries.map((row) => row.entry?.toXDR("base64") ?? null),
        original.entries.map((entry) => entry?.toXDR("base64") ?? null),
      );
      const originalEntries = captured.entries.map((row) =>
        row.entry?.toXDR("base64") ?? null
      );
      const delta = await accountDelta(captured, identity.xdrAccountId(), 17n);
      assertEquals(delta.success, true);
      assertEquals(delta.entries.length, 1);
      const created = delta.entries[0];
      assertEquals(created.key.toXDR("base64"), keys[1].toXDR("base64"));
      assertEquals(created.before, null);
      assert(created.after?.data.type === "account");
      assertEquals(created.after.data.value.accountId, identity.xdrAccountId());
      assertEquals(created.after.data.value.balance, 17n);
      assertEquals(
        created.after.data.value.seqNum,
        BigInt(before.sequence) << 32n,
      );
      assertEquals(created.after.lastModifiedLedgerSeq, before.sequence);
      assertEquals(
        captured.entries.map((row) => row.entry?.toXDR("base64") ?? null),
        originalEntries,
      );
      const unchanged = await candidate.capture(keys);
      assertEquals(
        unchanged.entries.map((row) => row.entry?.toXDR("base64") ?? null),
        originalEntries,
      );
      assertEquals(JSON.stringify(previous), saved);
      await candidate.dispose();
      assertEquals(await worlds(), []);
      await Deno.writeTextFile(
        config.outputPath,
        JSON.stringify(
          {
            status: "PASS",
            protocol: 29,
            highLimitOverride: false,
            sourceCheckpointPolicyOmitted: true,
            sourceSnapshotUnchanged: true,
            rootAccountUnchanged: true,
            fixtureDeltaPublished: false,
            nativeTransactionSubmitted: false,
            rpcServiceStarted: false,
            remainingWorlds: await worlds(),
          },
          null,
          2,
        ) + "\n",
      );
    } finally {
      await candidate?.dispose();
      await core.dispose();
    }
  });
});
