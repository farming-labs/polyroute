import { describe, expect, it } from "vitest";
import { SUPPORTED_INTERFACES } from "../interfaces.js";
import {
  Fields,
  IncomingRequest,
  InputStream,
  OutgoingBody,
  OutgoingResponse,
  createImports,
  createLineSink,
  latin1Decode,
  latin1Encode,
  readOutgoingResponse,
} from "./host.js";

const bytes = (value: string) => new TextEncoder().encode(value);
const text = (value: Uint8Array) => new TextDecoder().decode(value);

function thrown(fn: () => unknown): unknown {
  try {
    fn();
  } catch (error) {
    return error;
  }
  throw new Error("Expected the call to throw.");
}

describe("createImports", () => {
  it("provides exactly the interfaces the build allows", () => {
    const sink = createLineSink(() => {});
    expect(Object.keys(createImports({ stdout: sink, stderr: sink })).sort()).toEqual(
      [...SUPPORTED_INTERFACES].sort(),
    );
  });

  it("links the filesystem and sockets with nothing behind them", () => {
    const sink = createLineSink(() => {});
    const imports = createImports({ stdout: sink, stderr: sink }) as Record<
      string,
      Record<string, (...args: unknown[]) => unknown>
    >;
    expect(imports["wasi:filesystem/preopens"]!.getDirectories!()).toEqual([]);
    expect(thrown(() => imports["wasi:sockets/tcp-create-socket"]!.createTcpSocket!("ipv4"))).toBe(
      "access-denied",
    );
    expect(thrown(() => imports["wasi:sockets/udp-create-socket"]!.createUdpSocket!("ipv4"))).toBe(
      "access-denied",
    );
    expect(
      thrown(() => imports["wasi:sockets/ip-name-lookup"]!.resolveAddresses!(null, "example.com")),
    ).toBe("access-denied");
  });
});

describe("Fields", () => {
  it("matches names case-insensitively and lowercases them", () => {
    const fields = Fields.fromList([["Content-Type", bytes("text/plain")]]);
    expect(fields.has("content-type")).toBe(true);
    expect(fields.get("CONTENT-TYPE").map(text)).toEqual(["text/plain"]);
    expect(fields.entries().map(([name]) => name)).toEqual(["content-type"]);
  });

  it("rejects invalid names and values with invalid-syntax", () => {
    expect(thrown(() => Fields.fromList([["bad name", bytes("x")]]))).toEqual({
      tag: "invalid-syntax",
    });
    expect(thrown(() => new Fields().append("x-ok", bytes("a\r\nb")))).toEqual({
      tag: "invalid-syntax",
    });
  });

  it("refuses the values wasmtime refuses", () => {
    for (const value of ["a\x01b", "a\x7fb", "a\x1fb"]) {
      expect(thrown(() => new Fields().append("x-probe", bytes(value)))).toEqual({
        tag: "invalid-syntax",
      });
    }
    expect(new Fields().append("x-probe", bytes("a\tb \xe9"))).toBeUndefined();
    for (const value of ["", "wrong", "+5", " 5", "5 ", "-1", "18446744073709551616"]) {
      expect(thrown(() => Fields.fromList([["content-length", bytes(value)]]))).toEqual({
        tag: "invalid-syntax",
      });
    }
    expect(
      Fields.fromList([["Content-Length", bytes("18446744073709551615")]]).has("content-length"),
    ).toBe(true);
  });

  it("takes one content-length, as wasmtime does", () => {
    const two = [
      ["content-length", bytes("4")],
      ["Content-Length", bytes("4")],
    ] as Array<[string, Uint8Array]>;
    expect(thrown(() => Fields.fromList(two))).toEqual({ tag: "invalid-syntax" });
    const fields = Fields.fromList([two[0]!]);
    expect(thrown(() => fields.append("content-length", bytes("4")))).toEqual({
      tag: "invalid-syntax",
    });
    expect(thrown(() => fields.set("content-length", [bytes("1"), bytes("1")]))).toEqual({
      tag: "invalid-syntax",
    });
    fields.set("content-length", [bytes("7")]);
    expect(fields.get("content-length").map(text)).toEqual(["7"]);
  });

  it("forbids hop-by-hop headers", () => {
    expect(thrown(() => new Fields().append("Transfer-Encoding", bytes("chunked")))).toEqual({
      tag: "forbidden",
    });
  });

  it("becomes immutable once a response owns it", () => {
    const headers = new Fields();
    new OutgoingResponse(headers);
    expect(thrown(() => headers.append("x-late", bytes("1")))).toEqual({ tag: "immutable" });
    expect(headers.clone().append("x-late", bytes("1"))).toBeUndefined();
  });
});

