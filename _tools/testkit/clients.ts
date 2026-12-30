/** Run the ordinary client suites against the published Testkit Wasm. */
import { reportOptions } from "./commands.ts";
import { checkClientSuites, clients as paths } from "./inventory.ts";

await checkClientSuites();

const withBuilds = Deno.args.includes("--with-builds");
const buildsOnly = Deno.args.includes("--builds-only");
const options = Deno.args.filter((arg) =>
  arg !== "--with-builds" && arg !== "--builds-only"
);
const clients = paths.filter((p) => !p.startsWith("build-verification/"));
const builds = paths.filter((p) => p.startsWith("build-verification/"));
const root = new URL("../../", import.meta.url);

async function run(files: string[], verifier: boolean) {
  console.log(
    "Running",
    files.length,
    verifier ? "build verifier files with Docker" : "client files",
    "against StellarTestLedger RPC on loopback.",
  );
  const flags = withBuilds
    ? reportOptions(options, verifier ? "ledger-builds" : "ledger-clients")
    : options;
  const result = await new Deno.Command(Deno.execPath(), {
    cwd: root,
    args: [
      "test",
      "--parallel",
      "--no-prompt",
      "--allow-read",
      "--allow-write",
      "--allow-env",
      "--allow-sys",
      // The real OCI verifier follows registry redirects and connects to pinned IPs.
      verifier ? "--allow-net" : "--allow-net=127.0.0.1",
      ...flags.filter((flag) =>
        !(withBuilds && verifier && flag === "--clean")
      ),
      ...files,
      "--",
      "--testkit",
    ],
    env: { DENO_JOBS: verifier ? "1" : Deno.env.get("DENO_JOBS") ?? "3" },
    stdout: "inherit",
    stderr: "inherit",
  }).spawn().status;
  if (!result.success) Deno.exitCode = result.code;
}
if (!buildsOnly) await run(clients, false);
if (withBuilds || buildsOnly) await run(builds, true);
