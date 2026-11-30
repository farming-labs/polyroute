# 0042: Let HEAD and 304 responses declare the length of the body they don't send

Status: accepted, 2026-11-30.

## Context

A response to `HEAD` has no body, and neither does a `304 Not Modified`. HTTP lets either carry the `content-length` the body would have had (RFC 9110, sections 8.6 and 15.4.5). Go's `http.ServeContent`, which `http.FileServer` and `http.ServeFile` use, answers `HEAD` that way: it sets `Content-Length` and writes nothing.

Both runtimes held every response to its `content-length`, so a Go route that served content with `http.ServeContent` failed every `HEAD` request:

- **jco:** `createResponse` compared the declared length with the bytes written and threw `ROUTE_INVALID_RESPONSE`: "declared `content-length: 11` but wrote 0 bytes".
- **wasmtime:** wasmtime-wasi-http reads the length from the headers when the guest asks for the response body, and fails `outgoing-body.finish` when the bytes written don't match. The request failed with "started a response body but never finished it". The native Python transfer creates its body the same way.

A TypeScript route can return `new Response(null, { headers: { "content-length": "11" } })` for `HEAD`. A probe that sent the same requests to a TypeScript, Rust, Go, and Python route found the difference.

## Decision

A response to `HEAD`, or with status `304`, may declare any valid length. Its body is left out, as before.

- **jco:** `createResponse` skips the comparison for those responses. It still refuses a value that isn't a length, such as `content-length: wrong`, with `ROUTE_INVALID_RESPONSE`.
- **wasmtime:** the addon replaces `outgoing-response.body` in the linker, in the `wasi:http/types@0.2.12` instance that serves every 0.2 import. For a `HEAD` request, or a response whose status is `304` when the guest asks for its body, it calls wasmtime-wasi-http's own `body` with the headers minus `content-length`, then puts the guest's headers back. The body isn't held to a length, and the response keeps the header. A missing or invalid length goes through the unchanged `body`, which refuses an invalid one as before. The native Python transfer calls the same function. The addon knows the request is `HEAD` because it sets a flag on the store before each call.

The new function is in `unsent_body.rs`, which the Lambda probe compiles directly, as it does `python_http.rs`.

## Verification

- `test/go-write-budget.test.ts`, on jco and wasmtime: a route that calls `http.ServeContent` answers `GET` with 11 bytes, `HEAD` with `content-length: 11` and no body, a range with `206`, and a conditional request with `304`. Both `HEAD` cases fail without the change on both runtimes.
- `test/python-response.test.ts`, on both runtimes, reusing instances and per request: `HEAD` for a response that declares `content-length: 2` or `10` and writes 4 bytes answers `200` with the declared length and no body, and fails without the change. A `HEAD` response with `content-length: wrong` is still refused.
- The Lambda probe's Go case answers `HEAD /?serve` with `200` and `content-length: 11`.

## Consequences

- On wasmtime, a guest that sets a `304` status after asking for the body is still held to its `content-length`. Go, wstd, and polyroute's Python adapter all set the status first.
- `GET` and other methods are checked as before, and wasmtime still fails a mismatch inside the guest rather than with jco's `ROUTE_INVALID_RESPONSE`.
