import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { WasiHttpRoute } from "../src/runtime/index.js";
import { buildServerEntry } from "./helpers.js";
import { createRouteProcess } from "./route-process.mjs";

interface Answer {
  requests: number;
  heap: number;
  bytes: number;
  intact: boolean;
}

// The stock Go bindings pin every buffer the host fills and never unpin it, so
// each request's body stays on the heap until the instance is replaced.
// polyroute builds against a runtime that holds those buffers only while a
// binding is in progress (ADR 0029). A buffer the route still uses must stay
// intact after it's released.
describe.each(["jco", "wasmtime"] as const)("Go host buffers in %s", (runtime) => {
  const server = createRouteProcess();
  let output: string;
  let route: WasiHttpRoute;

  beforeAll(async () => {
    output = await mkdtemp(path.join(tmpdir(), "polyroute-go-buffers-"));
    const entry = await buildServerEntry("go-buffers-entry.ts", output, undefined, {
      experimental: { runtime },
    });
    route = ((await server.load(entry.file)) as { go: WasiHttpRoute }).go;
  });

  afterAll(async () => {
    await server.close();
    await rm(output, { recursive: true, force: true });
  });

  it("frees each request's buffers and keeps the ones the route still uses", async () => {
    const answers: Answer[] = [];
    for (let request = 0; request < 128; request++) {
      const body = new Uint8Array(64 * 1024);
      for (let index = 0; index < body.length; index++) body[index] = (index * 7 + request) % 251;
      const response = await route.fetch(
        new Request("http://localhost/", {
          method: "POST",
          headers: { "x-request": `request-${request}` },
          body,
        }),
      );
      expect(response.status).toBe(200);
      answers.push((await response.json()) as Answer);
    }
    // One instance served every request, so the heap below is one instance's.
    expect(answers.map((answer) => answer.requests)).toEqual(answers.map((_, index) => index + 1));
    expect(answers.every((answer) => answer.bytes === 64 * 1024)).toBe(true);
    expect(answers.every((answer) => answer.intact)).toBe(true);
    // Pinning keeps at least 64 KiB a request, about 6 MiB over these 96.
    const growth = answers[127]!.heap - answers[31]!.heap;
    expect(growth, answers.map((answer) => answer.heap).join(" ")).toBeLessThan(512 * 1024);
  });
});
