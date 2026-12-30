import { join } from "node:path";
import { digest, packaged } from "./pack.ts";

export interface Release {
  checksum: string;
  commit: string;
  wasm: string;
}

const crate = "stellar-colibri-testkit";
const version = "1.1.0";
const stem = crate + "-" + version;
const toolchain = "1.96.0";
const target = "wasm32-unknown-unknown";
const bindgenVersion = "0.2.131";

async function run(
  cwd: string,
  program: string,
  args: string[],
  env: Record<string, string> = {},
): Promise<string> {
  const p = await new Deno.Command(program, {
    cwd,
    args,
    env,
    stderr: "inherit",
  }).output();
  if (!p.success) throw new Error(program + " exited with status " + p.code);
  return new TextDecoder().decode(p.stdout).trim();
}

export async function download(pin: Release): Promise<Uint8Array<ArrayBuffer>> {
  const response = await fetch(
    "https://static.crates.io/crates/" + crate + "/" + stem + ".crate",
    { redirect: "error" },
  );
  if (!response.ok) {
    throw new Error(
      "Fetching " + stem + " failed (HTTP " + response.status + ")",
    );
  }
  const bytes = new Uint8Array(await response.arrayBuffer());
  if (await digest(bytes) !== pin.checksum) {
    throw new Error("Registry checksum mismatch for " + stem);
  }
  return bytes;
}

export async function unpack(
  tmp: string,
  pin: Release,
  bytes: Uint8Array<ArrayBuffer>,
): Promise<string> {
  if (await digest(bytes) !== pin.checksum) {
    throw new Error("Unexpected Testkit package");
  }
  await Deno.writeFile(join(tmp, stem + ".crate"), bytes);
  await run(tmp, "tar", ["-xzf", stem + ".crate"]);
  const source = join(tmp, stem);
  const manifest = JSON.parse(
    await Deno.readTextFile(join(source, "COLIBRI_PROVENANCE.json")),
  );
  if (
    manifest.schema !== 1 || manifest.name !== crate ||
    manifest.version !== version ||
    manifest.repository !== "https://github.com/fazzatti/colibri-rust" ||
    manifest.distribution !== "committed" ||
    manifest.git.algorithm !== "sha256" ||
    manifest.git.commit !== pin.commit
  ) throw new Error("Invalid Colibri source provenance");
  for (const [name, hash] of Object.entries(manifest.sourceSha256)) {
    const file = join(source, name === "Cargo.toml" ? "Cargo.toml.orig" : name);
    if (await digest(await Deno.readFile(file)) !== hash) {
      throw new Error("Source mismatch in " + name);
    }
  }
  // Keep Rust's relative paths in panic diagnostics identical to the SDK build.
  const member = join(tmp, crate);
  await Deno.rename(source, member);
  await Deno.copyFile(join(member, "Cargo.lock"), join(tmp, "Cargo.lock"));
  await Deno.writeTextFile(
    join(tmp, "Cargo.toml"),
    '[workspace]\nresolver = "3"\nmembers = ["stellar-colibri-testkit"]\nexclude = ["stellar-colibri-1.1.0"]\n',
  );
  return member;
}

export async function build(
  tmp: string,
  source: string,
  channel = toolchain,
): Promise<string> {
  const cargo = ["+" + channel];
  const host = await run(source, "rustc", [...cargo, "-vV"]);
  const sysroot = await run(source, "rustc", [...cargo, "--print", "sysroot"]);
  if (!host.includes("release: " + toolchain + "\n")) {
    throw new Error("Expected rustc " + toolchain);
  }
  if (
    (await run(source, "wasm-bindgen", ["--version"])) !==
      "wasm-bindgen " + bindgenVersion
  ) {
    throw new Error(
      "Install wasm-bindgen-cli " + bindgenVersion + " with --locked",
    );
  }
  const root = Deno.env.get("HOME")!;
  const cargoHome = Deno.env.get("CARGO_HOME") ?? join(root, ".cargo");
  const map = [
    root + "=/home/build",
    tmp + "=/colibri",
    cargoHome + "=/cargo",
    sysroot + "=/rust",
  ];
  const targetDir = join(tmp, "artifacts");
  await run(source, "cargo", [
    ...cargo,
    "rustc",
    "--locked",
    "--lib",
    "--crate-type",
    "cdylib",
    "--release",
    "--target-dir",
    targetDir,
    "--target",
    target,
    "--features",
    "env",
  ], {
    CARGO_PROFILE_RELEASE_LTO: "thin",
    CARGO_PROFILE_RELEASE_OVERFLOW_CHECKS: "true",
    CARGO_INCREMENTAL: "0",
    CARGO_ENCODED_RUSTFLAGS: map.map((m) => "--remap-path-prefix=" + m).join(
      "\x1f",
    ),
  });
  await run(source, "wasm-bindgen", [
    "--target",
    "web",
    "--remove-name-section",
    "--remove-producers-section",
    "--out-name",
    "stellar_colibri_env",
    "--out-dir",
    tmp,
    join(targetDir, target, "release", "stellar_colibri_testkit.wasm"),
  ]);
  return host;
}

export async function artifact(
  tmp: string,
  source: string,
  pin: Release,
): Promise<Record<string, string | Uint8Array>> {
  const files = await packaged(tmp);
  if (await digest(files["stellar-test-ledger.wasm"]) !== pin.wasm) {
    throw new Error("Wasm differs from the pinned release build");
  }
  return {
    ...files,
    "README.md": [
      "# Stellar Test Ledger Wasm",
      "",
      "Colibri generates [stellar-test-ledger.wasm](stellar-test-ledger.wasm) from",
      "[Colibri Rust](https://github.com/fazzatti/colibri-rust/tree/v" +
      version + "/" + crate + "),",
      "using [" + crate + " " + version + "](https://crates.io/crates/" +
      crate + "/" + version + ")",
      "with the `env` feature. The [TypeScript bindings](abi.ts) describe the interface.",
      "",
      "Run `deno task build:env --check` from the TypeScript repository to verify the",
      "[build](https://github.com/fazzatti/colibri/tree/main/_tools/testkit#verify-the-wasm).",
      "Use [a custom build](https://fifo-docs.gitbook.io/colibri/packages/test-tooling/ledger-wasm)",
      "through the `wasm` option. Keep the bundled file and its pins unchanged.",
      "",
      "- Rust " + toolchain + " for `" + target + "` and wasm-bindgen " +
      bindgenVersion,
      "- Rust revision (SHA-256) `" + pin.commit + "`",
      "- Crate SHA-256 `" + pin.checksum + "`",
      "- Wasm SHA-256 `" + pin.wasm + "`",
      "",
      "See the [license](LICENSE) and [third-party notices](THIRD_PARTY.txt).",
      "",
    ].join("\n"),
    "LICENSE": await Deno.readTextFile(join(source, "LICENSE")),
    "THIRD_PARTY.txt": await Deno.readTextFile(
      join(source, "src/env/soroban/invoke/THIRD_PARTY.txt"),
    ),
  };
}
