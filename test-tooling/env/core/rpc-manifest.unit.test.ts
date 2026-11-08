import { assertEquals, assertNotStrictEquals, assertThrows } from "@std/assert";
import { recordColibriTests } from "colibri-internal/tests/recorder/suite.ts";
import type { CoreRpcManifest } from "colibri-env-internal/core/types.ts";
import { validateRpcManifest } from "colibri-env-internal/core/validation.ts";
import * as ERROR from "colibri-env-internal/core/error.ts";

const { describe, it } = recordColibriTests(import.meta.url);
function manifest(): CoreRpcManifest {
  return {
    schema: 1,
    version: "stellar-rpc 29.0.1 fixture",
    sha256: "a".repeat(64),
    platform: "darwin",
    architecture: "arm64",
    protocols: [29],
    provenance: {
      repository: "https://github.com/stellar/stellar-rpc",
      revision: "validation-fixture",
      qualification: "Input validation only; no executable qualification",
    },
  };
}

describe("Qualified Core RPC provenance validation", () => {
  it("returns detached identity without granting executable qualification", () => {
    const input = {
      ...manifest(),
      protocols: [29],
      provenance: { ...manifest().provenance },
    };
    const actual = validateRpcManifest(input);
    assertEquals(actual, input);
    assertNotStrictEquals(actual, input);
    assertNotStrictEquals(actual.provenance, input.provenance);
    input.protocols.push(28);
    input.provenance.revision = "changed";
    assertEquals(actual.protocols, [29]);
    assertEquals(actual.provenance.revision, "validation-fixture");
  });

  it("rejects missing, wrong-repository and malformed revision or qualification evidence", () => {
    const valid = manifest().provenance;
    const invalid = [
      undefined,
      null,
      [],
      {},
      { ...valid, repository: "https://example.invalid/stellar-rpc" },
      { ...valid, revision: undefined },
      { ...valid, revision: null },
      { ...valid, revision: 1 },
      { ...valid, revision: "" },
      { ...valid, qualification: undefined },
      { ...valid, qualification: null },
      { ...valid, qualification: 1 },
      { ...valid, qualification: "" },
    ];
    for (const provenance of invalid) {
      assertThrows(
        () =>
          Reflect.apply(validateRpcManifest, undefined, [{
            ...manifest(),
            provenance,
          }]),
        ERROR.INVALID_CONFIGURATION,
        "Malformed RPC executable manifest",
      );
    }
  });
});
