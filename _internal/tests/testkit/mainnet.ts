/** Live history comes from Testkit. Recorded Mainnet entries supply the historical range. */
export const { mainnetArchiveTestConfig, mainnetArchiveTestRpc } =
  Deno.args.includes("--testkit")
    ? await import("./archive.ts")
    : await import("../mainnet-archive-config.ts");
