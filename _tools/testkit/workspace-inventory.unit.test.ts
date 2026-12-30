import { assertEquals, assertStringIncludes } from "@std/assert";
import { describe, it } from "@std/testing/bdd";
import { fileURLToPath } from "node:url";
import { join } from "node:path";

const command = fileURLToPath(
  new URL("../package-inventory.ts", import.meta.url),
);

async function inventory(...args: string[]) {
  const result = await new Deno.Command(Deno.execPath(), {
    args: [
      "run",
      "--no-prompt",
      "--allow-read",
      "--allow-run=deno",
      command,
      ...args,
    ],
  }).output();
  return {
    code: result.code,
    output: new TextDecoder().decode(result.stdout) +
      new TextDecoder().decode(result.stderr),
  };
}

describe("Testkit workspace inventory", () => {
  it("rejects an unknown validation mode before reading any package", async () => {
    const result = await inventory("invalid");
    assertEquals(result.code, 1);
    assertStringIncludes(result.output, "Expected check or doc");
  });

  it("checks every declared export once, catches invalid packages and propagates a compiler failure", async () => {
    const root = await Deno.makeTempDir({
      prefix: "colibri-testkit-inventory-",
    });
    try {
      const pkg = join(root, "ledger");
      await Deno.mkdir(pkg);
      const base = { name: "@example/ledger", version: "1.0.0" };
      const manifest = (options: object) =>
        Deno.writeTextFile(
          join(pkg, "deno.json"),
          JSON.stringify({ ...base, ...options }),
        );
      await Deno.writeTextFile(
        join(root, "deno.json"),
        JSON.stringify({ workspace: ["./ledger"] }),
      );
      for (
        const [exports, message] of [
          [{}, "Incomplete published package manifest"],
          ["../deno.json", "Export escapes package"],
        ] as const
      ) {
        await manifest({ exports });
        const error = await inventory("check", root);
        assertEquals(error.code, 1);
        assertStringIncludes(error.output, message);
      }
      await manifest({
        exports: {
          ".": "./mod.ts",
          "./direct": "./mod.ts",
          "./server": "./server.ts",
        },
      });
      await Deno.writeTextFile(
        join(pkg, "mod.ts"),
        "/** Current sequence. */\nexport const sequence: number = 10;\n",
      );
      const server = join(pkg, "server.ts");
      await Deno.writeTextFile(
        server,
        '/** RPC endpoint. */\nexport const rpcUrl: string = "http://127.0.0.1";\n',
      );
      for (const mode of ["check", "doc"]) {
        const result = await inventory(mode, root);
        assertEquals(result.code, 0, result.output);
        assertStringIncludes(
          result.output,
          "Checking 2 declared package entrypoints (" + mode + ")",
        );
      }
      await Deno.writeTextFile(server, "export const rpcUrl: string = 3;\n");
      const failed = await inventory("check", root);
      assertEquals(failed.code, 1);
      assertStringIncludes(failed.output, "TS2322");
    } finally {
      await Deno.remove(root, { recursive: true });
    }
  });
});
