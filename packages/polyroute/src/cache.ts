import { readdir, rm, stat, utimes } from "node:fs/promises";
import path from "node:path";

/**
 * The most bytes polyroute keeps in each cache it keys by content hash: the
 * transpiled routes, and wasmtime's machine code. Each change to a route adds
 * an entry, and componentize-py doesn't build the same Python route twice, so
 * without a limit every build of a Python route adds about 26 MB.
 */
export const CACHE_LIMIT_BYTES = 512 * 1024 * 1024;

// The entry each route last used in this process, by cache directory and
// route. Pruning leaves them for the builds that use them. A route rebuilt in
// dev replaces its entry, so the one before it can go.
const inUse = new Map<string, string>();

/**
 * Marks the entry `route` now uses. This process won't prune it until the
 * route uses another, and other processes prune it after every entry used
 * less recently.
 */
export async function useCacheEntry(file: string, route: string): Promise<void> {
  inUse.set(`${path.dirname(file)}\0${route}`, file);
  const now = new Date();
  // Best effort. Windows can refuse while another process holds the file, and
  // the entry is then only older than it should be.
  await utimes(file, now, now).catch(() => {});
}

/**
 * Removes the least recently used entries ending in `extension` from `dir`
 * until the rest fit in `limit`. A file another process is still writing ends
 * in `.tmp`, so it's left alone. An entry that can't be removed, for example
 * one another process holds open on Windows, is left for a later prune, and
 * pruning never fails a build.
 */
export async function pruneCache(
  dir: string,
  extension: string,
  limit = CACHE_LIMIT_BYTES,
): Promise<void> {
  const names = await readdir(dir).catch(() => [] as string[]);
  const entries = await Promise.all(
    names
      .filter((name) => name.endsWith(extension))
      .map(async (name) => {
        const file = path.join(dir, name);
        const stats = await stat(file).catch(() => undefined);
        return stats?.isFile() ? { file, size: stats.size, used: stats.mtimeMs } : undefined;
      }),
  );
  const kept = new Set(inUse.values());
  const files = entries.filter((entry) => entry !== undefined).sort((a, b) => a.used - b.used);
  let total = files.reduce((sum, entry) => sum + entry.size, 0);
  for (const entry of files) {
    if (total <= limit) break;
    if (kept.has(entry.file)) continue;
    try {
      await rm(entry.file, { force: true });
      total -= entry.size;
    } catch {
      // Left for a later prune.
    }
  }
}
