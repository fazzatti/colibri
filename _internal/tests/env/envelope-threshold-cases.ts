/** Finite task1112 threshold obligations; expected results are checked against Core. */
export type ThresholdProofKey = number | "master" | "wrong";
export type ThresholdResult =
  | "success"
  | "txBadAuth"
  | "opBadAuth"
  | "txBadAuthExtra";
export interface EnvelopeThresholdCase {
  name: string;
  masterWeight: number;
  thresholds: readonly [number, number, number];
  operation?: "invoke" | "restore";
  /** Zero denotes an absent key after canonical SetOptions removal, not historical zero weight. */
  signerWeights: readonly number[];
  proofs: readonly {
    name: string;
    keys: readonly ThresholdProofKey[];
    result: ThresholdResult;
  }[];
}

const boundaries = [0, 1, 2, 254, 255] as const;
// Core SignatureChecker only returns threshold success after matching a signer.
// A disabled master is absent; a zero threshold does not authorize an unsigned transaction.
const masterAuthority = [
  [false, false, false, false, false],
  [true, true, false, false, false],
  [true, true, true, false, false],
  [true, true, true, true, false],
  [true, true, true, true, true],
] as const;
const uniform: EnvelopeThresholdCase[] = boundaries.flatMap((weight, w) =>
  boundaries.map((threshold, t): EnvelopeThresholdCase => ({
    name: `master-${weight}-uniform-threshold-${threshold}`,
    masterWeight: weight,
    thresholds: [threshold, threshold, threshold] as const,
    signerWeights: [],
    proofs: [
      { name: "missing proof", keys: [], result: "txBadAuth" },
      { name: "unrelated key", keys: ["wrong"], result: "txBadAuth" },
      {
        name: "fixture master follows on-ledger authority",
        keys: ["master"],
        result: masterAuthority[w][t] ? "success" : "txBadAuth",
      },
    ],
  }))
);
const allTwenty = Array.from({ length: 20 }, (_, index) => index);
export const envelopeThresholdCases: readonly EnvelopeThresholdCase[] = [
  ...uniform,
  {
    name: "master-enabled-one-of-four",
    masterWeight: 1,
    thresholds: [1, 1, 2],
    signerWeights: [1, 1, 1],
    proofs: [
      { name: "missing", keys: [], result: "txBadAuth" },
      { name: "master alone", keys: ["master"], result: "success" },
      { name: "first alternate alone", keys: [0], result: "success" },
      { name: "third alternate alone", keys: [2], result: "success" },
      { name: "redundant alternates", keys: [0, 1], result: "txBadAuthExtra" },
      {
        name: "redundant master and alternate",
        keys: ["master", 0],
        result: "txBadAuthExtra",
      },
    ],
  },
  {
    name: "disabled-master-all-three",
    masterWeight: 0,
    thresholds: [1, 3, 3],
    signerWeights: [1, 1, 1],
    proofs: [
      {
        name: "disabled fixture master",
        keys: ["master"],
        result: "txBadAuth",
      },
      { name: "one misses medium", keys: [0], result: "opBadAuth" },
      { name: "two miss medium", keys: [0, 1], result: "opBadAuth" },
      { name: "all three required", keys: [0, 1, 2], result: "success" },
      { name: "all three reordered", keys: [2, 0, 1], result: "success" },
      {
        name: "unrelated fourth proof",
        keys: [0, 1, 2, "wrong"],
        result: "txBadAuthExtra",
      },
    ],
  },
  {
    name: "mixed-weights-below-exact-above",
    masterWeight: 2,
    thresholds: [1, 3, 3],
    signerWeights: [1, 2, 0],
    proofs: [
      { name: "master below medium", keys: ["master"], result: "opBadAuth" },
      { name: "weight one below medium", keys: [0], result: "opBadAuth" },
      { name: "weight two below medium", keys: [1], result: "opBadAuth" },
      { name: "master plus one exact", keys: ["master", 0], result: "success" },
      { name: "alternate pair exact", keys: [0, 1], result: "success" },
      { name: "master plus two above", keys: ["master", 1], result: "success" },
      { name: "removed zero-weight key", keys: [2], result: "txBadAuth" },
      {
        name: "redundant last proof",
        keys: ["master", 0, 1],
        result: "txBadAuthExtra",
      },
    ],
  },
  {
    name: "master-254-medium-255",
    masterWeight: 254,
    thresholds: [254, 255, 255],
    signerWeights: [1, 2, 0],
    proofs: [
      { name: "missing", keys: [], result: "txBadAuth" },
      {
        name: "master meets low not medium",
        keys: ["master"],
        result: "opBadAuth",
      },
      { name: "small key misses low", keys: [0], result: "txBadAuth" },
      { name: "exact 255", keys: ["master", 0], result: "success" },
      { name: "above 255 total", keys: ["master", 1], result: "success" },
      {
        name: "unused final proof",
        keys: ["master", 0, 1],
        result: "txBadAuthExtra",
      },
      { name: "absent key cannot help", keys: [2], result: "txBadAuth" },
    ],
  },
  {
    name: "independent-low-medium-threshold-order",
    masterWeight: 2,
    thresholds: [3, 1, 2],
    signerWeights: [1, 1, 1],
    proofs: [
      {
        name: "master misses higher low",
        keys: ["master"],
        result: "txBadAuth",
      },
      { name: "two alternates miss low", keys: [0, 1], result: "txBadAuth" },
      {
        name: "master and alternate reach low",
        keys: ["master", 0],
        result: "success",
      },
      {
        name: "three alternates needed by low",
        keys: [0, 1, 2],
        result: "success",
      },
      {
        name: "early threshold leaves extra",
        keys: ["master", 0, 1],
        result: "txBadAuthExtra",
      },
      {
        name: "reordering uses all proofs at low",
        keys: [0, 1, "master"],
        result: "success",
      },
    ],
  },
  {
    name: "maximum-twenty-signers-all-required",
    masterWeight: 0,
    thresholds: [1, 20, 20],
    signerWeights: Array(20).fill(1),
    proofs: [
      { name: "disabled master", keys: ["master"], result: "txBadAuth" },
      { name: "missing", keys: [], result: "txBadAuth" },
      { name: "one signer insufficient", keys: [0], result: "opBadAuth" },
      {
        name: "nineteen insufficient",
        keys: allTwenty.slice(0, 19),
        result: "opBadAuth",
      },
      { name: "twenty required proofs", keys: allTwenty, result: "success" },
    ],
  },
  {
    name: "same-state-medium-invocation-role",
    masterWeight: 0,
    thresholds: [1, 2, 3],
    signerWeights: [1, 1, 1],
    proofs: [
      { name: "one signer misses medium", keys: [0], result: "opBadAuth" },
      { name: "first pair reaches medium", keys: [0, 1], result: "success" },
      { name: "second pair reaches medium", keys: [1, 2], result: "success" },
      { name: "third proof unused", keys: [0, 1, 2], result: "txBadAuthExtra" },
      { name: "disabled master", keys: ["master"], result: "txBadAuth" },
    ],
  },
  {
    name: "same-state-low-restoration-role",
    masterWeight: 0,
    thresholds: [1, 2, 3],
    signerWeights: [1, 1, 1],
    operation: "restore",
    proofs: [
      { name: "one signer meets low", keys: [0], result: "success" },
      { name: "disabled master", keys: ["master"], result: "txBadAuth" },
      { name: "missing", keys: [], result: "txBadAuth" },
      {
        name: "redundant second proof",
        keys: [0, 1],
        result: "txBadAuthExtra",
      },
    ],
  },
  {
    name: "twenty-signers-plus-master-proof-count-boundary",
    masterWeight: 1,
    thresholds: [1, 21, 21],
    signerWeights: Array(20).fill(1),
    proofs: [
      {
        name: "master alone insufficient",
        keys: ["master"],
        result: "opBadAuth",
      },
      {
        name: "twenty alternates insufficient",
        keys: allTwenty,
        result: "opBadAuth",
      },
      {
        name: "master and nineteen insufficient",
        keys: ["master", ...allTwenty.slice(0, 19)],
        result: "opBadAuth",
      },
    ],
  },
];