describe("InputStream", () => {
  it("reads in chunks and reports closed at the end", () => {
    const stream = new InputStream(bytes("abcdef"));
    expect(text(stream.read(4n))).toBe("abcd");
    expect(text(stream.blockingRead(100n))).toBe("ef");
    expect(thrown(() => stream.read(1n))).toEqual({ tag: "closed" });
  });

  it("hands out views of its bytes, which jco copies into the guest", () => {
    const source = bytes("abcdef");
    const stream = new InputStream(source);
    stream.skip(1n);
    const chunk = stream.read(3n);
    expect(text(chunk)).toBe("bcd");
    expect([chunk.buffer, chunk.byteOffset]).toEqual([source.buffer, 1]);
  });
});

describe("OutgoingBody", () => {
  it("collects writes and closes its stream when finished", () => {
    const response = new OutgoingResponse(new Fields());
    const body = response.body();
    const stream = body.write();
    stream.write(bytes("hello "));
    stream.blockingWriteAndFlush(bytes("world"));
    OutgoingBody.finish(body, undefined);

    expect(thrown(() => stream.write(bytes("!")))).toEqual({ tag: "closed" });
    const snapshot = readOutgoingResponse(response);
    expect(snapshot.body?.finished).toBe(true);
    expect(text(snapshot.body?.bytes ?? new Uint8Array())).toBe("hello world");
  });

  it("keeps a body written in one call as it was written", () => {
    // jco gives each write a copy of the guest's bytes that nothing else holds.
    const response = new OutgoingResponse(new Fields());
    const body = response.body();
    const written = bytes("one write");
    body.write().blockingWriteAndFlush(written);
    OutgoingBody.finish(body, undefined);
    expect(readOutgoingResponse(response).body?.bytes).toBe(written);
  });

  it("refuses trailers and keeps their names, but finishes with empty ones", () => {
    const refused = new OutgoingResponse(new Fields());
    const body = refused.body();
    body.write().blockingWriteAndFlush(bytes("ok"));
    const trailers = new Fields();
    trailers.append("x-checksum", bytes("a"));
    trailers.append("x-checksum", bytes("b"));
    trailers.append("x-took", bytes("1"));
    expect(thrown(() => OutgoingBody.finish(body, trailers))).toEqual({
      tag: "internal-error",
      val: "polyroute can't send trailers.",
    });
    expect(readOutgoingResponse(refused).body).toMatchObject({
      finished: false,
      trailers: ["x-checksum", "x-took"],
    });

    const empty = new OutgoingResponse(new Fields());
    const emptyBody = empty.body();
    OutgoingBody.finish(emptyBody, new Fields());
    expect(readOutgoingResponse(empty).body).toMatchObject({ finished: true, trailers: undefined });
  });

  it("takes any three-digit status, as wasmtime does", () => {
    const response = new OutgoingResponse(new Fields());
    for (const status of [100, 599, 600, 999]) {
      response.setStatusCode(status);
      expect(response.statusCode()).toBe(status);
    }
    for (const status of [99, 1000, 200.5]) {
      expect(thrown(() => response.setStatusCode(status))).toBeUndefined();
    }
    expect(response.statusCode()).toBe(999);
  });

  it("hands out the body and its stream only once", () => {
    const response = new OutgoingResponse(new Fields());
    const body = response.body();
    body.write();
    expect(thrown(() => response.body())).toBeUndefined();
    expect(thrown(() => body.write())).toBeUndefined();
  });
});

