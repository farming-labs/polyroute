import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { RUNTIMES } from "../src/plugin.js";
import type { WasiHttpRoute } from "../src/runtime/index.js";
import { buildRoute, buildServerEntry } from "./helpers.js";
import { createRouteProcess } from "./route-process.mjs";

interface BloodEntry {
  echo: WasiHttpRoute;
  pack: WasiHttpRoute;
  respond: WasiHttpRoute;
  trap: WasiHttpRoute;
}

function send(route: WasiHttpRoute, target: string, init?: RequestInit): Promise<Response> {
  return route.fetch(new Request(`http://localhost${target}`, init));
}

describe.each(RUNTIMES)("a Blood route in %s", (runtime) => {
  // Windows can't delete machine code a process has mapped, so the routes run in
  // one that exits before the build is removed.
  const server = createRouteProcess();
  let outDir: string;
  let routes: BloodEntry;

  beforeAll(async () => {
    outDir = await mkdtemp(path.join(tmpdir(), "polyroute-blood-"));
    const built = await buildServerEntry("blood-entry.ts", outDir, undefined, {
      experimental: { runtime },
    });
    routes = (await server.load(built.file)) as BloodEntry;
  });

  afterAll(async () => {
    await server.close();
    await rm(outDir, { recursive: true, force: true });
  });

  it("reads the method, URL, headers, and body, across its files", async () => {
    const response = await send(routes.echo, "/api/echo?p=1&q=caf%C3%A9+%26+more", {
      method: "POST",
      headers: { "x-test": "one", "x-latin": "caf\u00e9" },
      body: "h\u00e9llo",
    });
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("text/plain;charset=UTF-8");
    expect(await response.text()).toBe(
      [
        "method=POST",
        "path=/api/echo",
        "q=caf\u00e9 & more",
        "x-test=one",
        "header x-latin: caf\u00e9",
        "header x-test: one",
        "length=6",
        "body=h\u00e9llo",
        "hello from another file",
        "",
      ].join("\n"),
    );
  });

  it("gets the name of a method wasi:http has no case for", async () => {
    const response = await send(routes.echo, "/", { method: "QUERY", body: "q" });
    expect(await response.text()).toContain("method=other QUERY\n");
  });

  it.each([
    ["/", "(none)"],
    ["/?q", ""],
    ["/?q=", ""],
    ["/?q=1&q=2", "1"],
    ["/?a=q=3&q=4=5", "4=5"],
    ["/?%71=6", "6"],
    ["/?q=%zz", "(none)"],
  ])("reads the query of %s", async (target, value) => {
    expect(await (await send(routes.echo, target)).text()).toContain(`\nq=${value}\n`);
  });

  it("reads and sends bodies larger than one stream call carries", async () => {
    const body = new Uint8Array(1_000_003).map((_, index) => (index * 31) % 251);
    const response = await send(routes.respond, "/bytes", { method: "POST", body });
    expect(Buffer.from(await response.arrayBuffer()).equals(Buffer.from(body))).toBe(true);
  });

  it("sends JSON, statuses, repeated headers, and empty bodies", async () => {
    const json = await send(routes.respond, "/json");
    expect(json.status).toBe(201);
    expect(json.headers.get("content-type")).toBe("application/json");
    expect(await json.json()).toEqual({ message: "h\u00e9llo", count: 2 });

    const empty = await send(routes.respond, "/empty");
    expect(empty.status).toBe(204);
    expect(empty.body).toBeNull();

    const headers = await send(routes.respond, "/headers");
    expect(headers.headers.getSetCookie()).toEqual(["a=1", "b=2"]);
    expect(headers.headers.get("x-latin")).toBe("caf\u00e9");
    expect((await send(routes.respond, "/nope")).status).toBe(404);
  });

  it("names a header the host refuses", async () => {
    await expect(send(routes.respond, "/forbidden")).rejects.toMatchObject({
      code: "ROUTE_ERROR",
      message: expect.stringContaining("can't send the header connection: routes can't set it"),
    });
    await expect(send(routes.respond, "/invalid")).rejects.toMatchObject({
      code: "ROUTE_ERROR",
      message: expect.stringContaining("the header x-bad: its name or value isn't valid"),
    });
    // The instance is still good.
    expect((await send(routes.respond, "/json")).status).toBe(201);
  });

  it("starts a new instance after a trap", async () => {
    expect(await (await send(routes.trap, "/?at=2")).text()).toBe("3");
    await expect(send(routes.trap, "/?at=3")).rejects.toMatchObject({ code: "ROUTE_TRAPPED" });
    expect(await (await send(routes.trap, "/?at=0")).text()).toBe("1");
  });

  it("builds with its own package.blood, namespace, and subdirectories", async () => {
    expect(await (await send(routes.pack, "/?name=Farm.js")).text()).toBe("hello Farm.js");
  });
});

describe("a Blood route in this process", () => {
  let outDir: string;
  let routes: BloodEntry;

  beforeAll(async () => {
    outDir = await mkdtemp(path.join(tmpdir(), "polyroute-blood-"));
    const built = await buildServerEntry("blood-entry.ts", outDir);
    routes = (await import(pathToFileURL(built.file).href)) as BloodEntry;
  });

  afterAll(async () => {
    await rm(outDir, { recursive: true, force: true });
  });

  it("writes its log lines to the console", async () => {
    const info = vi.spyOn(console, "log").mockImplementation(() => {});
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    await send(routes.echo, "/log");
    expect(info.mock.calls).toEqual([["to stdout"]]);
    expect(error.mock.calls).toEqual([["to stderr"]]);
    vi.restoreAllMocks();
  });

  it("keeps its memory flat over many requests", async () => {
    // A leak of one 64 KiB body a request would pass wasm32's 4 GiB well before the end.
    const body = new Uint8Array(65_536);
    for (let index = 0; index < 70_000; index++) {
      const response = await send(routes.respond, "/bytes", { method: "POST", body });
      if (index % 10_000 === 0) expect((await response.arrayBuffer()).byteLength).toBe(65_536);
    }
  }, 120_000);
});

describe("a Blood route that doesn't build", () => {
  it.each([
    ["missing", "MISSING_HANDLER", "doesn't define a public `handle` function"],
    ["signature", "BUILD_FAILED", "has the wrong signature"],
    ["service", "BUILD_FAILED", "needs `std.sys.Fs`, which polyroute doesn't provide"],
    ["type", "BUILD_FAILED", "blood/errors/type/route.blood:2:29"],
  ])("explains %s", async (fixture, code, message) => {
    await expect(buildRoute(`blood/errors/${fixture}/route.blood`)).rejects.toMatchObject({
      code,
      message: expect.stringContaining(message),
    });
  });

  it("builds one route twice at once", async () => {
    const [first, second] = await Promise.all([
      buildRoute("blood/trap/route.blood"),
      buildRoute("blood/trap/route.blood"),
    ]);
    expect(Buffer.from(first.wasm).equals(Buffer.from(second.wasm))).toBe(true);
  });
});
