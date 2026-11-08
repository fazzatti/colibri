/** Every extended actual-Core account-creation cell through public Env submission. */
import { assert, assertEquals } from "@std/assert";
import { hex, sha } from "@/env/engine/codec.ts";
import {
  compareCreationCoreObservation,
  type CreationCoreObservation,
} from "colibri-internal/tests/env/creation-core-comparison.ts";
import { creationMatrixCases } from "colibri-internal/tests/env/creation-matrix.ts";
import { recordColibriTests } from "colibri-internal/tests/recorder/suite.ts";

const { describe, it } = recordColibriTests(import.meta.url);
const raw = await Deno.readFile(
  new URL(
    "../../../_internal/env-engine/fixtures/create-account-extended-core.json",
    import.meta.url,
  ),
);
assertEquals(
  hex(sha(raw)),
  "35e417d7d779338a4f305365f253a7dccbb67ad3124a1425f5a39a5e2f324f27",
);
const corpus = JSON.parse(new TextDecoder().decode(raw)) as {
  schema: number;
  coreRevision: string;
  coreSha256: string;
  testingHighLimits: boolean;
  classicEventsEnabled: boolean;
  casesPerProtocol: number;
  caseNames: string[];
  failures: unknown[];
  cases: CreationCoreObservation[];
};
assertEquals(corpus.schema, 1);
assertEquals(corpus.coreRevision, "a9d72b0cac3a89ebbcf926af449ac73089e0f8f7");
assertEquals(
  corpus.coreSha256,
  "380ab48642bd5ad59f6c3e9fce51413ebc03981c4c4b37917d68104121333e14",
);
assertEquals(corpus.testingHighLimits, false);
assertEquals(corpus.classicEventsEnabled, true);
assertEquals(corpus.failures, []);
assertEquals(corpus.casesPerProtocol, 260);
assertEquals(corpus.cases.length, 520);
assertEquals(corpus.caseNames, creationMatrixCases.map((cell) => cell.name));
assertEquals(new Set(corpus.caseNames).size, 260);
for (const protocol of [28, 29]) {
  assertEquals(
    corpus.cases.filter((row) => row.protocol === protocol).map((row) =>
      row.name
    ),
    corpus.caseNames,
  );
}
const protocol = Number(
  Deno.env.get("COLIBRI_ACCOUNT_CREATION_PROTOCOL") ?? "29",
);
assert(protocol === 28 || protocol === 29);
const cases = corpus.cases.filter((row) => row.protocol === protocol);
assertEquals(cases.length, 260);

describe("public account creation matches all extended actual-Core observations", () => {
  for (const row of cases) {
    it(`P${protocol} ${row.name}`, async () => {
      await compareCreationCoreObservation(row);
    });
  }
});
