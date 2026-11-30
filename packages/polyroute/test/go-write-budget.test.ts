import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { WasiHttpRoute } from "../src/runtime/index.js";
import { buildServerEntry } from "./helpers.js";
import { createRouteProcess } from "./route-process.mjs";

describe.each(["jco", "wasmtime"] as const)("Go response write budget in %s", (runtime) => {
  const server = createRouteProcess();
  let output: string;
  let route: WasiHttpRoute;

  beforeAll(async () => {
    output = await mkdtemp(path.join(tmpdir(), "polyroute-go-write-budget-"));
    const entry = await buildServerEntry("go-write-entry.ts", output, undefined, {
      experimental: { runtime },
    });
    route = ((await server.load(entry.file)) as { go: WasiHttpRoute }).go;
  });

  afterAll(async () => {
    await server.close();
    await rm(output, { recursive: true, force: true });
  });

  it.each([0, 4095, 4096, 4097, 1_048_576, 1_048_577])(
    "returns every byte when the request body has %i bytes",
    async (length) => {
      const body = Uint8Array.from({ length }, (_, index) => index % 256);
      const response = await route.fetch(
        new Request("http://localhost/write-budget?check=1", {
          method: "POST",
          headers: { "x-greeting": "budget" },
          body,
        }),
      );
      expect(response.status).toBe(201);
      expect(response.headers.get("x-served-by")).toBe("go");
      expect(response.headers.get("content-type")).toBe("text/plain; charset=utf-8");
      const prefix = Buffer.from(
        "method=POST\npath=/write-budget?check=1\ngreeting=budget\nhello from a second file in the package\nbody=",
      );
      expect(Buffer.from(await response.arrayBuffer())).toEqual(
        Buffer.concat([prefix, body, Buffer.from("\n")]),
      );
    },
  );

  // The writer holds small writes until they add up to 64 KiB, sends a large
  // write at once, and sends at most 1 MiB in one `write`.
  it.each([
    ["many small writes", "pieces=20000&size=7"],
    ["small writes and then a large one", "pieces=10&size=100&tail=200000"],
    ["one write just under the batch", "pieces=1&size=65535"],
    ["one write over the batch", "pieces=1&size=70000"],
    ["writes larger than one write's budget", "pieces=3&size=1500000"],
    ["an empty write", "pieces=1&size=0"],
  ])("returns every byte of %s", async (_, query) => {
    const params = new URLSearchParams(query);
    const length =
      Number(params.get("pieces")) * Number(params.get("size") ?? 0) +
      Number(params.get("tail") ?? 0);
    const response = await route.fetch(new Request(`http://localhost/?${query}`));
    expect(response.status).toBe(200);
    const body = Buffer.from(await response.arrayBuffer());
    expect(body.length).toBe(length);
    expect(body.equals(Buffer.from(Array.from({ length }, (_, index) => index % 251)))).toBe(true);
  });

  // net/http sends a handler's status and headers with an empty body when it
  // returns without writing.
  it.each(["GET", "POST"])("answers a %s handler that writes nothing", async (method) => {
    const response = await route.fetch(new Request("http://localhost/?silent", { method }));
    expect(response.status).toBe(200);
    expect(response.headers.get("x-served-by")).toBe("go");
    expect(await response.arrayBuffer()).toHaveProperty("byteLength", 0);
  });

  // net/http's server parses the URL from the request target alone, and takes
  // ContentLength from Content-Length, or -1 when a body's length is unknown.
  it.each([
    ["GET", undefined, undefined, 0, ""],
    ["POST", "abc", "3", 3, "abc"],
    ["POST", "abc", undefined, -1, "abc"],
    ["PUT", "", "0", 0, ""],
    ["DELETE", undefined, undefined, 0, ""],
  ])(
    "fills in a %s request's URL and ContentLength as net/http does (%s, content-length %s)",
    async (method, body, length, expected, echoed) => {
      const init: RequestInit = { method };
      if (body !== undefined) init.body = body;
      if (length !== undefined) init.headers = { "content-length": length };
      const response = await route.fetch(
        new Request("http://example.test:8080/a%2Fb?fields&q=1", init),
      );
      expect(await response.text()).toBe(
        `url=/a%2Fb?fields&q=1 scheme="" urlhost="" host=example.test:8080 length=${expected} body=${echoed}`,
      );
    },
  );

  // net/http's server hands the handler any method token as it's spelled.
  it.each(["PURGE", "PROPFIND", "patch"])(
    "serves a %s request, as net/http does",
    async (method) => {
      const response = await route.fetch(new Request("http://localhost/other?x=1", { method }));
      expect(response.status).toBe(200);
      expect(await response.text()).toContain(`method=${method}\npath=/other?x=1\n`);
    },
  );

  // http.ServeContent answers HEAD with the length of the body it doesn't
  // send, which both runtimes used to refuse.
  it.each([
    ["GET", {}, 200, "11", "hello world"],
    ["HEAD", {}, 200, "11", ""],
    ["GET", { range: "bytes=0-4" }, 206, "5", "hello"],
    ["HEAD", { range: "bytes=0-4" }, 206, "5", ""],
    ["GET", { "if-modified-since": "Wed, 01 Jan 2031 00:00:00 GMT" }, 304, null, ""],
  ])("serves %s %o with http.ServeContent", async (method, headers, status, length, body) => {
    const response = await route.fetch(new Request("http://localhost/?serve", { method, headers }));
    expect(response.status).toBe(status);
    expect(response.headers.get("content-length")).toBe(length);
    expect(await response.text()).toBe(body);
  });

  // net/http sends the status and headers with the first bytes of the body,
  // and sniffs a content type from them when the handler set none.
  it.each([
    ["html", "GET", 200, "text/html; charset=utf-8"],
    ["html", "HEAD", 200, "text/html; charset=utf-8"],
    ["png", "GET", 200, "image/png"],
    ["set", "GET", 200, "application/x-custom"],
    ["suppressed", "GET", 200, null],
    ["encoded", "GET", 200, null],
    ["no-content", "GET", 204, null],
    ["empty", "GET", 202, null],
  ])("sends the content type net/http would for %s (%s)", async (kind, method, status, type) => {
    const response = await route.fetch(new Request(`http://localhost/?sniff=${kind}`, { method }));
    expect(response.status).toBe(status);
    expect(response.headers.get("content-type")).toBe(type);
  });

  it("sends the headers as they were when the handler called WriteHeader", async () => {
    const response = await route.fetch(new Request("http://localhost/?sniff=snapshot"));
    expect(response.status).toBe(201);
    expect(response.headers.get("x-before")).toBe("1");
    expect(response.headers.has("x-after")).toBe(false);
    expect(response.headers.get("content-type")).toBe("text/plain; charset=utf-8");
    expect(await response.text()).toBe("a,b");
  });

  // Neither runtime can send an informational response, so the writer skips
  // it, and the final status is the one net/http would send.
  it.each([
    ["103", 200],
    ["103&then", 201],
    ["100", 200],
  ])("skips an informational %s status", async (query, status) => {
    const response = await route.fetch(new Request(`http://localhost/?informational=${query}`));
    expect(response.status).toBe(status);
    expect(response.headers.get("link")).toBe("</a.css>; rel=preload");
    expect(await response.text()).toBe("ok");
  });

  // A `Response` can't have a status above 599, which both runtimes refuse
  // the same way. The SDK used to send 200 on jco.
  it.each(["600", "999"])("refuses a %s status and serves the next request", async (code) => {
    await expect(
      route.fetch(new Request(`http://localhost/?status=${code}`)),
    ).rejects.toMatchObject({
      code: "ROUTE_INVALID_RESPONSE",
      message: expect.stringContaining(`status ${code}`),
    });
    expect(await (await route.fetch(new Request("http://localhost/?status=202"))).text()).toBe(
      "ok",
    );
  });

  // net/http panics for a status outside 100 to 999. The SDK sent 200.
  it.each(["99", "1000"])("fails a handler that writes a %s status", async (code) => {
    await expect(
      route.fetch(new Request(`http://localhost/?status=${code}`)),
    ).rejects.toMatchObject({
      code: "ROUTE_TRAPPED",
      message: expect.stringContaining(`invalid WriteHeader code ${code}`),
    });
    expect(await (await route.fetch(new Request("http://localhost/?status=202"))).text()).toBe(
      "ok",
    );
  });

  // The SDK sent no response when the host refused a header, so the request
  // failed as if the handler hadn't responded.
  it("fails a handler that sets a header the host refuses, and names it", async () => {
    await expect(route.fetch(new Request("http://localhost/?refused"))).rejects.toMatchObject({
      code: "ROUTE_ERROR",
      message: expect.stringContaining("can't send the header Connection: routes can't set it"),
    });
    expect(await (await route.fetch(new Request("http://localhost/?status=202"))).text()).toBe(
      "ok",
    );
  });

  // A middleware that sets a header after the handler has written, which
  // net/http ignores.
  it("ignores a header set after the response has started", async () => {
    const response = await route.fetch(new Request("http://localhost/?late"));
    expect(response.status).toBe(200);
    expect(response.headers.get("x-early")).toBe("kept");
    expect(response.headers.has("x-late")).toBe(false);
    expect(await response.text()).toBe("early=kept");
  });

  // A declared trailer goes to the host as a trailer, never as a header, and
  // a response can't carry one, so both runtimes refuse it by name.
  it("refuses a declared trailer by name", async () => {
    await expect(route.fetch(new Request("http://localhost/?trailer"))).rejects.toMatchObject({
      code: "ROUTE_INVALID_RESPONSE",
      message: expect.stringContaining("sent the trailer `x-checksum`"),
    });
  });

  it("keeps serving after a refused trailer", async () => {
    const response = await route.fetch(new Request("http://localhost/after-trailer"));
    expect(response.status).toBe(200);
    expect(await response.text()).toContain("path=/after-trailer\n");
  });

  it("sends nothing for a handler that panics before writing", async () => {
    await expect(route.fetch(new Request("http://localhost/?panic"))).rejects.toThrow();
  });

  it("keeps serving after the boundary checks", async () => {
    const response = await route.fetch(new Request("http://localhost/after-write"));
    expect(response.status).toBe(200);
    expect(await response.text()).toContain("path=/after-write\n");
  });
});
