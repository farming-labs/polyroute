import { mkdtemp, readdir, rm, stat, utimes } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { buildRustRoute } from "../src/languages/rust.js";
import { transpileRoute } from "../src/transpile.js";
import { cacheDir, fixturesDir, writeOldCacheEntry } from "./helpers.js";

const label = "echo/route.rs";
let wasm: Uint8Array;
let routeCache: string;

beforeAll(async () => {
  ({ wasm } = await buildRustRoute({
    routeFile: path.join(fixturesDir, label),
    label,
    cacheDir: path.join(cacheDir, "polyroute"),
  }));
  routeCache = await mkdtemp(path.join(tmpdir(), "polyroute-transpile-cache-"));
});

afterAll(async () => {
  await rm(routeCache, { recursive: true, force: true });
});

it("removes the least recently used transpiled routes once the cache passes its limit", async () => {
  const old = path.join(routeCache, "transpiled", "0".repeat(32) + ".json");
  await writeOldCacheEntry(old);
  const { key } = await transpileRoute(wasm, label, routeCache, "");
  expect(await readdir(path.dirname(old))).toEqual([`${key}.json`]);
});

it("marks a transpiled route as used each time a build reads it", async () => {
  const { key } = await transpileRoute(wasm, label, routeCache, "");
  const file = path.join(routeCache, "transpiled", `${key}.json`);
  const day = new Date(Date.now() - 86_400_000);
  await utimes(file, day, day);
  await transpileRoute(wasm, label, routeCache, "");
  expect((await stat(file)).mtimeMs).toBeGreaterThan(day.getTime() + 3_600_000);
});
