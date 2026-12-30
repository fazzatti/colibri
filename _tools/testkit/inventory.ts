/** The original suites are the source of truth. Only setup can select a backend. */
import { readPackageInventory } from "../package-inventory.ts";
import clients from "./clients.json" with { type: "json" };
export { clients };

const independent: Record<string, string> = {
  "build-verification/src/docker-runner.integration.test.ts":
    "Docker process and volume lifecycle",
  "build-verification/src/public-sources.integration.test.ts":
    "Public source download policies",
  "contract-bindings/src/generation/generated.integration.test.ts":
    "Generated TypeScript compilation without network requests",
  "contract-bindings/src/generation/method-clients.integration.test.ts":
    "Generated client types and local calls",
  "core/sep1/index.integration.test.ts": "HTTP stellar.toml discovery",
  "identicon/src/renderers/renderers.integration.test.ts": "Image rendering",
  "test-tooling/quickstart/index.integration.test.ts":
    "Docker lifecycle and Horizon only. Payment and RPC cases are paired separately.",
  "test-tooling/env/friendbot.integration.test.ts":
    "Exercises StellarTestLedger directly",
  "test-tooling/env/restore.integration.test.ts":
    "Direct state injection and restoration on StellarTestLedger",
};

async function integrationFiles(directory: string): Promise<string[]> {
  const files: string[] = [];
  for await (const entry of Deno.readDir(directory)) {
    const path = directory + "/" + entry.name;
    if (
      entry.isDirectory &&
      !["node_modules", "target", "coverage", "dist"].includes(entry.name)
    ) {
      files.push(...await integrationFiles(path));
    } else if (entry.isFile && path.endsWith(".integration.test.ts")) {
      files.push(path);
    }
  }
  return files;
}

export function verifyInventory(
  discovered: string[],
  paired: string[],
  separate: string[],
): void {
  const assigned = [...paired, ...separate];
  if (paired.length === 0 || new Set(assigned).size !== assigned.length) {
    throw new Error("Each client suite must be assigned exactly once.");
  }
  const missing = discovered.filter((file) => !assigned.includes(file));
  const stale = assigned.filter((file) => !discovered.includes(file));
  if (missing.length || stale.length) {
    throw new Error(
      "Update _tools/testkit/clients.json. Pair every network suite with StellarTestLedger. " +
        "Unassigned: " + missing.join(", ") + ". Missing files: " +
        stale.join(", "),
    );
  }
}

export function verifyClient(path: string, source: string): void {
  const code = source.replace(/\/\*[\s\S]*?\*\//g, "").replace(
    /^\s*\/\/.*$/gm,
    "",
  );
  const backend =
    /from\s*["']colibri-internal\/tests\/testkit\/(?:ledger|testnet|mainnet)\.ts["']/;
  if (!backend.test(code)) {
    throw new Error(
      path + " must use the shared ledger, Testnet or Mainnet fixture.",
    );
  }
  if (
    /--testkit|\bDeno\.args\b|\b(?:it|describe)\.(?:ignore|only|skip)\s*\(|\bignore\s*:\s*true\b/
      .test(code)
  ) {
    throw new Error(
      path + " must exercise identical cases and assertions on both backends.",
    );
  }
  if (
    /\bNetworkConfig\.(?:TestNet|MainNet)\s*\(|\bnew\s+Quickstart\s*\(|\/tests\/mainnet-archive-config\.ts/
      .test(code) ||
    /https?:\/\/(?:(?:soroban-testnet|friendbot|horizon(?:-testnet)?)\.stellar\.org|mainnet\.sorobanrpc\.com|(?:archive-)?rpc\.lightsail\.network)\b/
      .test(code)
  ) {
    throw new Error(path + " bypasses the shared client configuration.");
  }
}

export async function checkClientSuites(): Promise<void> {
  const packages = await readPackageInventory(Deno.cwd());
  const files =
    (await Promise.all(packages.map((p) => integrationFiles(p.root)))).flat();
  verifyInventory(files, clients, Object.keys(independent));
  for (const path of clients) verifyClient(path, await Deno.readTextFile(path));
}
