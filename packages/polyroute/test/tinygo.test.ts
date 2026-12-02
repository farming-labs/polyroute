import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { GO_REQUESTS_PER_INSTANCE } from "../src/languages/go.js";
import type { WasiHttpRoute } from "../src/runtime/index.js";
import { buildServerEntry, builtWithTinyGo, coreModules } from "./helpers.js";

interface TinyGoEntry {
  go: WasiHttpRoute;
  goPanic: WasiHttpRoute;
  goCounter: WasiHttpRoute;
  goroutine: WasiHttpRoute;
}

let outDir: string;
let serverDir: string;
let routes: TinyGoEntry;

// A TinyGo build is an LLVM compile, so the builds happen here, under the hook
// timeout, and the tests check what came out. `tinygo-none.test.ts` builds
// without a scheduler in a file of its own, so the two run side by side.
beforeAll(async () => {
  outDir = await mkdtemp(path.join(tmpdir(), "polyroute-tinygo-"));
  serverDir = path.join(outDir, "server");
  const built = await buildServerEntry("tinygo-entry.ts", serverDir, undefined, {
    experimental: { tinygo: true },
  });
  routes = (await import(pathToFileURL(built.file).href)) as TinyGoEntry;
});

afterAll(async () => {
  await rm(outDir, { recursive: true, force: true });
});

describe("experimental.tinygo", () => {
  it("builds every Go route with TinyGo, from the same sources and go.mod as Go", async () => {
    const routesBuilt = await coreModules(serverDir);
    expect(routesBuilt.size).toBe(4);
    for (const modules of routesBuilt.values()) {
      expect(builtWithTinyGo(modules)).toBe(true);
      // componentize-go's echo route is about 7 MB.
      expect(modules.reduce((total, module) => total + module.byteLength, 0)).toBeLessThan(
        3_000_000,
      );
    }
  });

  it("serves the path, query, headers, and a second package file as Go does", async () => {
    const response = await routes.go.fetch(
      new Request("http://localhost/api/go?name=farm", { headers: { "x-greeting": "selam" } }),
    );
    expect(response.status).toBe(200);
    expect(response.headers.get("x-served-by")).toBe("go");
    expect(await response.text()).toBe(
      "method=GET\npath=/api/go?name=farm\ngreeting=selam\nhello from a second file in the package\nbody=\n",
    );
  });

  it("passes a long body through and back", async () => {
    const payload = "0123456789abcdef".repeat(5000);
    const response = await routes.go.fetch(
      new Request("http://localhost/api/go", { method: "POST", body: payload }),
    );
    expect(response.status).toBe(201);
    expect((await response.text()).endsWith(`body=${payload}\n`)).toBe(true);
  });

  it("answers HEAD with the length of the body net/http doesn't send", async () => {
    const response = await routes.go.fetch(
      new Request("http://localhost/api/go?serve", { method: "HEAD" }),
    );
    expect(response.status).toBe(200);
    expect(response.headers.get("content-length")).toBe("11");
    expect(await response.text()).toBe("");
  });

  it("runs goroutines with the default scheduler", async () => {
    const response = await routes.goroutine.fetch(new Request("http://localhost/"));
    expect(await response.text()).toBe("from a goroutine");
  });

  it("turns a panic into ROUTE_TRAPPED", async () => {
    await expect(routes.goPanic.fetch(new Request("http://localhost/"))).rejects.toMatchObject({
      code: "ROUTE_TRAPPED",
    });
  });

  it("keeps state in one instance and replaces it after the Go request limit", async () => {
    const counts: number[] = [];
    for (let index = 0; index <= GO_REQUESTS_PER_INSTANCE; index++) {
      counts.push(
        Number(await (await routes.goCounter.fetch(new Request("http://localhost/"))).text()),
      );
    }
    expect(counts.slice(0, 3)).toEqual([1, 2, 3]);
    expect(counts.at(-2)).toBe(GO_REQUESTS_PER_INSTANCE);
    expect(counts.at(-1)).toBe(1);
  });
});
