import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { writeFileAtomically } from "./rename.js";

// A file of its own, so failing `rm` doesn't reach the other rename tests.
vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return { ...actual, rm: vi.fn(actual.rm) };
});

it("reports the rename's error when it can't remove its temporary file", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "polyroute-rename-cleanup-"));
  try {
    // A directory at the target refuses the rename on every platform.
    const file = path.join(directory, "entry.json");
    await mkdir(file);
    vi.mocked(rm).mockRejectedValueOnce(Object.assign(new Error("EBUSY: rm"), { code: "EBUSY" }));
    await expect(writeFileAtomically(file, "{}")).rejects.toMatchObject({
      code: expect.stringMatching(/^(EISDIR|EPERM|EEXIST|ENOTEMPTY)$/),
    });
    expect(vi.mocked(rm)).toHaveBeenCalledTimes(1);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