describe("IncomingRequest", () => {
  it("maps methods, hides hop-by-hop headers, and lets the body be consumed once", () => {
    const request = new IncomingRequest({
      method: "PROPFIND",
      url: new URL("https://example.com:8443/a/b?c=1"),
      headers: new Headers({ "x-one": "1", connection: "keep-alive" }),
      body: bytes("payload"),
    });
    expect(request.method()).toEqual({ tag: "other", val: "PROPFIND" });
    expect(request.scheme()).toEqual({ tag: "HTTPS" });
    expect(request.authority()).toBe("example.com:8443");
    expect(request.pathWithQuery()).toBe("/a/b?c=1");
    expect(request.headers().has("x-one")).toBe(true);
    expect(request.headers().has("connection")).toBe(false);
    expect(text(request.consume().stream().read(100n))).toBe("payload");
    expect(thrown(() => request.consume())).toBeUndefined();

    const patch = new IncomingRequest({
      method: "PATCH",
      url: new URL("http://localhost/"),
      headers: new Headers(),
      body: new Uint8Array(0),
    });
    expect(patch.method()).toEqual({ tag: "patch" });
  });

  it("hands the route each header's exact bytes, in the order Headers gives them", () => {
    const headers = new Headers();
    headers.append("X-Name", "Ren\u00e9e");
    headers.append("accept", "text/html");
    headers.append("accept", "*/*");
    headers.append("set-cookie", "a=1");
    headers.append("set-cookie", "b=2");
    headers.append("host", "example.com");
    const request = new IncomingRequest({
      method: "GET",
      url: new URL("http://example.com/"),
      headers,
      body: new Uint8Array(0),
    });
    expect(
      request
        .headers()
        .entries()
        .map(([name, value]) => [name, [...value]]),
    ).toEqual([
      ["accept", [...bytes("text/html, */*")]],
      ["set-cookie", [...bytes("a=1")]],
      ["set-cookie", [...bytes("b=2")]],
      ["x-name", [...bytes("Ren"), 0xe9, ...bytes("e")]],
    ]);
    expect(thrown(() => request.headers().append("x-late", bytes("1")))).toEqual({
      tag: "immutable",
    });
  });
});

describe("latin1Encode and latin1Decode", () => {
  it("map every byte value to one character and back", () => {
    const all = Uint8Array.from({ length: 256 }, (_, index) => index);
    const value = latin1Decode(all);
    expect(value).toHaveLength(256);
    expect(value.charCodeAt(0x9f)).toBe(0x9f);
    expect(value.charCodeAt(0xe9)).toBe(0xe9);
    expect([...latin1Encode(value)]).toEqual([...all]);
  });

  it("decode values longer than one call to fromCharCode takes", () => {
    const long = Uint8Array.from({ length: 20_000 }, (_, index) => 0x61 + (index % 26));
    const value = latin1Decode(long);
    expect(value).toHaveLength(20_000);
    expect(value.slice(8190, 8194)).toBe("abcd");
    expect([...latin1Encode(value)]).toEqual([...long]);
  });
});

describe("createLineSink", () => {
  it("forwards complete lines, and the remainder only at the end", () => {
    const lines: string[] = [];
    const sink = createLineSink((line) => lines.push(line));
    sink.write(bytes("first\nsec"));
    sink.write(bytes("ond\nthird"));
    expect(lines).toEqual(["first", "second"]);
    sink.end();
    expect(lines).toEqual(["first", "second", "third"]);
  });

  it("keeps a line whole when the guest flushes between writes", () => {
    const lines: string[] = [];
    const sink = createLineSink((line) => lines.push(line));
    for (const part of ["RuntimeError", ": ", "boom\n"]) {
      sink.write(bytes(part));
      sink.flush();
    }
    expect(lines).toEqual(["RuntimeError: boom"]);
  });

  it("logs nothing for a sink nobody wrote to, and keeps working after it ends", () => {
    const lines: string[] = [];
    const sink = createLineSink((line) => lines.push(line));
    sink.end();
    expect(lines).toEqual([]);
    sink.write(new Uint8Array([0xc3]));
    sink.write(new Uint8Array([0xa9, 0x0a]));
    sink.write(bytes("tail"));
    sink.end();
    expect(lines).toEqual(["\u00e9", "tail"]);
  });
});
