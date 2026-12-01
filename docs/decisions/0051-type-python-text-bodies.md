# 0051: Type a Python route's `str` body as text

Status: accepted, 2026-11-30.

## Context

A TypeScript route that returns `new Response("hello")` sends `content-type: text/plain;charset=UTF-8`, because the Fetch standard types a string body that way. A Python route that returned `Response("hello")` sent no `content-type`. A probe that sent the same requests to a TypeScript, Rust, Go, and Python route found the difference.

Go's `net/http` sniffs a type from the first bytes ([ADR 0037](0037-sniff-go-response-content-types.md)). A Rust route's body is bytes, and wstd adds no type, like a TypeScript route that returns bytes. Python's `Response.json` already adds `application/json`, and `Response` takes a `str` as text, so it can type it the way Fetch does. Without a type, a browser guesses one from the body.

## Decision

A `str` body is typed `text/plain;charset=UTF-8` unless the route's headers set a `content-type`, whatever its case. A `bytes` or `None` body stays untyped, as `new Response(bytes)` and `new Response(null)` are. `Response.json` encodes its body to bytes before building the response, so it keeps `application/json`.

The value is the Fetch standard's, not Python's usual `text/plain; charset=utf-8`. Both name the same media type, and this way a Python route sends the same header a TypeScript route does.

## Verification

- `test/python-response.test.ts`, on jco and wasmtime, reusing and replacing instances: `Response("snow ☃")` is typed `text/plain;charset=UTF-8`, a route's own `Content-Type: text/html` is kept and no second type is added, and a `bytes` body has no type. The `str` case fails without the change in all four.

## Consequences

- A Python route that returned a `str` without a type now sends one. A client that sniffed such a body as HTML now gets `text/plain`. A route that wants another type sets it in `headers`.
