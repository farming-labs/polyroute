import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { WasiHttpRoute } from "../src/runtime/index.js";
import { buildServerEntry } from "./helpers.js";
import { createRouteProcess } from "./route-process.mjs";

// polyroute builds Go routes against a copy of the SDK whose resources cancel
// their cleanups when they give up a handle. A resource that's never dropped
// leaks its handle, and one dropped twice traps.
describe.each(["jco", "wasmtime"] as const)("Go resource ownership in %s", (runtime) => {
  const server = createRouteProcess();
  let output: string;
  let route: WasiHttpRoute;

  beforeAll(async () => {
    output = await mkdtemp(path.join(tmpdir(), "polyroute-go-resources-"));
    const entry = await buildServerEntry("go-resources-entry.ts", output, undefined, {
      experimental: { runtime },
    });
    route = ((await server.load(entry.file)) as { go: WasiHttpRoute }).go;
  });

  afterAll(async () => {
    await server.close();
    await rm(output, { recursive: true, force: true });
  });

  it.each(["forget", "drop", "restore", "transfer", "transfer-forget", "borrow"])(
    "drops each resource exactly once when the route does %s",
    async (op) => {
      const handles: number[] = [];
      for (let request = 0; request < 40; request++) {
        const response = await route.fetch(new Request(`http://localhost/?op=${op}`));
        expect(response.status).toBe(200);
        handles.push(Number(await response.text()));
      }
      expect(handles.every(Number.isInteger)).toBe(true);
      // Freed handles are reused in a repeating order, so the answers cycle
      // through the same small numbers. Leaking even one resource a request
      // pushes the later answers up; leaking all of them reaches 2,560.
      const first = Math.max(...handles.slice(0, 20));
      const last = Math.max(...handles.slice(20));
      expect(last - first, handles.join(" ")).toBeLessThan(8);
      expect(last).toBeLessThan(256);
    },
  );
});
