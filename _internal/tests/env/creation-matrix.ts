/** Explicit additional Core-oracle cases for task1113; not protocol execution. */
export type CreationRole =
  | "ordinary"
  | "operation-source"
  | "fee-bump"
  | "fee-bump-source";
export type CreationShape =
  | "normal"
  | "duplicate"
  | "first-existing"
  | "first-underfunded"
  | "last-underfunded"
  | "cascading"
  | "cascading-underfunded"
  | "missing-source"
  | "self";
export interface CreationMatrixCase {
  name: string;
  baseFee: number;
  baseReserve: number;
  role: CreationRole;
  kind: "plain" | "owner-multisig" | "payer-multisig" | "low-sponsor";
  count: number;
  shape: CreationShape;
  starting?: string;
  fundingDelta?: number;
  bid?: string;
  innerBid?: number;
  sponsored?: boolean;
  sameSponsor?: boolean;
  omitCosigner?: boolean;
  expected: {
    admitted: boolean;
    outer: string;
    inner?: string;
    operation?: string;
    operationIndex?: number;
  };
}
export const creationMatrixNetwork =
  "Colibri account creation extended Core witnesses; isolated synthetic ledger only";
export const creationMatrixBalance = 10_000_000_000n;
const wrapped = (role: CreationRole) =>
  role === "fee-bump" || role === "fee-bump-source";
