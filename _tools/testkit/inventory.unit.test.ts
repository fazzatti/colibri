import { assertThrows } from "@std/assert";
import { describe, it } from "@std/testing/bdd";
import {
  checkClientSuites,
  verifyClient,
  verifyInventory,
} from "./inventory.ts";

describe("StellarTestLedger parity", () => {
  it(
    "classifies the current workspace and checks every client fixture",
    checkClientSuites,
  );
  const source =
    'import { clientLedger } from "colibri-internal/tests/testkit/ledger.ts";\nconst ledger = clientLedger({});';
  it("detects omitted suites, stale entries and duplicate assignments", () => {
    verifyInventory(["payment", "docker"], ["payment"], ["docker"]);
    assertThrows(
      () => verifyInventory(["payment", "rpc"], ["payment"], []),
      Error,
      "Unassigned: rpc",
    );
    assertThrows(
      () => verifyInventory(["payment"], ["other", "payment"], []),
      Error,
      "Missing files: other",
    );
    assertThrows(
      () => verifyInventory(["payment"], ["payment"], ["payment"]),
      Error,
      "exactly once",
    );
    assertThrows(() => verifyInventory([], [], []), Error, "exactly once");
  });
  it("keeps backend selection out of test assertions", () => {
    verifyClient("payment", source);
    verifyClient("payment", source + "\n// The runner selects --testkit.");
    assertThrows(
      () => verifyClient("unpaired", "// " + source),
      Error,
      "shared ledger",
    );
    for (
      const extra of [
        'Deno.args.includes("--testkit")',
        'it.ignore("x", fn)',
        'describe.only("x", fn)',
        "it({ ignore: true })",
      ]
    ) {
      assertThrows(
        () => verifyClient("payment", source + extra),
        Error,
        "identical cases",
      );
    }
    for (
      const bypass of [
        "new Quickstart()",
        "NetworkConfig.TestNet()",
        "NetworkConfig.MainNet()",
        'new Server("https://soroban-testnet.stellar.org:443")',
        'new Server("https://mainnet.sorobanrpc.com")',
        'fetch("https://friendbot.stellar.org/?addr=G")',
        'new Server("https://archive-rpc.lightsail.network/")',
      ]
    ) {
      assertThrows(
        () => verifyClient("payment", source + bypass),
        Error,
        "bypasses",
      );
    }
  });
});
