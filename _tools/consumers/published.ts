/** Validate actual JSR modules and registry-generated npm tarballs after publication. */
import {
  consumerFiles,
  copyConsumerFixtures,
  installedFixture,
  ledgerExample,
  portableLedgerExamples,
} from "./fixtures.ts";
import { resolve } from "node:path";
import { readPackageInventory } from "../package-inventory.ts";
import { git } from "../releases/repository.ts";
import { command, dockerPackages, root, writeJson } from "./environment.ts";

const inventory = await readPackageInventory(root);
const refIndex = Deno.args.indexOf("--versions-from-ref");
if (refIndex !== -1) {
  for (const pkg of inventory) {
    pkg.version = JSON.parse(
      await git(
        root,
        "show",
        `${Deno.args[refIndex + 1]}:${pkg.root}/deno.json`,
      ),
    ).version;
  }
}
const temporary = await Deno.makeTempDir({
  prefix: "colibri-jsr-distribution-",
});
try {
  const config = JSON.parse(
    await Deno.readTextFile(resolve(root, "deno.json")),
  );
  const imports: Record<string, string> = {
    "stellar-sdk": config.imports["stellar-sdk"],
    convee: config.imports.convee,
  };
  for (const pkg of inventory) {
    imports[pkg.name] = `jsr:${pkg.name}@${pkg.version}`;
  }
  await writeJson(resolve(temporary, "deno.json"), {
    imports,
    nodeModulesDir: "auto",
    minimumDependencyAge: {
      age: "P1D",
      exclude: [
        "jsr:@fifo/convee",
        ...inventory.map((pkg) => `jsr:${pkg.name}`),
      ],
    },
    compilerOptions: { skipLibCheck: true },
  });
  await copyConsumerFixtures(temporary);
  // The portable ledger ships as part of Test Tooling. Exercise its actual
  // registry assets in addition to the declaration and candidate package checks.
  const ledger = inventory.find((pkg) => pkg.name === "@colibri/test-tooling")!;
  const examples = Number(ledger.version.split(".")[0]) >= 3
    ? portableLedgerExamples
    : [];
  for (const name of examples) {
    await Deno.writeTextFile(
      resolve(temporary, name),
      await ledgerExample(name),
    );
  }
  const files = [...consumerFiles, ...examples];
  await command(Deno.execPath(), [
    "check",
    "--config",
    "deno.json",
    ...inventory.flatMap((pkg) =>
      Object.keys(pkg.exports).map((entry) =>
        `jsr:${pkg.name}@${pkg.version}${entry === "." ? "" : entry.slice(1)}`
      )
    ),
    ...files,
  ], temporary);
  for (const name of files) {
    await command(
      Deno.execPath(),
      ["run", "-A", "--config", "deno.json", name],
      temporary,
    );
  }

  const npm = resolve(temporary, "npm");
  await Deno.mkdir(npm);
  const npmName = (name: string): string =>
    `@jsr/${name.slice(1).replace("/", "__")}`;
  const dependencies = Object.fromEntries(
    inventory.filter((pkg) =>
      (pkg === ledger && examples.length > 0) || !dockerPackages.has(pkg.name)
    ).map((
      pkg,
    ) => [npmName(pkg.name), pkg.version]),
  );
  dependencies["@jsr/fifo__convee"] = config.imports.convee.split("@").at(-1);
  dependencies["@stellar/stellar-sdk"] = config.imports["stellar-sdk"].replace(
    "npm:@stellar/stellar-sdk@",
    "",
  );
  dependencies.typescript = "5.9.3";
  dependencies["react-dom"] = "^19.1.1";
  dependencies["@types/react"] = "^19.1.13";
  dependencies["@types/react-dom"] = "^19.1.9";
  await writeJson(resolve(npm, "package.json"), {
    private: true,
    type: "module",
    dependencies,
  });
  await Deno.writeTextFile(
    resolve(npm, ".npmrc"),
    "@jsr:registry=https://npm.jsr.io\n",
  );
  await command("npm", [
    "install",
    "--ignore-scripts",
    "--no-audit",
    "--no-fund",
  ], npm);
  const evidenceIndex = Deno.args.indexOf("--evidence");
  const evidence = resolve(
    evidenceIndex === -1
      ? "_artifacts/published"
      : Deno.args[evidenceIndex + 1],
  );
  await Deno.mkdir(evidence, { recursive: true });
  await Deno.copyFile(
    resolve(npm, "package-lock.json"),
    resolve(evidence, "package-lock.json"),
  );
  await writeJson(
    resolve(evidence, "packages.json"),
    await Promise.all(
      Object.keys(dependencies).filter((name) => name.startsWith("@jsr/")).map(
        async (name) => {
          const manifest = JSON.parse(
            await Deno.readTextFile(
              resolve(npm, "node_modules", name, "package.json"),
            ),
          );
          return {
            name,
            version: manifest.version,
            revision: manifest._jsr_revision,
          };
        },
      ),
    ),
  );
  const npmAliases = Object.fromEntries(
    inventory.map((pkg) => [pkg.name, npmName(pkg.name)]),
  );
  for (const name of files) {
    const source = await Deno.readTextFile(resolve(temporary, name));
    await Deno.writeTextFile(
      resolve(npm, name),
      installedFixture(source, npmAliases),
    );
  }
  await command("npx", [
    "--no-install",
    "tsc",
    ...files,
    "--outDir",
    "out",
    "--module",
    "nodenext",
    "--target",
    "ES2023",
    "--strict",
    "--skipLibCheck",
  ], npm);
  for (
    const name of files.map((name) => name.replace(/\.ts$/, ".js"))
  ) {
    await command("node", [`out/${name}`], npm);
  }
  await command("npm", [
    "ls",
    "@jsr/colibri__core",
    "@stellar/stellar-sdk",
    "@jsr/fifo__convee",
  ], npm);
  console.log(
    `Actual JSR distribution passed: ${
      inventory.map((pkg) => `${pkg.name}@${pkg.version}`).join(", ")
    }`,
  );
} finally {
  await Deno.remove(temporary, { recursive: true });
}
