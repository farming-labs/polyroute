import { execFileSync } from "node:child_process";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, expect, it } from "vitest";
import { buildGoRoute } from "../src/languages/go.js";

// TinyGo keeps its cache in Go's os.UserCacheDir(), which reads this variable.
// Pointing it at an empty directory gives TinyGo the cache of a machine that
// has never run it. Go's own directories are pinned first, since they default
// to the same place on Linux and Windows and to $HOME on macOS.
const CACHE_HOME =
  process.platform === "win32"
    ? "LOCALAPPDATA"
    : process.platform === "darwin"
      ? "HOME"
      : "XDG_CACHE_HOME";
const GO_DIRECTORIES = ["GOPATH", "GOMODCACHE", "GOCACHE", "GOENV"];
const fixtures = fileURLToPath(new URL("fixtures", import.meta.url));
let cacheHome: string;
let saved: Record<string, string | undefined>;

beforeAll(async () => {
  cacheHome = await mkdtemp(path.join(tmpdir(), "polyroute-tinygo-cache-"));
  const pinned = execFileSync("go", ["env", ...GO_DIRECTORIES], { encoding: "utf8" }).split(
    /\r?\n/,
  );
  saved = Object.fromEntries([CACHE_HOME, ...GO_DIRECTORIES].map((key) => [key, process.env[key]]));
  GO_DIRECTORIES.forEach((key, index) => {
    process.env[key] = pinned[index];
  });
  process.env[CACHE_HOME] = cacheHome;
});

afterAll(async () => {
  for (const [key, value] of Object.entries(saved ?? {})) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  if (cacheHome !== undefined) await rm(cacheHome, { recursive: true, force: true });
});

it("takes TinyGo's wasi-libc lock on a machine's first TinyGo build", async () => {
  const tinygoCache = execFileSync("tinygo", ["env", "GOCACHE"], { encoding: "utf8" }).trim();
  expect(tinygoCache.startsWith(cacheHome)).toBe(true);

  await buildGoRoute({
    routeFile: path.join(fixtures, "go", "body", "route.go"),
    label: "go/body/route.go",
    cacheDir: path.join(cacheHome, "polyroute"),
    tinygo: { scheduler: "asyncify" },
  });

  // TinyGo creates the lock file when it takes the lock, so a build in another
  // process waits for this one's wasi-libc instead of building its own.
  const locks = (await readdir(tinygoCache)).filter(
    (name) => name.startsWith("wasi-libc-") && name.endsWith(".lock"),
  );
  expect(locks).toHaveLength(1);
}, 300_000);
