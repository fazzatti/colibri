import fs from "node:fs/promises";
import { join } from "node:path";
import * as ERROR from "@/env/core/error.ts";
import type { CoreExecutableManifest } from "@/env/core/types.ts";
import { digest } from "@/env/core/validation.ts";

/** Verified bytes kept detached from mutable caller-owned library paths. @internal */
export interface NativeLibraryBytes {
  name: string;
  bytes: Uint8Array;
}

/** Read the complete pinned dependency set before any native process starts. @internal */
export async function readLibraries(
  manifest: CoreExecutableManifest,
  directory: string,
): Promise<NativeLibraryBytes[]> {
  const libraries: NativeLibraryBytes[] = [];
  let total = 0;
  for (const library of manifest.libraries ?? []) {
    try {
      const path = join(directory, library.name);
      const stat = await fs.stat(path);
      if (!stat.isFile() || stat.size > 64 * 1024 * 1024 - total) {
        throw new ERROR.EXECUTABLE_MISMATCH(
          "Native companion libraries exceed 64 MiB or are not regular files.",
        );
      }
      const bytes = await fs.readFile(path);
      total += bytes.length;
      if (
        bytes.length !== stat.size || total > 64 * 1024 * 1024 ||
        digest(bytes) !== library.sha256
      ) {
        throw new ERROR.EXECUTABLE_MISMATCH(
          "Library bytes do not match their pinned identity.",
        );
      }
      libraries.push({ name: library.name, bytes });
    } catch (cause) {
      throw new ERROR.EXECUTABLE_MISMATCH(
        `Cannot verify native library ${library.name}; nothing was executed.`,
        cause,
      );
    }
  }
  return libraries;
}

/** Materialize verified dependencies in a new private executable bundle. @internal */
export async function writeLibraries(
  directory: string,
  libraries: readonly NativeLibraryBytes[],
): Promise<void> {
  if (!libraries.length) return;
  await fs.mkdir(join(directory, "lib"), { mode: 0o700 });
  for (const library of libraries) {
    await fs.writeFile(join(directory, "lib", library.name), library.bytes, {
      mode: 0o600,
      flag: "wx",
    });
  }
}

/** Private loader paths apply only to owned children, never the global environment. @internal */
export function libraryEnvironment(
  manifest: CoreExecutableManifest,
  directory: string,
): Record<string, string> {
  if (!manifest.libraries?.length) return {};
  return {
    [manifest.platform === "linux" ? "LD_LIBRARY_PATH" : "DYLD_LIBRARY_PATH"]:
      join(directory, "lib"),
  };
}
