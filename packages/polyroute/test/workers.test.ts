import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { polyroute } from "../src/index.js";
import { createWorkerPool, type WorkerPoolRoute } from "../src/runtime/workers.js";
import { buildServerEntry, fixturesDir, type BuiltEntry } from "./helpers.js";

interface WorkersEntry {
  echo: WorkerPoolRoute;
  counter: WorkerPoolRoute;
  panic: WorkerPoolRoute;
}

async function count(route: WorkerPoolRoute, pathname = "/"): Promise<number> {
  return Number(await (await route.fetch(new Request(`http://localhost${pathname}`))).text());
}

let outDir: string;
let built: BuiltEntry;
let routes: WorkersEntry;

beforeAll(async () => {
  outDir = await mkdtemp(path.join(tmpdir(), "polyroute-workers-"));
  built = await buildServerEntry("workers-entry.ts", path.join(outDir, "server"), fixturesDir, {
    experimental: {
      workers: { routes: ["echo/route.rs", "counter/route.rs", "panic/route.rs"], threads: 2 },
    },
  });
  routes = (await import(pathToFileURL(built.file).href)) as WorkersEntry;
});

afterAll(async () => {
  await Promise.all(Object.values(routes ?? {}).map((route) => route.close()));
  await rm(outDir, { recursive: true, force: true });
});

