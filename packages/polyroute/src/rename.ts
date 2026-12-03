import { randomUUID } from "node:crypto";
import { rename, rm, stat, writeFile } from "node:fs/promises";
import { setTimeout as sleep } from "node:timers/promises";

// Windows refuses to rename a file, or a directory holding one, while another
// process has it open without sharing delete access. Antivirus opens a file
// that was just written that way until its scan ends, so a cache write on a
// fresh machine can fail with EPERM, EACCES, or EBUSY. graceful-fs, VS Code,
// and Next.js retry those codes for up to a minute.
const HELD_CODES = new Set(["EPERM", "EACCES", "EBUSY"]);
const WINDOWS_TIMEOUT_MS = 60_000;

/**
 * Writes `file` through a temporary file of its own, so a reader never sees a
 * partial file. Builds in one process can write the same cache entry at once,
 * for example two routes that are the same component.
 */
export async function writeFileAtomically(file: string, data: string | Uint8Array): Promise<void> {
  const temporary = `${file}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, data);
    await robustRename(temporary, file);
  } catch (error) {
    // Best effort, so the write's or rename's error is the one reported.
    await rm(temporary, { force: true }).catch(() => {});
    throw error;
  }
}

/** `rename`, retried on Windows while another process holds `from` or `to` open. */
export function robustRename(from: string, to: string): Promise<void> {
  return process.platform === "win32"
    ? renameUntil(from, to, WINDOWS_TIMEOUT_MS)
    : rename(from, to);
}

/** Retries `attempt` while it fails with a code another process's handle causes. */
export async function renameUntil(
  from: string,
  to: string,
  timeoutMs: number,
  attempt: (from: string, to: string) => Promise<void> = rename,
): Promise<void> {
  const deadline = performance.now() + timeoutMs;
  for (let delay = 10; ; delay = Math.min(delay + 10, 100)) {
    try {
      return await attempt(from, to);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === undefined || !HELD_CODES.has(code)) throw error;
      if (performance.now() + delay > deadline) throw error;
      // Windows also answers EPERM for a directory that's already at `to`,
      // and waiting won't remove it.
      if (await isDirectory(to)) throw error;
      await sleep(delay);
    }
  }
}

async function isDirectory(file: string): Promise<boolean> {
  try {
    return (await stat(file)).isDirectory();
  } catch {
    return false;
  }
}
