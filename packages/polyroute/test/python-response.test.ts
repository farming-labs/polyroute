import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { WasiHttpRoute } from "../src/runtime/index.js";
import { buildServerEntry } from "./helpers.js";
import { createRouteProcess } from "./route-process.mjs";

const expectedBody = '{"text":"\\u2603","numbers":[1,1.25,true,null]}';

// Whether a route's instances are replaced depends on the componentize-py that
// built it. Each build here reports the version it's testing, so both cases run
// whichever componentize-py is installed.
const toolchain = vi.hoisted(() => ({ version: undefined as string | undefined }));
vi.mock("../src/languages/process.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/languages/process.js")>();
  return {
    ...actual,
    runTool: (...[command, args, options]: Parameters<typeof actual.runTool>) =>
      command === "componentize-py" && args[0] === "--version" && toolchain.version !== undefined
        ? Promise.resolve({ exitCode: 0, stdout: toolchain.version, stderr: "" })
        : actual.runTool(command, args, options),
  };
});

async function buildAs(
  version: string,
  outDir: string,
  options: Parameters<typeof buildServerEntry>[3],
): Promise<Awaited<ReturnType<typeof buildServerEntry>>> {
  toolchain.version = `componentize-py ${version}\n`;
  try {
    return await buildServerEntry("python-response-entry.ts", outDir, undefined, options);
  } finally {
    toolchain.version = undefined;
  }
}

async function mebibytesServed(route: WasiHttpRoute, count: number): Promise<number[]> {
  const served: number[] = [];
  for (let index = 0; index < count; index++) {
    const response = await route.fetch(new Request("http://localhost/?case=mebibyte"));
    expect((await response.arrayBuffer()).byteLength).toBe(1 << 20);
    served.push(Number(response.headers.get("x-served")));
  }
  return served;
}

