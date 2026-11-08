// Cooperative teardown wrapper; the original fixture still tests forced termination.
Deno.addSignalListener("SIGTERM", () => Deno.exit(0));
// The child deliberately runs without the workspace import map.
await import(new URL("./curl.ts", import.meta.url).href);