describe("worker routes in a production build", () => {
  it("starts each worker route as a pool and leaves its WebAssembly to the worker chunk", async () => {
    expect(built.code).toContain("createWorkerPool({");
    expect(built.code).not.toContain("createWasiHttpHandler({");
    const files = await readdir(path.dirname(built.file), { recursive: true });
    const workerChunks = files.filter((file) => /polyroute-worker-[^/]+\.js$/.test(file));
    expect(workerChunks).toHaveLength(3);
    for (const chunk of workerChunks) {
      const code = await readFile(path.join(path.dirname(built.file), chunk), "utf8");
      expect(code).toContain("serveRouteWorker({");
      // Each worker chunk reads its core modules from files next to it.
      const coreModules = [...code.matchAll(/new URL\("(\.\/polyroute\/[^"]+\.wasm)"/g)];
      expect(coreModules.length).toBeGreaterThan(0);
      for (const [, relative] of coreModules) {
        await expect(
          readFile(path.join(path.dirname(built.file), path.dirname(chunk), relative!)),
        ).resolves.toBeInstanceOf(Buffer);
      }
    }
  });

  it("imports nothing but node: builtins and its own chunks", async () => {
    const files = await readdir(path.dirname(built.file), { recursive: true });
    const specifiers: string[] = [];
    for (const file of files.filter((name) => name.endsWith(".js"))) {
      const code = await readFile(path.join(path.dirname(built.file), file), "utf8");
      // Static imports and re-exports, on one line or several, side-effect
      // imports, and dynamic `import()`, with either quote. Anchored to a
      // statement, since jco's glue mentions imports in its error messages.
      for (const pattern of [
        /^\s*(?:import|export)\b[^;]*?\bfrom\s*(["'])([^"'\n]+)\1/gm,
        /^\s*import\s*(["'])([^"'\n]+)\1/gm,
        /\bimport\s*\(\s*(["'])([^"'\n]+)\1\s*\)/g,
      ]) {
        for (const [, , specifier] of code.matchAll(pattern)) specifiers.push(specifier!);
      }
    }
    expect(specifiers.length).toBeGreaterThan(0);
    for (const specifier of specifiers) expect(specifier).toMatch(/^(node:|\.\.?\/)/);
  });

  it("spreads concurrent requests over its threads, each with its own instance", async () => {
    const counts = await Promise.all(Array.from({ length: 8 }, () => count(routes.counter)));
    expect([...counts].sort((a, b) => a - b)).toEqual([1, 1, 2, 2, 3, 3, 4, 4]);
  });

  it("keeps a thread's instance between requests, so its global state persists", async () => {
    const first = await count(routes.counter);
    expect([await count(routes.counter), await count(routes.counter)]).toEqual([
      first + 1,
      first + 2,
    ]);
  });

  it("serves a GET with the path, query, and request headers", async () => {
    const response = await routes.echo.fetch(
      new Request("http://localhost/api/echo?name=farm", { headers: { "x-greeting": "selam" } }),
    );
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("text/plain; charset=utf-8");
    expect(response.headers.get("x-served-by")).toBe("rust");
    expect(await response.text()).toBe(
      "method=GET\npath=/api/echo?name=farm\ngreeting=selam\nbody=\n",
    );
  });

  it("passes the request body through and returns the route's status", async () => {
    const response = await routes.echo.fetch(
      new Request("http://localhost/api/echo", { method: "POST", body: "hello from js" }),
    );
    expect(response.status).toBe(201);
    expect(await response.text()).toBe(
      "method=POST\npath=/api/echo\ngreeting=none\nbody=hello from js\n",
    );
  });

  it.each([
    ["GET", 204],
    ["HEAD", 200],
    ["HEAD", 205],
  ] as const)("sends no body for a %s %i, as in-process routes do", async (method, status) => {
    const response = await routes.echo.fetch(
      new Request(`http://localhost/api/echo?status=${status}`, { method }),
    );
    expect(response.status).toBe(status);
    expect(response.headers.get("x-served-by")).toBe("rust");
    expect(response.body).toBeNull();
  });

  it("throws the same error for a wasi:http error code", async () => {
    await expect(
      routes.echo.fetch(new Request("http://localhost/api/echo?fail=internal")),
    ).rejects.toMatchObject({
      name: "PolyrouteError",
      code: "ROUTE_ERROR",
      message:
        "Route `echo/route.rs` answered with the wasi:http error `internal-error: fixture route failed on purpose` instead of a response.",
    });
  });

  it("turns a panic into a ROUTE_TRAPPED error that carries the panic message", async () => {
    await expect(
      routes.panic.fetch(new Request("http://localhost/api/panic")),
    ).rejects.toMatchObject({
      name: "PolyrouteError",
      code: "ROUTE_TRAPPED",
      message: expect.stringContaining("fixture route panicked on purpose"),
    });
  });

  it("replaces an instance that trapped, so the thread's next request starts fresh", async () => {
    await count(routes.counter);
    await expect(routes.counter.fetch(new Request("http://localhost/panic"))).rejects.toMatchObject(
      { code: "ROUTE_TRAPPED" },
    );
    expect(await count(routes.counter)).toBe(1);
  });

  it("serves requests after prepare", async () => {
    await routes.echo.prepare();
    const response = await routes.echo.fetch(new Request("http://localhost/prepared"));
    expect(await response.text()).toContain("path=/prepared\n");
  });
});

describe("worker pool", () => {
  const exitWorker = new URL("./fixtures/workers/exit-worker.mjs", import.meta.url);

  it("fails the request a thread was serving when it exits, and starts a new thread after", async () => {
    const pool = createWorkerPool({ route: "exit/route.rs", worker: exitWorker, threads: 1 });
    try {
      await expect(pool.fetch(new Request("http://localhost/exit"))).rejects.toMatchObject({
        name: "PolyrouteError",
        code: "ROUTE_WORKER_FAILED",
        message:
          "Route `exit/route.rs`'s worker thread exited with code 3 while it served this request.",
      });
      const response = await pool.fetch(new Request("http://localhost/"));
      expect(response.headers.get("x-thread")).toBe("alive");
    } finally {
      await pool.close();
    }
  });

  it("refuses requests once closed", async () => {
    const pool = createWorkerPool({ route: "exit/route.rs", worker: exitWorker, threads: 1 });
    await pool.fetch(new Request("http://localhost/"));
    await pool.close();
    await expect(pool.fetch(new Request("http://localhost/"))).rejects.toMatchObject({
      code: "ROUTE_WORKER_FAILED",
      message: "Route `exit/route.rs` was closed.",
    });
  });

  it("closes before a buffered request can start a worker", async () => {
    const pool = createWorkerPool({ route: "exit/route.rs", worker: exitWorker, threads: 1 });
    try {
      const pending = pool.fetch(
        new Request("http://localhost/", { method: "POST", body: "data" }),
      );
      await pool.close();
      await expect(pending).rejects.toMatchObject({
        code: "ROUTE_WORKER_FAILED",
        message: "Route `exit/route.rs` was closed.",
      });
    } finally {
      await pool.close();
    }
  });

  it("fails a request with the reason a thread couldn't start", async () => {
    const missing = new URL("./fixtures/workers/missing-worker.mjs", import.meta.url);
    const pool = createWorkerPool({ route: "missing/route.rs", worker: missing, threads: 1 });
    try {
      await expect(pool.fetch(new Request("http://localhost/"))).rejects.toMatchObject({
        code: "ROUTE_WORKER_FAILED",
        message: expect.stringContaining("Route `missing/route.rs`'s worker thread failed:"),
      });
    } finally {
      await pool.close();
    }
  });

  it.each([0, 1.5, -1])("rejects %s threads", (threads) => {
    expect(() => createWorkerPool({ route: "x/route.rs", worker: exitWorker, threads })).toThrow(
      expect.objectContaining({ code: "INVALID_OPTIONS" }),
    );
  });
});

describe("experimental.workers options", () => {
  it("can't be combined with the wasmtime runtime yet", () => {
    expect(() => polyroute({ experimental: { runtime: "wasmtime", workers: true } })).toThrow(
      expect.objectContaining({
        code: "INVALID_OPTIONS",
        message: expect.stringContaining(
          'can\'t be combined with `experimental.runtime: "wasmtime"`',
        ),
      }),
    );
  });

  it.each([
    [[], "`experimental.workers` must be `true` or an object"],
    [{ threads: 0 }, "`experimental.workers.threads` must be a positive integer, but it's 0."],
    [{ routes: [] }, "`experimental.workers.routes` must list route files"],
    [{ routes: ["app/api/primes"] }, "`experimental.workers.routes` must list route files"],
    [
      { routes: [path.resolve("app/api/primes/route.rs")] },
      "`experimental.workers.routes` must list route files",
    ],
    [
      { routes: ["C:\\app\\api\\primes\\route.rs"] },
      "`experimental.workers.routes` must list route files",
    ],
    [
      { routes: ["C:app\\api\\primes\\route.rs"] },
      "`experimental.workers.routes` must list route files",
    ],
    [
      { routes: ["\\\\server\\share\\app\\api\\primes\\route.rs"] },
      "`experimental.workers.routes` must list route files",
    ],
    ["yes", '`experimental.workers` must be `true` or an object, but it\'s "yes".'],
  ])("rejects %j", (workers, message) => {
    expect(() => polyroute({ experimental: { workers: workers as never } })).toThrow(
      expect.objectContaining({
        code: "INVALID_OPTIONS",
        message: expect.stringContaining(message),
      }),
    );
  });

  it("builds when a listed route exists but this build doesn't load it", async () => {
    // Another build environment may load it, as a framework's might.
    const dir = await mkdtemp(path.join(tmpdir(), "polyroute-workers-unloaded-"));
    try {
      const entry = await buildServerEntry("workers-entry.ts", dir, fixturesDir, {
        experimental: { workers: { routes: ["echo/route.rs", "outbound/route.rs"] } },
      });
      expect(entry.code).toContain("createWorkerPool({");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("fails a build that lists a route file that doesn't exist", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "polyroute-workers-missing-"));
    try {
      await expect(
        buildServerEntry("workers-entry.ts", dir, fixturesDir, {
          experimental: { workers: { routes: ["app/api/echo/route.rs"] } },
        }),
      ).rejects.toThrow(
        "`experimental.workers.routes` lists `app/api/echo/route.rs`, but there's no such file under Vite's `root`",
      );
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("fails a build that lists a directory named like a route file", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "polyroute-workers-directory-"));
    try {
      await mkdir(path.join(root, "api/route.rs"), { recursive: true });
      await writeFile(path.join(root, "entry.ts"), "export {};\n");
      await expect(
        buildServerEntry("entry.ts", path.join(root, "out"), root, {
          experimental: { workers: { routes: ["api/route.rs"] } },
        }),
      ).rejects.toThrow(
        "`experimental.workers.routes` lists `api/route.rs`, but there's no such file",
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
