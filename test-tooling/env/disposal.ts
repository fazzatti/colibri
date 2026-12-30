// esbuild falls back to the global symbol registry when lowering `using`
// for browsers without native explicit resource management. Keep the fallback
// local to the ledger. Never patch the host page's Symbol constructor.
export function disposalKey(
  native: typeof Symbol.dispose | undefined,
): typeof Symbol.dispose {
  return native ?? Symbol.for("Symbol.dispose") as typeof Symbol.dispose;
}

export const dispose: typeof Symbol.dispose = disposalKey(Symbol.dispose);
