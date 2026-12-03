import { constants } from "node:fs";
import { mkdir, mkdtemp, open, readFile, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { writeCacheDirectory } from "./languages/go-sdk.js";
import { renameUntil, robustRename } from "./rename.js";

const windows = process.platform === "win32";
// libuv's UV_FS_O_EXLOCK, which Node doesn't name: open the file without
// sharing it, the way antivirus holds a file it's scanning.
const EXCLUSIVE = 0x10000000;
const HELD = /^(EPERM|EACCES|EBUSY)$/;
let directory: string;

beforeEach(async () => {
  directory = await mkdtemp(path.join(tmpdir(), "polyroute-rename-"));
});

afterEach(async () => {
  await rm(directory, { recursive: true });
});

function failure(code: string): NodeJS.ErrnoException {
  return Object.assign(new Error(`${code}: rename`), { code });
}

it("retries while the rename fails the way a held handle makes it fail", async () => {
  const attempt = vi
    .fn<(from: string, to: string) => Promise<void>>()
    .mockRejectedValueOnce(failure("EPERM"))
    .mockRejectedValueOnce(failure("EACCES"))
    .mockRejectedValueOnce(failure("EBUSY"))
    .mockResolvedValueOnce(undefined);
  const to = path.join(directory, "entry.json");
  await renameUntil(`${to}.tmp`, to, 10_000, attempt);
  expect(attempt).toHaveBeenCalledTimes(4);
  expect(attempt).toHaveBeenLastCalledWith(`${to}.tmp`, to);
});

it("fails at once with an error a held handle doesn't cause", async () => {
  for (const error of [failure("ENOENT"), failure("EXDEV"), new Error("no code")]) {
    const attempt = vi.fn().mockRejectedValue(error);
    await expect(renameUntil("from", path.join(directory, "to"), 10_000, attempt)).rejects.toBe(
      error,
    );
    expect(attempt).toHaveBeenCalledTimes(1);
  }
});

it("fails with the error once the timeout passes", async () => {
  const error = failure("EBUSY");
  const attempt = vi.fn().mockRejectedValue(error);
  await expect(renameUntil("from", path.join(directory, "to"), 200, attempt)).rejects.toBe(error);
  expect(attempt.mock.calls.length).toBeGreaterThan(1);
});

it("fails at once when a directory is already at the target", async () => {
  const to = path.join(directory, "entry");
  await mkdir(to);
  const error = failure("EPERM");
  const attempt = vi.fn().mockRejectedValue(error);
  await expect(renameUntil(`${to}.staging`, to, 10_000, attempt)).rejects.toBe(error);
  expect(attempt).toHaveBeenCalledTimes(1);
});

it.runIf(windows)("renames a file once another handle lets go of it", async () => {
  const from = path.join(directory, "entry.json.tmp");
  const to = path.join(directory, "entry.json");
  await writeFile(from, "{}");
  const handle = await open(from, constants.O_RDONLY | EXCLUSIVE);
  // The control: a plain rename is refused while the handle is open.
  await expect(rename(from, to)).rejects.toMatchObject({ code: expect.stringMatching(HELD) });
  const closed = sleep(300).then(() => handle.close());
  await robustRename(from, to);
  await closed;
  expect(await readFile(to, "utf8")).toBe("{}");
});

it.runIf(windows)("moves a cache directory into place once a file in it is let go", async () => {
  const dir = path.join(directory, "entry");
  let closed: Promise<void> | undefined;
  await writeCacheDirectory(dir, async (staging) => {
    const file = path.join(staging, "module.wasm");
    await writeFile(file, "bytes");
    const handle = await open(file, constants.O_RDONLY | EXCLUSIVE);
    // The control: a plain rename of the directory is refused meanwhile.
    await expect(rename(staging, `${staging}.moved`)).rejects.toMatchObject({
      code: expect.stringMatching(HELD),
    });
    closed = sleep(300).then(() => handle.close());
  });
  await closed;
  expect(await readFile(path.join(dir, "module.wasm"), "utf8")).toBe("bytes");
});
