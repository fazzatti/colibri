import { Buffer } from "node:buffer";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { artifact, build, download, type Release, unpack } from "./release.ts";

export function trusted(value: Release): Release {
  for (const hash of [value.checksum, value.commit, value.wasm]) {
    if (typeof hash !== "string" || !/^[a-f0-9]{64}$/.test(hash)) {
      throw new Error("Missing or invalid Testkit release pin");
    }
  }
  return value;
}

export async function emit(
  dir: string,
  out: string,
  files: Record<string, string | Uint8Array>,
  check: boolean,
): Promise<void> {
  const names = Object.keys(files).sort();
  if (
    names.join(",") !==
      "LICENSE,README.md,THIRD_PARTY.txt,abi.ts,stellar-test-ledger.wasm"
  ) {
    throw new Error("Unexpected generated artifact set");
  }
  const stage = join(dir, "generated");
  await Deno.mkdir(stage);
  for (const name of names) {
    const file = files[name];
    const bytes = typeof file === "string"
      ? new TextEncoder().encode(file)
      : file;
    await Deno.writeFile(join(stage, name), bytes, {
      createNew: true,
    });
  }
  const formatter = await new Deno.Command(Deno.execPath(), {
    args: [
      "fmt",
      "--no-config",
      join(stage, "abi.ts"),
      join(stage, "README.md"),
    ],
    stderr: "inherit",
  }).output();
  if (!formatter.success) {
    throw new Error("Could not format generated Testkit sources");
  }
  if (!check) await Deno.mkdir(out, { recursive: true });
  for (const name of names) {
    const expected = await Deno.readFile(join(stage, name));
    const dest = join(out, name);
    if (check) {
      if (!Buffer.from(expected).equals(await Deno.readFile(dest))) {
        throw new Error("Regenerate Testkit asset " + name);
      }
    } else {
      await Deno.writeFile(dest, expected);
    }
  }
  const actual = [];
  for await (const file of Deno.readDir(out)) {
    if (!file.isFile) {
      throw new Error("Expected a regular file in the generated assets");
    }
    actual.push(file.name);
  }
  if (names.join() !== actual.sort().join()) {
    throw new Error("Unexpected files in the generated assets");
  }
}

if (import.meta.main) {
  if (
    Deno.args.length > 1 || Deno.args.length === 1 && Deno.args[0] !== "--check"
  ) {
    throw new Error("Usage: deno task build:env [--check]");
  }
  const root = dirname(fileURLToPath(import.meta.url));
  const lock: Release = trusted(
    JSON.parse(await Deno.readTextFile(join(root, "testkit-release.json"))),
  );
  const check = Deno.args[0] === "--check";
  const out = resolve(root, "../../test-tooling/env/generated");
  const tmp = await Deno.makeTempDir({ prefix: "colibri-testkit-" });
  try {
    const raw = await download(lock);
    const source = await unpack(tmp, lock, raw);
    const compiler = await build(tmp, source);
    console.log(compiler);
    const files = await artifact(tmp, source, lock);
    await emit(tmp, out, files, check);
    console.log(
      check
        ? "Verified generated Testkit assets"
        : "Wrote generated Testkit assets",
      lock.commit,
    );
  } finally {
    await Deno.remove(tmp, { recursive: true });
  }
}
