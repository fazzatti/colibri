/** Execute installed artifacts with the selected real Node/TypeScript/browser runtime. */
import { checkNodeRecorder } from "../recorder/node-consumer.ts";
import {
  consumerFiles,
  installedFixture,
  ledgerExample,
  ledgerExamples,
  portableLedgerExamples,
} from "./fixtures.ts";
import { checkGeneratedBindings } from "./generated-bindings.ts";
import { resolve } from "node:path";
import { command, playwrightVersion, writeJson } from "./environment.ts";

export async function runArtifacts(
  artifacts: string,
  browsers = false,
  declarations = false,
): Promise<void> {
  const manifest = JSON.parse(
    await Deno.readTextFile(resolve(artifacts, "manifest.json")),
  );
  const consumer = await Deno.makeTempDir({
    prefix: "colibri-installed-consumer-",
  });
  try {
    const typescript = Deno.env.get("TYPESCRIPT_VERSION") ?? "5.9.3";
    await writeJson(resolve(consumer, "package.json"), {
      private: true,
      type: "module",
      dependencies: {
        "@jsr/fifo__convee": manifest.convee.split("@").at(-1),
      },
    });
    await Deno.writeTextFile(
      resolve(consumer, ".npmrc"),
      "@jsr:registry=https://npm.jsr.io\n",
    );
    await command("npm", [
      "install",
      "--ignore-scripts",
      "--no-audit",
      "--no-fund",
      ...manifest.packages.map((
        pkg: { archive: string; declarationsArchive: string },
      ) =>
        resolve(artifacts, declarations ? pkg.declarationsArchive : pkg.archive)
      ),
      `@stellar/stellar-sdk@${manifest.sdk}`,
      `typescript@${typescript}`,
      "@types/node@^22.12.0",
      "@types/dockerode@3.3.47",
      "esbuild@0.28.2",
      "react-dom@^19.1.1",
      "@types/react@^19.1.13",
      "@types/react-dom@^19.1.9",
      ...(browsers ? [`playwright@${playwrightVersion}`] : []),
    ], consumer);
    await command("node", ["--version"], consumer);
    await command("npx", ["--no-install", "tsc", "--version"], consumer);
    await command("npm", [
      "ls",
      "@stellar/stellar-sdk",
      "@colibri/core",
      "@jsr/fifo__convee",
    ], consumer);
    for (const file of ledgerExamples) {
      const example = await ledgerExample(file);
      await Deno.writeTextFile(
        resolve(consumer, file),
        installedFixture(example),
      );
    }
    for (const file of consumerFiles) {
      const fixture = await Deno.readTextFile(
        resolve(artifacts, "fixtures", file),
      );
      await Deno.writeTextFile(
        resolve(consumer, file),
        installedFixture(fixture),
      );
    }
    await command("npx", [
      "--no-install",
      "tsc",
      ...consumerFiles,
      ...ledgerExamples,
      "--outDir",
      "out",
      "--module",
      "nodenext",
      "--target",
      "ES2023",
      "--strict",
      "--skipLibCheck",
    ], consumer);
    for (const file of [...consumerFiles, ...ledgerExamples]) {
      await command("node", [`out/${file.replace(/\.ts$/, ".js")}`], consumer);
    }
    if (browsers) {
      await Deno.copyFile(
        resolve(import.meta.dirname!, "browser-ledger.ts"),
        resolve(consumer, "browser-ledger.ts"),
      );
      await Deno.writeTextFile(
        resolve(consumer, "browser-entry.ts"),
        [...consumerFiles, ...portableLedgerExamples, "browser-ledger.ts"].map((
          file,
        ) => `import "./${file}";`).join("\n") +
          "\n(globalThis as unknown as { colibriPassed: boolean }).colibriPassed = true;\n",
      );
      await command("npx", [
        "--no-install",
        "esbuild",
        "browser-entry.ts",
        "--bundle",
        "--platform=browser",
        "--target=es2022",
        "--format=esm",
        "--outfile=browser.js",
      ], consumer);
      await command("npx", [
        "--no-install",
        "playwright",
        "install",
        ...(Deno.build.os === "linux" ? ["--with-deps"] : []),
        "chromium",
        "firefox",
        "webkit",
      ], consumer);
      for (
        const file of [
          "browser.mjs",
          "browser-fixture.mjs",
          "react-browser.mjs",
        ]
      ) {
        await Deno.copyFile(
          resolve(import.meta.dirname!, file),
          resolve(consumer, file),
        );
      }
      await command("node", ["browser.mjs"], consumer);
    }
    if (!browsers) {
      await checkNodeRecorder(consumer);
      const core = manifest.packages.find((pkg: { name: string }) =>
        pkg.name === "@colibri/core"
      );
      await checkGeneratedBindings(
        consumer,
        resolve(
          artifacts,
          declarations ? core.declarationsArchive : core.archive,
        ),
      );
    }
    console.log(
      `Installed ${
        declarations ? "JSR declarations" : "dnt"
      } artifact consumer passed with SDK ${manifest.sdk} / TypeScript ${typescript}${
        browsers ? " / Chromium, Firefox, WebKit" : ""
      }.`,
    );
  } finally {
    await Deno.remove(consumer, { recursive: true });
  }
}

if (import.meta.main) {
  await runArtifacts(
    resolve(Deno.args[0] ?? "_artifacts/consumers"),
    Deno.args.includes("--browsers"),
    Deno.args.includes("--jsr-declarations"),
  );
}
