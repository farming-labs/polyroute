# 0049: Name a route's error code the way jco does

Status: accepted, 2026-11-30.

## Context

A route that answers with a `wasi:http` error code instead of a response fails with `ROUTE_ERROR`, and the message names the code. The two runtimes named it differently. For the Go SDK's error on a method it didn't know, the jco runtime wrote the code's WIT name and its message:

```
Route `go/route.go` answered with the wasi:http error `internal-error: unknown http method 'PURGE'` instead of a response.
```

The wasmtime runtime wrote the Rust binding's `Debug` output:

```
Route `go/route.go` answered with the wasi:http error `ErrorCode::InternalError(Some("unknown http method 'PURGE'"))` instead of a response.
```

The same route then logged two different errors depending on `runtime`, and the wasmtime one quoted Rust syntax a Go or Python author doesn't need to read.

## Decision

The addon names an error code as jco's host does: the case's name in `wasi:http/types`, such as `HTTP-request-denied` or `DNS-timeout`, followed by `: ` and the message for `internal-error`, `HTTP-response-transfer-coding` and `HTTP-response-content-coding` when the route gave one. Other payloads, such as a size limit, aren't written, as on jco.

`error_code.rs` holds the mapping. Its match lists every case with no catch-all, so a `wasmtime-wasi-http` upgrade that adds a case fails to compile until it's named. The Lambda probe worker includes the same file.

## Verification

- `test/build.test.ts` (jco) and `test/wasmtime.test.ts`: the echo fixture's `?fail=internal` answers `internal-error` with a message and `?fail=denied` answers `HTTP-request-denied`, and both runtimes throw the same message. The two wasmtime cases fail without the change.
- `cargo test` in `packages/polyroute-wasmtime`: cases with and without a message, and a payload that isn't written.

## Consequences

A log search or alert that matched the old wasmtime text, such as `ErrorCode::InternalError`, no longer matches. The `code` stays `ROUTE_ERROR`.
