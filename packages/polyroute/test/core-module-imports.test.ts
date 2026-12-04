import { readFileSync } from "node:fs";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build, type Plugin } from "vite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { polyroute, type PolyrouteApi } from "../src/index.js";
import { cacheDir, fixturesDir } from "./helpers.js";
import { createRouteProcess } from "./route-process.mjs";

// `experimental.coreModules: "import"` is for Cloudflare Workers, which can't
// read files and refuses to compile WebAssembly from bytes; the bundler that
// packages the server turns each `.wasm?module` import into a precompiled
// `WebAssembly.Module`. Node can't load such an import, so the routes run in a
// process that loads it the way Wrangler does and refuses to compile bytes, as
// workerd does.

interface Route {
  fetch(request: Request): Promise<Response>;
}

interface Entry {
  echo: Route;
  counter: Route;
  lazyCrate: Route;
}

const CORE_MODULE_IMPORT =
  /^import ([\w$]+) from "(\.\/polyroute\/[0-9a-f]{32}\/[^"]+\.wasm)\?module";$/gm;

async function buildEntry(outDir: string, plugin: Plugin): Promise<void> {
  await build({
    root: fixturesDir,
    configFile: false,
    logLevel: "silent",
    cacheDir,
    plugins: [plugin],
    build: {
      ssr: "core-module-imports-entry.ts",
      outDir,
      emptyOutDir: true,
      minify: false,
      rolldownOptions: {
        output: { entryFileNames: "server.js", chunkFileNames: "chunks/[name]-[hash].js" },
      },
    },
  });
}

/** Every file under `dir`, relative to it, with forward slashes. */
async function filesUnder(dir: string): Promise<string[]> {
  return (await readdir(dir, { recursive: true, withFileTypes: true }))
    .filter((entry) => entry.isFile())
    .map((entry) => path.relative(dir, path.join(entry.parentPath, entry.name)))
    .map((file) => file.split(path.sep).join("/"))
    .sort();
}

let outDir: string;
const server = createRouteProcess({
  preload: fileURLToPath(new URL("./wasm-module-imports.mjs", import.meta.url)),
});
let routes: Entry;

beforeAll(async () => {
  outDir = await mkdtemp(path.join(tmpdir(), "polyroute-core-module-imports-"));
  await buildEntry(outDir, polyroute({ experimental: { coreModules: "import" } }));
  routes = (await server.load(path.join(outDir, "server.js"))) as Entry;
});

afterAll(async () => {
  await server.close();
  await rm(outDir, { recursive: true, force: true });
});

describe('experimental.coreModules: "import"', () => {
  it("imports each core module from the file it writes next to the importing chunk", async () => {
    // Imports by the directory of the chunks that make them.
    const imports = new Map<string, Set<string>>();
    for (const file of (await filesUnder(outDir)).filter((name) => name.endsWith(".js"))) {
      const code = await readFile(path.join(outDir, file), "utf8");
      // Nothing read from a file, and no inlined base64 module.
      expect(code).not.toMatch(/new URL\("\.\/polyroute\//);
      expect(code).not.toMatch(/"[A-Za-z0-9+/]{4096,}={0,2}"/);
      const dir = path.posix.dirname(file);
      for (const [, , relative] of code.matchAll(CORE_MODULE_IMPORT)) {
        imports.set(dir, (imports.get(dir) ?? new Set()).add(relative!));
      }
    }
    // The entry's own routes, and the lazily loaded route in `chunks/`.
    expect([...imports.keys()].sort()).toEqual([".", "chunks"]);
    for (const [dir, imported] of imports) {
      const written = (await filesUnder(path.join(outDir, dir, "polyroute"))).map(
        (relative) => `./polyroute/${relative}`,
      );
      expect(written).toEqual([...imported].sort());
      for (const relative of written) {
        expect(WebAssembly.validate(readFileSync(path.join(outDir, dir, relative)))).toBe(true);
      }
    }
  });

  it("serves requests with the imported modules, without compiling WebAssembly from bytes", async () => {
    const response = await routes.echo.fetch(new Request("http://localhost/hello?name=workers"));
    expect(response.status).toBe(200);
    expect(await response.text()).toContain("path=/hello?name=workers\n");
  });

  it("starts a new instance from the same modules after one traps", async () => {
    const count = async (pathname = "/") =>
      Number(await (await routes.counter.fetch(new Request(`http://localhost${pathname}`))).text());
    expect(await count()).toBe(1);
    expect(await count()).toBe(2);
    await expect(routes.counter.fetch(new Request("http://localhost/panic"))).rejects.toMatchObject(
      { code: "ROUTE_TRAPPED" },
    );
    expect(await count()).toBe(1);
  });

  it("serves a route from a lazily loaded chunk with the modules next to that chunk", async () => {
    const response = await routes.lazyCrate.fetch(new Request("http://localhost/"));
    expect(await response.text()).toBe("hello from a crate with its own Cargo.toml");
  });
});

describe("plugin.api.setCoreModules", () => {
  it("switches a plugin to imports before a build, as a framework building for Workers does", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "polyroute-core-module-api-"));
    try {
      const plugin = polyroute();
      (plugin.api as PolyrouteApi).setCoreModules("import");
      await buildEntry(dir, plugin);
      const code = await readFile(path.join(dir, "server.js"), "utf8");
      expect([...code.matchAll(CORE_MODULE_IMPORT)].length).toBeGreaterThan(0);
      expect(code).not.toMatch(/new URL\("\.\/polyroute\//);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it.each([
    [{ experimental: { runtime: "wasmtime" } } as const, 'experimental.runtime: "wasmtime"'],
    [{ experimental: { workers: true } } as const, "`experimental.workers` starts worker threads"],
  ])("rejects imports for a plugin with %j", (options, message) => {
    const plugin = polyroute(options);
    expect(() => (plugin.api as PolyrouteApi).setCoreModules("import")).toThrow(
      expect.objectContaining({
        code: "INVALID_OPTIONS",
        message: expect.stringContaining(message),
      }),
    );
  });
});

describe("experimental.coreModules options", () => {
  it.each([
    [{ coreModules: "inline" }, '`experimental.coreModules` must be "file" or "import"'],
    [{ coreModules: "import", runtime: "wasmtime" }, 'experimental.runtime: "wasmtime"'],
    [{ coreModules: "import", workers: true }, "`experimental.workers` starts worker threads"],
  ])("rejects %j", (experimental, message) => {
    expect(() => polyroute({ experimental } as never)).toThrow(
      expect.objectContaining({
        code: "INVALID_OPTIONS",
        message: expect.stringContaining(message),
      }),
    );
  });

  it('accepts "file", the default', () => {
    expect(() => polyroute({ experimental: { coreModules: "file" } })).not.toThrow();
  });
});