describe.each([
  { runtime: "jco", instances: "reuse" },
  { runtime: "jco", instances: "per-request" },
  { runtime: "wasmtime", instances: "reuse" },
  { runtime: "wasmtime", instances: "per-request" },
] as const)("$runtime Python responses ($instances)", ({ runtime, instances }) => {
  const server = createRouteProcess();
  let outDir: string;
  let route: WasiHttpRoute;

  beforeAll(async () => {
    outDir = await mkdtemp(path.join(tmpdir(), "polyroute-python-response-"));
    const built = await buildAs("0.25.1", path.join(outDir, "server"), {
      experimental: { runtime },
      instances,
    });
    const routes = (await server.load(built.file)) as { python: WasiHttpRoute };
    route = routes.python;
  });

  afterAll(async () => {
    await server.close();
    if (outDir !== undefined) await rm(outDir, { recursive: true, force: true });
  });

  const request = (testCase = "default") =>
    route.fetch(new Request(`http://localhost/?case=${testCase}`));

  it.each([
    ["default", 200],
    ["created", 201],
    ["subclass", 200],
  ] as const)("preserves %s status and compact JSON bytes", async (testCase, status) => {
    const response = await request(testCase);
    expect(response.status).toBe(status);
    expect(response.headers.get("content-type")).toBe("application/json");
    expect(await response.text()).toBe(expectedBody);
  });

  it("preserves custom content types and both forms of iterable headers", async () => {
    const mapping = await request("mapping");
    expect(mapping.headers.get("content-type")).toBe("custom/test");
    expect(mapping.headers.get("x-probe")).toBe("one");
    const cookies = await request("cookies");
    expect(cookies.headers.getSetCookie()).toEqual(["a=1", "b=2"]);
    const generator = await request("generator");
    expect(generator.headers.get("x-0")).toBe("0");
    expect(generator.headers.get("x-1")).toBe("1");
  });

  // A TypeScript route's `new Response(string)` sends the same type.
  it("types a str body as UTF-8 text unless the route sets a type", async () => {
    const text = await request("text");
    expect(text.headers.get("content-type")).toBe("text/plain;charset=UTF-8");
    expect(await text.text()).toBe("snow \u2603");
    const html = await request("html");
    expect(html.headers.get("content-type")).toBe("text/html");
    const bytes = await request("binary");
    expect(bytes.headers.has("content-type")).toBe(false);
  });

  it.each(["cycle", "object"])("encodes again after a %s JSON error", async (testCase) => {
    expect(await (await request(testCase)).json()).toEqual({ recovered: true });
    expect(await (await request()).text()).toBe(expectedBody);
  });

  it.each(["float", "negative", "huge", "string"])(
    "rejects a %s status and serves the next request",
    async (testCase) => {
      await expect(request(testCase)).rejects.toMatchObject({ code: "ROUTE_TRAPPED" });
      expect(await (await request()).text()).toBe(expectedBody);
    },
  );

  it("refuses a status a Response can't have and serves the next request", async () => {
    await expect(request("unassigned")).rejects.toMatchObject({
      code: "ROUTE_INVALID_RESPONSE",
      message: expect.stringContaining("status 700"),
    });
    expect(await (await request()).text()).toBe(expectedBody);
  });

  it("keeps JSON encoding state separate across queued requests", async () => {
    const responses = await Promise.all(Array.from({ length: 12 }, () => request()));
    expect(await Promise.all(responses.map((response) => response.text()))).toEqual(
      Array.from({ length: 12 }, () => expectedBody),
    );
  });

  it("preserves request metadata and Latin-1 headers", async () => {
    const url = "https://example.test/a%20b?case=request&q=one&q=two&blank=";
    const response = await route.fetch(
      new Request(url, {
        headers: [
          ["x-probe", "one"],
          ["x-probe", "two"],
          ["x-latin", "café"],
        ],
      }),
    );
    expect(await response.json()).toEqual({
      method: "GET",
      url,
      path: "/a%20b",
      query: { case: "request", q: "one", blank: "" },
      headers: { "x-probe": "one, two", "x-latin": "café" },
    });
    expect((await request("latin1")).headers.get("x-probe")).toBe("café");
  });

  it("looks up request headers in any case and keeps a query's first value", async () => {
    const response = await route.fetch(
      new Request("http://localhost/?case=lookup&q=one&q=two", { headers: { "x-probe": "yes" } }),
    );
    expect(await response.json()).toEqual({
      get: "yes",
      item: "yes",
      in: true,
      missing: "none",
      q: "one",
    });
  });

  it.each([0, 1, 4095, 4096, 4097, 65535, 65536, 65537, 1048576])(
    "preserves a %i-byte binary request and response",
    async (size) => {
      const body = Uint8Array.from({ length: size }, (_, index) => index % 256);
      const response = await route.fetch(
        new Request("http://localhost/body", { method: "POST", body }),
      );
      expect(response.headers.get("x-method")).toBe("POST");
      expect(new Uint8Array(await response.arrayBuffer())).toEqual(body);
    },
  );

  it("keeps retained request data owned by its handler", async () => {
    for (let index = 0; index < 4; index++) {
      const response = await route.fetch(
        new Request(`http://localhost/?case=retain&index=${index}`, {
          method: "POST",
          body: `owned request ${index}`,
        }),
      );
      const retainedIndex = instances === "reuse" ? 0 : index;
      expect(await response.text()).toBe(`owned request ${retainedIndex}`);
      expect(response.headers.get("x-url")).toBe(
        `http://localhost/?case=retain&index=${retainedIndex}`,
      );
    }
  });

  it("replaces an instance componentize-py 0.25 built once it has sent 32 MiB", async () => {
    // componentize-py 0.25 leaks every body a route sends, so a reused instance
    // is replaced before its memory grows far.
    const served = await mebibytesServed(route, 70);
    if (instances === "per-request") {
      expect(new Set(served)).toEqual(new Set([1]));
      return;
    }
    const replaced = served.flatMap((count, index) =>
      index > 0 && count < served[index - 1]! ? [index] : [],
    );
    expect(replaced.length).toBeGreaterThan(0);
    // The first instance may have served earlier tests. Each one after it
    // serves 32 of these responses, the 32nd taking it past 32 MiB, so 70
    // requests see at least one whole instance.
    for (const [from, to] of replaced.map((start, i) => [
      start,
      replaced[i + 1] ?? served.length,
    ])) {
      expect(served.slice(from!, to)).toEqual(
        Array.from({ length: to! - from! }, (_, offset) => offset + 1),
      );
      if (to !== served.length) expect(to! - from!).toBe(32);
    }
  });

  it("reads a request's headers and body when the handler first uses them", async () => {
    const response = await route.fetch(
      new Request("http://localhost/?case=unread", {
        method: "POST",
        headers: { "x-probe": "yes" },
        body: "posted",
      }),
    );
    // The native transfer reads the whole request in one call, before the handler runs.
    expect(await response.json()).toEqual({
      unread: runtime === "jco" ? ["headers", "body"] : [],
      body: "posted",
      probe: "yes",
    });
  });

  it("reads a kept request's body after its handler returns", async () => {
    const kept = await route.fetch(
      new Request("http://localhost/?case=keep&index=1", { method: "POST", body: "kept body" }),
    );
    expect(await kept.text()).toBe("kept");
    const late = await route.fetch(
      new Request("http://localhost/?case=kept", { method: "POST", body: "later body" }),
    );
    if (instances === "reuse") {
      expect(await late.text()).toBe("kept body");
      expect(late.headers.get("x-url")).toBe("http://localhost/?case=keep&index=1");
    } else {
      expect(late.status).toBe(404);
    }
  });

  it("keeps HEAD and method-not-allowed behavior", async () => {
    const head = await route.fetch(new Request("http://localhost/", { method: "HEAD" }));
    expect(head.status).toBe(200);
    expect(await head.text()).toBe("");
    const denied = await route.fetch(new Request("http://localhost/", { method: "PATCH" }));
    expect(denied.status).toBe(405);
    expect(denied.headers.get("allow")).toBe("GET, HEAD, POST");
  });

  // A response to HEAD may declare the length of the body it doesn't send.
  it.each([
    ["short", "2"],
    ["long", "10"],
  ])("answers HEAD with the declared %s content-length", async (testCase, length) => {
    const response = await route.fetch(
      new Request(`http://localhost/?case=${testCase}`, { method: "HEAD" }),
    );
    expect(response.status).toBe(200);
    expect(response.headers.get("content-length")).toBe(length);
    expect(await response.arrayBuffer()).toHaveProperty("byteLength", 0);
  });

  const expectRefusedHeader = async (testCase: string, refusal: string) => {
    const error = await request(testCase).catch((error: unknown) => error);
    expect(error).toMatchObject({ code: "ROUTE_ERROR" });
    expect((error as Error).message).toContain(`can't send the header ${refusal}`);
    expect(await (await request()).text()).toBe(expectedBody);
  };

  it("names an invalid content-length on HEAD and serves the next request", async () => {
    const error = await route
      .fetch(new Request("http://localhost/?case=length", { method: "HEAD" }))
      .catch((error: unknown) => error);
    expect(error).toMatchObject({ code: "ROUTE_ERROR" });
    expect((error as Error).message).toContain(
      "can't send the header content-length: its name or value isn't valid",
    );
    expect(await (await request()).text()).toBe(expectedBody);
  });

  it.each([
    ["header-name", "bad name: its name or value isn't valid"],
    ["header-value", "x-probe: its name or value isn't valid"],
    ["forbidden", "connection: routes can't set it"],
    // Each runtime refuses a second `content-length` only once the first is
    // in, so this checks the entries are tried together.
    ["two-lengths", "content-length: its name or value isn't valid"],
    ["length", "content-length: its name or value isn't valid"],
  ])("names a refused %s header and serves the next request", async (testCase, refusal) => {
    await expectRefusedHeader(testCase, refusal);
  });

  if (runtime === "wasmtime") {
    it.each(["short", "long"])(
      "preserves native %s content-length validation",
      async (testCase) => {
        await expect(request(testCase)).rejects.toMatchObject({ code: "ROUTE_TRAPPED" });
        expect(await (await request()).text()).toBe(expectedBody);
      },
    );
  }
});

describe.each(["jco", "wasmtime"] as const)(
  "%s Python instances componentize-py 0.26 built",
  (runtime) => {
    const server = createRouteProcess();
    let outDir: string;
    let route: WasiHttpRoute;

    beforeAll(async () => {
      outDir = await mkdtemp(path.join(tmpdir(), "polyroute-python-instances-"));
      const built = await buildAs("0.26.0", path.join(outDir, "server"), {
        experimental: { runtime },
      });
      expect(built.code).not.toMatch(/\bsentBytesPerInstance: \d+/);
      route = ((await server.load(built.file)) as { python: WasiHttpRoute }).python;
    });

    afterAll(async () => {
      await server.close();
      if (outDir !== undefined) await rm(outDir, { recursive: true, force: true });
    });

    it("keeps one instance however much it sends", async () => {
      // componentize-py 0.26 frees what a route sends (componentize-py#262).
      const served = await mebibytesServed(route, 70);
      expect(served).toEqual(Array.from({ length: 70 }, (_, index) => served[0]! + index));
    });
  },
);
