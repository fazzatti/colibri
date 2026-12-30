/** Keep standard workspace runs paired. Use test:file for explicitly selected files. */
import { checkClientSuites } from "./inventory.ts";
import { executePlan, workspacePlan } from "./commands.ts";

const [suite, ...args] = Deno.args;
await checkClientSuites();
Deno.exitCode = await executePlan(
  workspacePlan(suite, args),
  async (command) => {
    const status = await new Deno.Command(Deno.execPath(), {
      args: command,
      stdin: "inherit",
      stdout: "inherit",
      stderr: "inherit",
    }).spawn().status;
    return status.code;
  },
);
