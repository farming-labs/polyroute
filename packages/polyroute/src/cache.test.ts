import { mkdtemp, readdir, rm, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { pruneCache, useCacheEntry } from "./cache.js";

let dir: string;

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "polyroute-cache-"));
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

/** Writes a `size`-byte entry last used `minutesAgo` minutes ago. */
async function entry(name: string, size: number, minutesAgo: number): Promise<string> {
  const file = path.join(dir, name);
  await writeFile(file, Buffer.alloc(size));
  const used = new Date(Date.now() - minutesAgo * 60_000);
  await utimes(file, used, used);
  return file;
}

async function names(): Promise<string[]> {
  return (await readdir(dir)).sort();
}

describe("pruneCache", () => {
  it("removes the least recently used entries until the rest fit", async () => {
    await entry("a.json", 100, 30);
    await entry("b.json", 100, 20);
    await entry("c.json", 100, 10);
    await entry("d.json", 100, 0);
    await pruneCache(dir, ".json", 250);
    expect(await names()).toEqual(["c.json", "d.json"]);
  });

  it("leaves a cache that fits as it is", async () => {
    await entry("a.json", 100, 30);
    await entry("b.json", 100, 20);
    await pruneCache(dir, ".json", 200);
    expect(await names()).toEqual(["a.json", "b.json"]);
  });

  it("keeps the entry each route uses in this process, however old", async () => {
    const used = await entry("a.json", 100, 30);
    await entry("b.json", 100, 20);
    await entry("c.json", 100, 10);
    await useCacheEntry(used, "app/api/a/route.rs");
    // Using it makes it the newest entry, so age it again.
    const old = new Date(Date.now() - 60 * 60_000);
    await utimes(used, old, old);
    await pruneCache(dir, ".json", 200);
    expect(await names()).toEqual(["a.json", "c.json"]);
  });

  it("lets go of a route's entry once the route uses another", async () => {
    const before = await entry("a.json", 100, 30);
    const after = await entry("b.json", 100, 20);
    await useCacheEntry(before, "app/api/edited/route.py");
    await useCacheEntry(after, "app/api/edited/route.py");
    const old = new Date(Date.now() - 60 * 60_000);
    await utimes(before, old, old);
    await utimes(after, old, old);
    await pruneCache(dir, ".json", 100);
    expect(await names()).toEqual(["b.json"]);
  });

  it("only counts and removes entries with the cache's extension", async () => {
    await entry("a.json", 100, 30);
    await entry("a.json.8b0f.tmp", 1000, 40);
    await entry("notes.txt", 1000, 50);
    await entry("b.json", 100, 0);
    await pruneCache(dir, ".json", 100);
    expect(await names()).toEqual(["a.json.8b0f.tmp", "b.json", "notes.txt"]);
  });

  it("does nothing for a cache directory that doesn't exist", async () => {
    await expect(pruneCache(path.join(dir, "missing"), ".json", 0)).resolves.toBeUndefined();
  });
});

describe("useCacheEntry", () => {
  it("makes the entry the most recently used", async () => {
    const file = await entry("a.json", 1, 60);
    const before = (await stat(file)).mtimeMs;
    await useCacheEntry(file, "app/api/a/route.rs");
    expect((await stat(file)).mtimeMs).toBeGreaterThan(before + 59 * 60_000);
  });

  it("doesn't throw for an entry another process removed", async () => {
    await expect(
      useCacheEntry(path.join(dir, "gone.json"), "app/api/gone/route.rs"),
    ).resolves.toBeUndefined();
  });
});
