/** Keep the normal test report and the in-memory reports separate. */
export function reportOptions(args: string[], suffix: string): string[] {
  return args.map((arg, index) => {
    if (
      !arg.startsWith("--junit-path=") && args[index - 1] !== "--junit-path"
    ) {
      return arg;
    }
    return arg.replace(/(\.xml)?$/, "." + suffix + ".xml");
  });
}

/** Append the profiles in each group. Only the original tests clean the directory. */
export function workspacePlan(suite: string, args: string[]): string[][] {
  const coverage = args.find((arg) => arg.startsWith("--coverage=")) ??
    "--coverage=coverage";
  const options = [
    coverage,
    "--coverage-raw-data-only",
    ...args.filter((arg) =>
      arg !== coverage && arg !== "--coverage-raw-data-only" &&
      arg !== "--clean"
    ),
  ];
  const commands = [
    [
      "test",
      "-A",
      "--parallel",
      "--clean",
      "--ignore=_*/",
      ...(suite === "integration" ? ["--ignore=**/*.unit.test.ts"] : []),
      ...options,
    ],
    ["task", "test:env", "--with-builds", ...options],
  ];
  if (suite === "all") {
    commands.push([
      "task",
      "test:env:tooling",
      ...reportOptions(options, "ledger-tooling"),
    ]);
  }
  if (!args.includes("--coverage-raw-data-only")) {
    commands.push(["coverage", coverage.slice("--coverage=".length)]);
  }
  return commands;
}

/** Preserve failed originals while still running the local clients and build verifier. */
export async function executePlan(
  commands: string[][],
  run: (args: string[]) => Promise<number>,
): Promise<number> {
  let code = 0;
  for (const args of commands) {
    const result = await run(args);
    if (result !== 0) code = result;
  }
  return code;
}
