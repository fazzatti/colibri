import {
  assertEquals,
  assertExists,
  assertInstanceOf,
  assertRejects,
  assertStrictEquals,
} from "@std/assert";

import { recordColibriTests } from "colibri-internal/tests/recorder/suite.ts";
import { resolveDockerOptions } from "@/quickstart/docker.ts";
import { Code, INVALID_CONFIGURATION } from "@/quickstart/error.ts";
import type { LogLevelDesc } from "@/quickstart/logging.ts";
import { Quickstart } from "@/quickstart/index.ts";
import { findContainerByName } from "@/quickstart/runtime.ts";
import type { Container } from "dockerode";

const { afterAll, describe, it } = recordColibriTests(
  import.meta.url,
);

describe("Quickstart", () => {
  const logLevel: LogLevelDesc = "silent";
  const quickstart = new Quickstart({
    logLevel,
    containerName: "colibri-stellar-test-ledger-stable",
    containerImageVersion: "v425-latest",
  });

  afterAll(async () => {
    await quickstart.stop();
    await quickstart.destroy();
  });

  describe("Constructor", () => {
    it("initializes with minimal input", () => {
      assertExists(Quickstart);
      const ledger = new Quickstart();
      assertExists(ledger);
      assertStrictEquals(ledger.containerName, "colibri-stellar-test-ledger");
    });

    it("accepts a custom container name", () => {
      const ledger = new Quickstart({
        containerName: "custom-ledger-name",
      });

      assertStrictEquals(ledger.containerName, "custom-ledger-name");
    });
    it("throws if invalid input is provided", () => {
      assertExists(Quickstart);

      return assertRejects(async () => {
        return await new Quickstart({
          containerImageVersion: "",
        });
      }).then((error) => {
        assertInstanceOf(error, INVALID_CONFIGURATION);
        assertStrictEquals(error.code, Code.INVALID_CONFIGURATION);
      });
    });
  });

  describe("Features", () => {
    it("discovers Docker automatically when no client is injected", async () => {
      const dockerOptions = resolveDockerOptions(undefined, {
        dockerHost: undefined,
      });
      assertExists(dockerOptions.socketPath);

      const missingContainer = await findContainerByName(
        `missing-${crypto.randomUUID()}`,
        { dockerOptions },
      );
      assertEquals(missingContainer, undefined);
    });

    it("starts/stops/destroys a valid docker container", async () => {
      const container: Container = await quickstart.start();
      assertExists(container);

      const networkDetails = await quickstart.getNetworkDetails();
      assertExists(networkDetails);
      assertExists(networkDetails.horizonUrl);
      assertExists(networkDetails.networkPassphrase);
      assertExists(networkDetails.rpcUrl);
      assertExists(networkDetails.friendbotUrl);

      const horizonResponse = await fetch(networkDetails.horizonUrl as string);
      assertExists(horizonResponse);
      assertStrictEquals(horizonResponse.status, 200);
      await horizonResponse.text();
    });
  });
});
