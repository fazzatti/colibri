import { assert, assertEquals, assertRejects, assertThrows } from "@std/assert";
import { stub } from "@std/testing/mock";
import { CoreEnv, ERROR_TTO_COR } from "@colibri/test-tooling/env/core";
import { join } from "node:path";
import { recordColibriTests } from "colibri-internal/tests/recorder/suite.ts";

const { describe, it } = recordColibriTests(import.meta.url);

describe("Native overlay fault boundaries", () => {
  for (
    const mode of [
      "stale-once",
      "prepare-refusal",
      "validator-timeout",
      "metadata-hash",
      "metadata-time",
    ]
  ) {
    it(`keeps ${mode} observable at the package boundary`, async () => {
      const binary = Deno.env.get("COLIBRI_CORE_BINARY");
      const manifestPath = Deno.env.get("COLIBRI_CORE_MANIFEST");
      assert(binary && manifestPath);
      const manifest = JSON.parse(await Deno.readTextFile(manifestPath));
      assertEquals(manifest.testRuntime, "colibri-overlay-v1");
      const core = await CoreEnv.create({
        binary,
        manifest,
        protocolVersion: 29,
        requestTimeoutMs: 500,
      });
      let interceptor: { restore(): void } | undefined;
      try {
        // Inspect only this world's known ports. No machine-wide process census.
        if (mode === "stale-once" && Deno.build.os === "darwin") {
          for (
            const path of [
              join(core.directory, "core.cfg"),
              join(core.directory, "reader", "core.cfg"),
            ]
          ) {
            const config = await Deno.readTextFile(path);
            const ports = [
              ...config.matchAll(
                /^(?:PEER_PORT|HTTP_PORT|HTTP_QUERY_PORT)=(\d+)$/gm,
              ),
            ].map((m) => m[1]);
            for (const port of ports) {
              const output = await new Deno.Command("/usr/sbin/lsof", {
                args: ["-nP", `-iTCP:${port}`, "-sTCP:LISTEN", "-Fn"],
              }).output();
              assertEquals(
                output.code,
                0,
                `Port ${port}: ${new TextDecoder().decode(output.stderr)}`,
              );
              const listeners = new TextDecoder().decode(output.stdout).split(
                "\n",
              ).filter((s) => s.startsWith("n"));
              assert(listeners.length > 0);
              assert(
                listeners.every((s) => s === `n127.0.0.1:${port}`),
                listeners.join(","),
              );
            }
          }
        }
        const before = core.latest();
        const target = BigInt(before.closeTime) + 1n;
        const original = globalThis.fetch;
        let applied = false, stale = 0;
        interceptor = stub(globalThis, "fetch", async (input, init) => {
          const url = new URL(String(input));
          const manual = url.pathname === "/manualclose";
          const prepared = url.searchParams.get("prepare") === "true";
          if (manual && prepared && mode === "prepare-refusal") {
            return new Response("refused fixture time");
          }
          if (manual && mode === "metadata-time") {
            url.searchParams.set("closeTime", String(target + 1n));
          }
          const response = await original(url, init);
          if (manual && !prepared) applied = true;
          if (url.pathname === "/info" && applied) {
            const body = await response.json();
            if (
              mode === "validator-timeout" ||
              (mode === "stale-once" && stale++ === 0)
            ) {
              body.info.ledger = {
                hash: before.id,
                num: before.sequence,
                version: before.protocolVersion,
                closeTime: Number(before.closeTime),
              };
            } else if (mode === "metadata-hash") {
              body.info.ledger.hash = "ff".repeat(32);
            }
            return Response.json(body);
          }
          return response;
        });
        if (mode === "stale-once") {
          const result = await core.close(target);
          assertEquals(result.closeTime, String(target));
          assert(stale > 1);
        } else {
          await assertRejects(
            () => core.close(target),
            mode === "prepare-refusal"
              ? ERROR_TTO_COR.ADMIN_FAILURE
              : ERROR_TTO_COR.INVALID_METADATA,
          );
          assertThrows(
            () => core.latest(),
            ERROR_TTO_COR.ADMIN_FAILURE,
            "uncertain",
          );
          await assertRejects(
            () => core.captureState(),
            ERROR_TTO_COR.ADMIN_FAILURE,
            "uncertain",
          );
        }
      } finally {
        interceptor?.restore();
        await core.dispose();
      }
    });
  }
});
