import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { WasiHttpRoute } from "../src/runtime/index.js";
import type { WorkerPoolRoute } from "../src/runtime/workers.js";
import { buildServerEntry, builtWithTinyGo, coreModules } from "./helpers.js";

interface NoneEntry {
  body: WasiHttpRoute;
}

let outDir: string;
let serverDir: string;
let none: NoneEntry;
let worker: WorkerPoolRoute | undefined;
let workerDir: string;
let goroutineFailure: unknown;

// See `tinygo.test.ts`: the builds happen here, under the hook timeout.
beforeAll(async () => {
  outDir = await mkdtemp(path.join(tmpdir(), "polyroute-tinygo-none-"));
  serverDir = path.join(outDir, "server");
  const options = { experimental: { tinygo: { scheduler: "none" as const } } };
  const built = await buildServerEntry("tinygo-none-entry.ts", serverDir, undefined, options);
  none = (await import(pathToFileURL(built.file).href)) as NoneEntry;
  workerDir = path.join(outDir, "worker");
  const workerBuild = await buildServerEntry("tinygo-none-entry.ts", workerDir, undefined, {
    experimental: { ...options.experimental, workers: { threads: 1 } },
  });
  worker = ((await import(pathToFileURL(workerBuild.file).href)) as { body: WorkerPoolRoute }).body;
  goroutineFailure = await buildServerEntry(
    "tinygo-goroutine-entry.ts",
    path.join(outDir, "goroutine"),
    undefined,
    options,
  ).then(
    () => new Error("The build succeeded."),
    (error: unknown) => error,
  );
});

afterAll(async () => {
  await worker?.close();
  await rm(outDir, { recursive: true, force: true });
});

describe('experimental.tinygo with `scheduler: "none"`', () => {
  it("builds and serves a route that reads its body", async () => {
    const [modules] = (await coreModules(serverDir)).values();
    expect(builtWithTinyGo(modules!)).toBe(true);
    const response = await none.body.fetch(
      new Request("http://localhost/", { method: "POST", body: "hello from js" }),
    );
    expect(response.status).toBe(200);
    expect(response.headers.get("x-method")).toBe("POST");
    expect(await response.text()).toBe("hello from js");
  });

  it("serves a TinyGo route from a worker in the production build", async () => {
    const routes = await coreModules(path.join(workerDir, "assets"));
    expect(routes.size).toBe(1);
    for (const modules of routes.values()) {
      expect(modules.length).toBeGreaterThan(0);
      expect(builtWithTinyGo(modules)).toBe(true);
    }
    const response = await worker!.fetch(
      new Request("http://localhost/", { method: "POST", body: "hello from the worker" }),
    );
    expect(response.status).toBe(200);
    expect(response.headers.get("x-method")).toBe("POST");
    expect(await response.text()).toBe("hello from the worker");
  });

  it("fails the build of a route that starts a goroutine, and says which option to remove", () => {
    // Vite reports a plugin's error with the plugin's code as `pluginCode`.
    expect(goroutineFailure).toMatchObject({
      errors: [
        expect.objectContaining({
          pluginCode: "BUILD_FAILED",
          message: expect.stringContaining(
            'starts a goroutine, which `scheduler: "none"` doesn\'t allow. Remove `scheduler: "none"` from `experimental.tinygo`.',
          ),
        }),
      ],
    });
  });
});
