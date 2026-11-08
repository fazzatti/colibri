/** Build unpublished, scoped npm artifacts for the Env consumer without downloads. */
import { build } from "jsr:@deno/dnt@0.43.2";
import { dirname, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { prepareSource, root, writeJson } from "../consumers/environment.ts";
import { colibriDependencies, runtimeImports } from "../releases/repository.ts";

const destination = resolve(
  Deno.args[0] ?? "/tmp/colibri-env-results/consumers/artifacts",
);
const source = resolve(destination, "source");
const sdk = "17.2.1";
const conveeArchive = Deno.args[1] ? resolve(Deno.args[1]) : undefined;
const candidateEngines = Deno.args[2] ? resolve(Deno.args[2]) : undefined;
const inventory = await prepareSource(source, sdk);
// Qualify exact candidate bytes through an ordinary private package default,
// without adopting them in the working checkout's distribution artifacts.
const engineOverlays: unknown[] = [];
if (candidateEngines) {
  for (
    const [protocol, stem, target] of [
      [28, "host-28-0-2", "test-ledger-engines/engines"],
      [29, "host-29-0-1", "test-tooling/env/engine/artifacts"],
    ] as const
  ) {
    const directory = resolve(candidateEngines, `artifacts-p${protocol}`);
    const manifest = JSON.parse(
      await Deno.readTextFile(resolve(directory, stem + ".json")),
    );
    const compressed = await Deno.readFile(
      resolve(directory, stem + ".wasm.gz"),
    );
    const raw = new Uint8Array(
      await new Response(
        new Blob([compressed]).stream().pipeThrough(
          new DecompressionStream("gzip"),
        ),
      ).arrayBuffer(),
    );
    const hash = async (bytes: Uint8Array) =>
      Array.from(
        new Uint8Array(
          await crypto.subtle.digest("SHA-256", new Uint8Array(bytes)),
        ),
        (n) => n.toString(16).padStart(2, "0"),
      ).join("");
    const module = await Deno.readTextFile(resolve(directory, stem + ".ts"));
    const encoded = module.match(
      /export const gzipBase64: string =\s*"([A-Za-z0-9+/=]+)";/,
    )?.[1];
    if (
      manifest.protocol !== protocol ||
      manifest.classicTransactions !== "account-creation-v1" ||
      manifest.envelopeAuthPolicy !== "explicit-policy-v1" ||
      manifest.byteLength !== raw.length ||
      manifest.sha256 !== await hash(raw) ||
      manifest.gzipSha256 !== await hash(compressed) ||
      encoded === undefined || atob(encoded) !== Array.from(compressed, (b) =>
          String.fromCharCode(b)).join("")
    ) {
      throw new Error(`INVALID_CANDIDATE_ENGINE_OVERLAY: ${protocol}`);
    }
    for (const extension of ["json", "ts"]) {
      await Deno.copyFile(
        resolve(directory, `${stem}.${extension}`),
        resolve(source, target, `${stem}.${extension}`),
      );
    }
    engineOverlays.push({
      protocol,
      directory,
      target,
      sha256: manifest.sha256,
      gzipSha256: manifest.gzipSha256,
    });
  }
}
const selected = [
  "@colibri/core",
  "@colibri/test-tooling",
  "@colibri/test-ledger-engines",
];
const archives = new Map<string, string>();
const records: unknown[] = [];
await Deno.mkdir(destination, { recursive: true });
// Installs here populate disposable artifact directories from the existing npm
// cache. They cannot download software or alter a global installation.
Deno.env.set("npm_config_offline", "true");
Deno.env.set("npm_config_ignore_scripts", "true");
Deno.env.set("npm_config_audit", "false");
Deno.env.set("npm_config_fund", "false");
for (const name of selected) {
  const pkg = inventory.find((candidate) => candidate.name === name);
  if (!pkg) throw new Error(`ENV_CONSUMER_PACKAGE_MISSING: ${name}`);
  const outDir = resolve(destination, "npm", pkg.root);
  const entries = Object.entries(pkg.exports).filter(([entry]) =>
    name !== "@colibri/test-tooling" ||
    ["./env", "./env/rpc", "./env/rpc/node", "./env/core"].includes(entry)
  );
  if (!entries.length) {
    throw new Error(`ENV_CONSUMER_ENTRYPOINT_MISSING: ${name}`);
  }
  const imports = await runtimeImports(
    resolve(source, pkg.root, name === "@colibri/test-tooling" ? "env" : "."),
  );
  const mappings = {
    ...(imports.has("convee")
      ? {
        convee: {
          name: "@jsr/fifo__convee",
          version: conveeArchive ? `file:${conveeArchive}` : "2.4.1",
        },
      }
      : {}),
    ...Object.fromEntries(
      inventory.filter((candidate) => archives.has(candidate.name)).flatMap((
        candidate,
      ) =>
        Object.entries(candidate.exports).filter(([entry]) =>
          imports.has(`${candidate.name}${entry === "." ? "" : entry.slice(1)}`)
        ).map((
          [entry, path],
        ) => [pathToFileURL(resolve(source, candidate.root, path)).href, {
          name: candidate.name,
          version: `file:${archives.get(candidate.name)}`,
          ...(entry === "." ? {} : { subPath: entry.slice(2) }),
        }])
      ),
    ),
  };
  await Deno.mkdir(outDir, { recursive: true });
  await Deno.writeTextFile(
    resolve(outDir, ".npmrc"),
    "@jsr:registry=https://npm.jsr.io\noffline=true\nignore-scripts=true\naudit=false\nfund=false\n",
  );
  await build({
    cwd: source,
    configFile: resolve(source, "deno.json"),
    importMap: resolve(source, "imports.json"),
    entryPoints: entries.map(([entry, path]) => ({
      name: entry,
      path: resolve(source, pkg.root, path),
    })),
    outDir,
    mappings,
    shims: {},
    test: false,
    scriptModule: false,
    polyfills: { importMeta: false },
    compilerOptions: {
      target: "ES2023",
      lib: ["ESNext", "DOM", "DOM.Iterable"],
    },
    package: {
      name,
      version: pkg.version,
      private: true,
      dependencies: { "@stellar/stellar-sdk": sdk },
      devDependencies: { "@types/node": "22.20.2" },
      // A mapped local archive can depend on another freshly built workspace
      // package. Keep those transitive install edges local too; these overrides
      // are removed before packaging the normal dependency contract below.
      overrides: {
        ...Object.fromEntries(
          [...archives].map(([name, archive]) => [name, `file:${archive}`]),
        ),
        ...(conveeArchive
          ? { "@jsr/fifo__convee": `file:${conveeArchive}` }
          : {}),
      },
    },
  });
  const emittedPackage = resolve(outDir, "package.json");
  const emitted = JSON.parse(await Deno.readTextFile(emittedPackage));
  delete emitted.overrides;
  if (emitted.dependencies?.["@jsr/fifo__convee"]) {
    emitted.dependencies["@jsr/fifo__convee"] = "2.4.1";
  }
  const original = JSON.parse(
    await Deno.readTextFile(resolve(source, pkg.root, "deno.json")),
  );
  for (
    const [dependency, range] of Object.entries(colibriDependencies(original))
  ) {
    if (emitted.dependencies?.[dependency]) {
      emitted.dependencies[dependency] = range;
    }
  }
  await writeJson(emittedPackage, emitted);
  const assets: { path: string; sha256: string }[] = [];
  if (name !== "@colibri/core") {
    const sourceAssets = resolve(
      source,
      pkg.root,
      name === "@colibri/test-tooling" ? "env/engine/artifacts" : "engines",
    );
    const entry =
      emitted.exports[name === "@colibri/test-tooling" ? "./env" : "."].import;
    const assetDirectory = name === "@colibri/test-tooling"
      ? "engine/artifacts"
      : "engines";
    const targetAssets = resolve(outDir, dirname(entry), assetDirectory);
    await Deno.mkdir(targetAssets, { recursive: true });
    for await (const asset of Deno.readDir(sourceAssets)) {
      if (!asset.isFile || !/\.(json|txt)$/.test(asset.name)) continue;
      const bytes = await Deno.readFile(resolve(sourceAssets, asset.name));
      await Deno.writeFile(resolve(targetAssets, asset.name), bytes);
      assets.push({
        path: `${dirname(entry)}/${assetDirectory}/${asset.name}`,
        sha256: Array.from(
          new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)),
          (byte) => byte.toString(16).padStart(2, "0"),
        ).join(""),
      });
    }
    for (
      const required of ["third-party-manifest.json", "third-party-notices.txt"]
    ) {
      if (!assets.some((asset) => asset.path.endsWith(`/${required}`))) {
        throw new Error(`ENV_CONSUMER_NOTICE_MISSING: ${name}/${required}`);
      }
    }
  }
  const result = await new Deno.Command("npm", {
    args: ["pack", "--offline", "--ignore-scripts", "--json"],
    cwd: outDir,
    stdout: "piped",
    stderr: "piped",
  }).output();
  if (!result.success) throw new Error(new TextDecoder().decode(result.stderr));
  const [{ filename }] = JSON.parse(new TextDecoder().decode(result.stdout));
  const archive = resolve(destination, filename);
  await Deno.copyFile(resolve(outDir, filename), archive);
  const archiveBytes = await Deno.readFile(archive);
  const archiveSha256 = Array.from(
    new Uint8Array(await crypto.subtle.digest("SHA-256", archiveBytes)),
    (byte) => byte.toString(16).padStart(2, "0"),
  ).join("");
  archives.set(name, archive);
  records.push({
    name,
    version: pkg.version,
    entries: entries.map(([entry]) => entry),
    archive,
    archiveBytes: archiveBytes.byteLength,
    archiveSha256,
    dependencies: emitted.dependencies,
    assets,
  });
}
for (
  const fixture of [
    "smoke.ts",
    "bound-network.ts",
    "account-creation.ts",
    "historical.ts",
    "browser-entry.ts",
    "browser-http.ts",
    "http-smoke.ts",
  ]
) {
  await Deno.copyFile(
    resolve(root, "_tools/env-consumers", fixture),
    resolve(destination, fixture),
  );
}
await Deno.copyFile(
  resolve(root, "_internal/env-engine/fixtures/contract.wasm"),
  resolve(destination, "contract.wasm"),
);
await writeJson(resolve(destination, "manifest.json"), {
  testedAt: new Date().toISOString(),
  deno: Deno.version,
  sdk,
  convee: "2.4.1",
  conveeArchive,
  engineOverlays,
  generator: "dnt-0.43.2",
  scope:
    "Unpublished scoped artifacts. Test-tooling includes only Env/RPC/native-provider entries; not hosted JSR tarballs or the whole package.",
  packages: records,
});
console.log(`Prepared scoped Env artifacts at ${destination}`);
