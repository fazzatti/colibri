// Controlled subprocess fixture. No Docker, network, keys or ledger operations.
const bytes = await new Response(Deno.stdin.readable).arrayBuffer();
const request = JSON.parse(new TextDecoder().decode(bytes));
if (request.params?.holdProcess === true) {
  await new Promise(() => setInterval(() => {}, 1000));
}
await Deno.stdout.write(new TextEncoder().encode(
  JSON.stringify({
    jsonrpc: "2.0",
    id: request.id,
    result: { exactRequest: new TextDecoder().decode(bytes) },
  }) + "\n200",
));
