/** Stable use-case denominator. Profile runs and repeated frames are separate counts. */
export const scenarioInventory = [
  {
    id: "C01",
    name: "External accounts",
    checks: ["identity", "initial-state", "unsigned-account"],
  },
  {
    id: "C02",
    name: "Upload, deploy and rediscover",
    checks: ["code-hash", "contract-id", "network-spec"],
  },
  {
    id: "C03",
    name: "Typed reads and invocations",
    checks: ["scalars", "containers", "simulation-purity"],
  },
  {
    id: "C04",
    name: "Authorization and business roles",
    checks: [
      "distinct-authorizer",
      "role-denial",
      "missing-signature",
      "wrong-signature",
    ],
  },
  {
    id: "C05",
    name: "Guest failure atomicity",
    checks: [
      "failed-simulation",
      "write-rollback",
      "extension-rollback",
      "included-failure-settlement",
    ],
  },
  {
    id: "C06",
    name: "Inclusive TTL and logical expiry",
    checks: ["ttl-equality", "temporary-expiry", "persistent-expiry"],
  },
  {
    id: "C07",
    name: "Explicit restoration",
    checks: [
      "logical-expiry",
      "physical-eviction",
      "restored-value",
      "ttl-and-rent",
    ],
  },
  {
    id: "C08",
    name: "Automatic restoration",
    checks: ["code-instance-data", "archived-indices", "client-result"],
  },
  {
    id: "C09",
    name: "Restore then delete",
    checks: ["entry-absent", "no-resurrection"],
  },
  {
    id: "C10",
    name: "TTL extension",
    checks: [
      "temporary-persistent",
      "code-instance",
      "threshold-and-bounds",
      "rent",
    ],
  },
  {
    id: "C11",
    name: "Storage no-op distinctions",
    checks: ["missing", "live", "expired", "simulation-versus-application"],
  },
  {
    id: "C12",
    name: "Configuration, rent and fees",
    checks: ["captured-config", "raw-adjusted-quote", "payer-conservation"],
  },
  {
    id: "C13",
    name: "Included resource failures",
    checks: ["footprint", "cpu", "refundable-fee", "sequence-and-rollback"],
  },
  {
    id: "C14",
    name: "Admission rejection",
    checks: [
      "bad-signature",
      "stale-sequence",
      "insufficient-balance",
      "no-mutation",
    ],
  },
  {
    id: "C15",
    name: "Native and issued SAC",
    checks: [
      "native-balance-transfer",
      "issued-metadata-transfer",
      "authorization",
      "classic-state-events",
    ],
  },
  {
    id: "C16",
    name: "SEP-41 token",
    checks: ["metadata", "allowance-expiry", "approve-transfer-burn", "events"],
  },
  {
    id: "C17",
    name: "LedgerEntries helpers",
    checks: [
      "account",
      "code-instance-data",
      "ttl-key",
      "config-key",
      "missing-key",
    ],
  },
  {
    id: "C18",
    name: "Colibri event decoding",
    checks: [
      "address-topics-data-order",
      "success-classification",
      "cursor-policy",
    ],
  },
  {
    id: "C19",
    name: "World and transport isolation",
    checks: [
      "parallel-worlds",
      "snapshot-contract",
      "provider-capabilities",
    ],
  },
  {
    id: "C20",
    name: "Pipeline plugins and errors",
    checks: [
      "public-callable-identity",
      "explicit-signing",
      "no-hidden-retry",
      "typed-errors",
    ],
  },
] as const;

export type ScenarioId = typeof scenarioInventory[number]["id"];

export const firstScenarioIds: readonly ScenarioId[] = [
  "C01",
  "C02",
  "C03",
  "C04",
  "C05",
  "C17",
];

export function definition(id: ScenarioId) {
  const found = scenarioInventory.find((entry) => entry.id === id);
  if (!found) throw new Error(`Unknown scenario: ${id}`);
  return found;
}
