import { describe, expect, it, vi } from "vitest";
import { Fields, OutgoingResponse, ResponseOutparam } from "./host.js";
import { createWasiHttpHandler, type InstantiateRoute, type RouteInstance } from "./index.js";

// The smallest valid core module: the magic number and version.
const EMPTY_MODULE = Buffer.from([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]).toString(
  "base64",
);

// An instance that answers each request with its own number and how many
// requests it has served, so a test can tell instances apart.
function counting(): { instantiate: InstantiateRoute; started: () => number } {
  let started = 0;
  const instantiate = vi.fn<InstantiateRoute>(async (getCoreModule) => {
    await getCoreModule("route.core.wasm");
    const number = ++started;
    let served = 0;
    const instance: RouteInstance = {
      incomingHandler: {
        handle(_request, responseOut) {
          served++;
          const headers = new Fields();
          headers.append("x-instance", new TextEncoder().encode(`${number}:${served}`));
          ResponseOutparam.set(responseOut, { tag: "ok", val: new OutgoingResponse(headers) });
          return undefined;
        },
      },
    };
    return instance;
  });
  return { instantiate, started: () => started };
}

async function answeredBy(route: { fetch: (request: Request) => Promise<Response> }) {
  return (await route.fetch(new Request("http://localhost/"))).headers.get("x-instance");
}

describe("prepare", () => {
  it("starts the instance the next request uses", async () => {
    const { instantiate, started } = counting();
    const route = createWasiHttpHandler({
      route: "route.rs",
      instantiate,
      coreModules: { "route.core.wasm": EMPTY_MODULE },
    });
    await route.prepare();
    expect(started()).toBe(1);
    expect(await answeredBy(route)).toBe("1:1");
    expect(await answeredBy(route)).toBe("1:2");
    expect(started()).toBe(1);
  });

  it("does nothing when an instance is running or starting", async () => {
    const { instantiate, started } = counting();
    const route = createWasiHttpHandler({
      route: "route.rs",
      instantiate,
      coreModules: { "route.core.wasm": EMPTY_MODULE },
    });
    await Promise.all([route.prepare(), route.prepare()]);
    expect(await answeredBy(route)).toBe("1:1");
    await route.prepare();
    expect(started()).toBe(1);
  });

  it("rejects with the error the next request would get, and doesn't keep it", async () => {
    const { instantiate, started } = counting();
    let fail = true;
    const route = createWasiHttpHandler({
      route: "route.rs",
      instantiate: async (getCoreModule, imports) => {
        if (fail) throw new Error("no memory left");
        return instantiate(getCoreModule, imports);
      },
      coreModules: { "route.core.wasm": EMPTY_MODULE },
    });
    await expect(route.prepare()).rejects.toMatchObject({
      code: "ROUTE_INSTANTIATION_FAILED",
      message: "Route `route.rs` couldn't be instantiated: no memory left",
    });
    fail = false;
    expect(await answeredBy(route)).toBe("1:1");
    expect(started()).toBe(1);
  });

  it("compiles the core modules of a route with an instance per request", async () => {
    const { instantiate, started } = counting();
    const compile = vi.spyOn(WebAssembly, "compile");
    try {
      const route = createWasiHttpHandler({
        route: "route.rs",
        instances: "per-request",
        instantiate,
        coreModules: { "route.core.wasm": EMPTY_MODULE },
      });
      await route.prepare();
      expect(compile).toHaveBeenCalledTimes(1);
      expect(started()).toBe(0);
      expect(await answeredBy(route)).toBe("1:1");
      expect(await answeredBy(route)).toBe("2:1");
      expect(compile).toHaveBeenCalledTimes(1);
    } finally {
      compile.mockRestore();
    }
  });
});
