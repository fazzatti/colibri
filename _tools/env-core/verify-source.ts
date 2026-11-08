/** Read-only identity and toolchain preflight. It never fetches or installs. */
const lock = JSON.parse(
  await Deno.readTextFile(new URL("./source-lock.json", import.meta.url)),
) as { commit: string; tag: string; submodules: Record<string, string> };

const required = [
  "git",
  "clang++",
  "autoconf",
  "automake",
  "pkg-config",
  "bison",
  "flex",
  "make",
  "cargo",
  "rustc",
];
const source = Deno.args[0];
const checks: { name: string; ok: boolean; detail: string }[] = [];

async function command(
  binary: string,
  args: string[],
  cwd?: string,
): Promise<{ ok: boolean; output: string }> {
  try {
    const result = await new Deno.Command(binary, {
      args,
      cwd,
      stdout: "piped",
      stderr: "piped",
    }).output();
    return {
      ok: result.success,
      output: new TextDecoder().decode(
        result.success ? result.stdout : result.stderr,
      ).trimEnd(),
    };
  } catch (error) {
    return {
      ok: false,
      output: error instanceof Error ? error.message : String(error),
    };
  }
}

for (const tool of required) {
  const result = await command(tool, ["--version"]);
  checks.push({
    name: `tool:${tool}`,
    ok: result.ok,
    detail: result.output.split("\n")[0],
  });
}
if (source) {
  const head = await command("git", ["rev-parse", "HEAD"], source);
  checks.push({
    name: "source-commit",
    ok: head.ok && head.output === lock.commit,
    detail: head.output,
  });
  const status = await command("git", [
    "status",
    "--porcelain",
    "--untracked-files=normal",
    "--ignore-submodules=none",
  ], source);
  checks.push({
    name: "source-clean",
    ok: status.ok && status.output.length === 0,
    detail: status.output,
  });
  for (const [path, expected] of Object.entries(lock.submodules)) {
    const submodule = await command(
      "git",
      ["rev-parse", "HEAD"],
      `${source}/${path}`,
    );
    checks.push({
      name: path,
      ok: submodule.ok && submodule.output === expected,
      detail: submodule.output,
    });
  }
  const nested = await command(
    "git",
    ["submodule", "status", "--recursive"],
    source,
  );
  checks.push({
    name: "nested-submodules",
    ok: nested.ok &&
      nested.output.split("\n").every((line) => line.startsWith(" ")),
    detail: nested.output,
  });
} else {
  checks.push({
    name: "source-checkout",
    ok: false,
    detail:
      "Supply an existing isolated checkout path at the source-lock commit. No clone or submodule operation is performed automatically.",
  });
}

console.log(
  JSON.stringify(
    {
      sourceLock: lock.commit,
      sourceVersion: lock.tag,
      checks,
      ready: checks.every((item) => item.ok),
    },
    null,
    2,
  ),
);
if (!checks.every((item) => item.ok)) Deno.exitCode = 1;
