# 0050: Drop the length of a 204 or 205 body that isn't sent

Status: accepted, 2026-11-30.

## Context

polyroute leaves out the body of a `204 No Content` or `205 Reset Content`, since HTTP allows none, but it kept the route's `content-length`. wstd declares the length of the body a Rust route writes, so a Rust route that answered `205` with `hi` became `new Response(null, { status: 205, headers: { "content-length": "2" } })` on both runtimes. A probe that sent the same requests to a TypeScript, Rust, Go, and Python route found it. The Go and Python routes declare no length, so their responses were unaffected.

Node's `http` server writes the header as given and no body. HTTP/1.1 ends a response at its header section for `HEAD`, `1xx`, `204`, and `304` (RFC 9112, section 6.3), but not for `205`, so a client reads `content-length: 2` as two bytes still to come. RFC 9110 requires a `205` to declare zero-length content (section 15.3.6) and forbids `content-length` in a `204` (section 8.6).

Measured with the probe's Rust route built by polyroute and served through `node:http` (Node 24.21.0, curl 8.7.1, two requests over one connection, `--max-time 4`):

|                          | 204                                   | 205                              |
| ------------------------ | ------------------------------------- | -------------------------------- |
| Before, jco and wasmtime | both finish, `content-length: 2` sent | each waits 4 s, curl exits 28    |
| After, jco and wasmtime  | both finish, no `content-length`      | both finish, no `content-length` |

Node's `fetch` finished the `205` either way.

## Decision

When `createResponse` leaves out the body of a `204` or `205`, it removes `content-length` too. Both runtimes build their `Response` there, so one change covers jco and wasmtime.

A response to `HEAD`, or a `304`, keeps its length, as [ADR 0042](0042-allow-lengths-of-unsent-bodies.md) allows: there it describes the representation, and clients read no body. A declared length is still checked against the bytes written before it's removed, so a `205` that declares `2` and writes 3 bytes still fails, as before.

The body is still left out without an error. Whether a route that writes a body in a `204` or `205` should fail is a separate decision.

## Verification

- `test/build.test.ts` (jco) and `test/wasmtime.test.ts`: the echo fixture answers `?status=204` and `?status=205` with a body, and the response has no `content-length` and no body. All four cases fail without the change.
- The table above, from the probe's built routes.

## Consequences

- The Lambda probe's `route.rs` has its own copy of the response check, so it drops the header the same way, and its cases send a `204` and a `205` to the echo fixture. Its Lambda host passed the route's length through before this change. Its Vercel host didn't: hyper, the HTTP server it uses, replaces the length with the body's and declares `content-length: 0` for an empty `205`, which RFC 9110 allows.