function expectation(
  role: CreationRole,
  admitted: boolean,
  code: string,
  outerFailure = false,
) {
  if (!wrapped(role) || outerFailure) return { admitted, outer: code };
  return {
    admitted,
    outer: code === "txSuccess"
      ? "txFeeBumpInnerSuccess"
      : "txFeeBumpInnerFailed",
    inner: code,
  };
}
function definition(
  name: string,
  patch: Partial<CreationMatrixCase> = {},
): CreationMatrixCase {
  return {
    name,
    baseFee: 137,
    baseReserve: 5_000_000,
    role: "ordinary",
    kind: "plain",
    count: 1,
    shape: "normal",
    expected: { admitted: true, outer: "txSuccess" },
    ...patch,
  };
}
const cases: CreationMatrixCase[] = [];
// Header-input interactions, including the exact funder's retained reserve.
for (const baseFee of [100, 137]) {
  for (const baseReserve of [2_500_000, 5_000_000, 7_500_000]) {
    for (const delta of [-1, 0, 1]) {
      cases.push(definition(`reserve-${baseFee}-${baseReserve}-${delta}`, {
        baseFee,
        baseReserve,
        starting: String(2n * BigInt(baseReserve) + BigInt(delta)),
        expected: {
          admitted: true,
          outer: delta < 0 ? "txFailed" : "txSuccess",
          ...(delta < 0 ? { operation: "createAccountLowReserve" } : {}),
        },
      }));
      for (
        const role of [
          "ordinary",
          "operation-source",
          "fee-bump",
          "fee-bump-source",
        ] as const
      ) {
        cases.push(
          definition(`funding-${baseFee}-${baseReserve}-${role}-${delta}`, {
            baseFee,
            baseReserve,
            role,
            fundingDelta: delta,
            expected: {
              ...expectation(role, true, delta > 0 ? "txFailed" : "txSuccess"),
              ...(delta > 0 ? { operation: "createAccountUnderfunded" } : {}),
            },
          }),
        );
      }
    }
  }
}
// Zero/below/exact/higher total bids, original fee-source roles and operation counts.
for (const baseFee of [100, 137]) {
  for (
    const role of [
      "ordinary",
      "operation-source",
      "fee-bump",
      "fee-bump-source",
    ] as const
  ) {
    for (const count of [1, 2, 100]) {
      const minimum = baseFee * (count + Number(wrapped(role)));
      for (
        const [label, bid] of [["zero", 0], ["below", minimum - 1], [
          "exact",
          minimum,
        ], ["higher", minimum + 311]] as const
      ) {
        cases.push(definition(`fee-${baseFee}-${role}-${count}-${label}`, {
          baseFee,
          role,
          count,
          bid: String(bid),
          expected: expectation(
            role,
            bid >= minimum,
            bid >= minimum ? "txSuccess" : "txInsufficientFee",
            wrapped(role) && bid < minimum,
          ),
        }));
      }
    }
  }
}
for (
  const role of [
    "ordinary",
    "operation-source",
    "fee-bump",
    "fee-bump-source",
  ] as const
) {
  for (
    const shape of [
      "normal",
      "duplicate",
      "first-existing",
      "first-underfunded",
      "last-underfunded",
      "cascading",
      "cascading-underfunded",
    ] as const
  ) {
    const success = shape === "normal" || shape === "cascading";
    const operation = shape === "duplicate" || shape === "first-existing"
      ? "createAccountAlreadyExist"
      : "createAccountUnderfunded";
    cases.push(definition(`atomic-${role}-${shape}`, {
      role,
      count: 2,
      shape,
      expected: {
        ...expectation(role, true, success ? "txSuccess" : "txFailed"),
        ...(!success
          ? {
            operation,
            operationIndex:
              shape === "first-existing" || shape === "first-underfunded"
                ? 0
                : 1,
          }
          : {}),
      },
    }));
  }
}
for (const role of ["ordinary", "operation-source", "fee-bump"] as const) {
  for (const omitCosigner of [false, true]) {
    cases.push(
      definition(
        `owner-multisig-${role}-${omitCosigner ? "missing" : "valid"}`,
        {
          role,
          kind: "owner-multisig",
          omitCosigner,
          expected: expectation(
            role,
            !omitCosigner,
            omitCosigner
              ? role === "operation-source" ? "txFailed" : "txBadAuth"
              : "txSuccess",
          ),
        },
      ),
    );
  }
}
for (const omitCosigner of [false, true]) {
  cases.push(
    definition(`outer-multisig-${omitCosigner ? "missing" : "valid"}`, {
      role: "fee-bump",
      kind: "payer-multisig",
      omitCosigner,
      expected: expectation(
        "fee-bump",
        !omitCosigner,
        omitCosigner ? "txBadAuth" : "txSuccess",
        omitCosigner,
      ),
    }),
  );
}
for (const baseReserve of [2_500_000, 7_500_000]) {
  for (const role of ["ordinary", "fee-bump", "fee-bump-source"] as const) {
    for (const sameSponsor of [false, true]) {
      cases.push(
        definition(`sponsor-zero-${baseReserve}-${role}-${sameSponsor}`, {
          baseReserve,
          role,
          sponsored: true,
          sameSponsor,
          starting: "0",
          expected: expectation(role, true, "txSuccess"),
        }),
      );
    }
    cases.push(definition(`sponsor-low-${baseReserve}-${role}`, {
      baseReserve,
      role,
      sponsored: true,
      kind: "low-sponsor",
      starting: "0",
      expected: {
        ...expectation(role, true, "txFailed"),
        operation: "createAccountLowReserve",
        operationIndex: 1,
      },
    }));
  }
}
for (const role of ["ordinary", "fee-bump"] as const) {
  for (
    const starting of ["-9223372036854775808", "-1", "0", "9223372036854775807"]
  ) {
    const malformed = BigInt(starting) < 0n;
    cases.push(definition(`signed64-${role}-${starting}`, {
      role,
      starting,
      expected: {
        ...expectation(role, !malformed, "txFailed"),
        operation: malformed
          ? "createAccountMalformed"
          : starting === "0"
          ? "createAccountLowReserve"
          : "createAccountUnderfunded",
      },
    }));
  }
  cases.push(definition(`missing-operation-source-${role}`, {
    role,
    shape: "missing-source",
    expected: {
      ...expectation(role, true, "txFailed"),
      operation: "opNoAccount",
    },
  }));
  cases.push(definition(`self-destination-${role}`, {
    role,
    shape: "self",
    expected: {
      ...expectation(role, false, "txFailed"),
      operation: "createAccountMalformed",
    },
  }));
}
cases.push(definition("ordinary-uint32-maximum-bid", { bid: "4294967295" }));
for (const count of [1, 2, 100]) {
  const innerBid = 0xffffffff;
  const outer = (BigInt(innerBid) * BigInt(count + 1) + BigInt(count) - 1n) /
    BigInt(count);
  cases.push(definition(`wrapped-inner-uint32-maximum-${count}`, {
    role: "fee-bump",
    count,
    innerBid,
    bid: String(outer),
    expected: expectation("fee-bump", true, "txSuccess"),
  }));
}
cases.push(
  definition("wrapped-zero-inner-bid", {
    role: "fee-bump",
    innerBid: 0,
    expected: expectation("fee-bump", true, "txSuccess"),
  }),
);
cases.push(
  definition("wrapped-int64-maximum-unaffordable-bid", {
    role: "fee-bump",
    bid: "9223372036854775807",
    expected: { admitted: false, outer: "txInsufficientBalance" },
  }),
);
for (const role of ["ordinary", "fee-bump"] as const) {
  cases.push(
    definition(`zero-operations-${role}`, {
      role,
      count: 0,
      expected: expectation(role, false, "txMissingOperation"),
    }),
  );
}
/** Stable finite semantic cells; the generator and matcher cannot omit a named case. */
export const creationMatrixCases: readonly CreationMatrixCase[] = Object.freeze(
  cases,
);
