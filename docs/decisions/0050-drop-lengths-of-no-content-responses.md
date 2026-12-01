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

`createResponse` removes the `content-length` of a `204` or `205` along with its body, whatever the request's method. Both runtimes build their `Response` there, so one change covers jco and wasmtime.

Any other response to `HEAD`, and a `304`, keeps its length, as [ADR 0042](0042-allow-lengths-of-unsent-bodies.md) allows: there it describes the representation, and clients read no body. A `204` can't declare a length in answer to `HEAD` either (RFC 9110, section 8.6), and the length a `HEAD` declares is the one a `GET` would send, which for a `205` is none. A declared length is still checked before it's removed, as ADR 0042 checks it: a `205` to `GET` that declares `2` and writes 3 bytes still fails, as before, and in answer to `HEAD`, where the bytes written aren't compared, a non-digit length is still refused.

The body is still left out without an error. Whether a route that writes a body in a `204` or `205` should fail is a separate decision.

## Verification

- `test/build.test.ts` (jco) and `test/wasmtime.test.ts`: the echo fixture answers `?status=204` and `?status=205` with a body, to `GET` and to `HEAD`, and the response has no `content-length` and no body. All eight cases fail without the change.
- The table above, from the probe's built routes.

## Consequences

- The Lambda probe's `route.rs` has its own copy of the response check, so it drops the header the same way, and its echo case sends a `204` and a `205` to `GET` and `HEAD`. Before this change, its Lambda host passed the route's length through, and so did its Vercel host for a `HEAD` `204`. For a `GET`, hyper, the HTTP server the Vercel host uses, replaces the length with the body's and declares `content-length: 0` for an empty `205`, which RFC 9110 allows.
