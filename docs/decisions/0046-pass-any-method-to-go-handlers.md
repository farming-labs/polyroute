# 0046: Pass any method to a Go handler

Status: accepted, 2026-11-30. Extends [0039](0039-fill-go-request-url-and-length.md).

## Context

`wasi:http` gives a request's method as one of nine cases or `other(string)`. The pinned `go.bytecodealliance.org/wasi` SDK turns the nine into `net/http`'s constants. For `other` it returns the string along with an error, and the request fails before the handler runs:

```
ROUTE_ERROR: Route `go/route.go` answered with the wasi:http error `internal-error: unknown http method 'PURGE'` instead of a response.
```

That covers WebDAV's `PROPFIND`, cache purges with `PURGE`, and any method spelled in lowercase, since methods are case-sensitive and `fetch` only uppercases six of them. `net/http`'s server hands the handler any method token as it was sent. TypeScript and Rust routes served these requests, and Python routes answer `405` with an `Allow` header.

## Decision

The [0039](0039-fill-go-request-url-and-length.md) edits to `wasihttp/adapter_p2.go` also make `methodToString` return an `other` method as it's spelled, with no error. A `Request` can't carry a method that isn't a valid token, so nothing new reaches the handler but real methods. The patched SDK's digest changes.

## Verification

- `test/go-write-budget.test.ts`, on jco and wasmtime: `PURGE`, `PROPFIND` and `patch` requests reach the handler and see `r.Method` as sent. All six fail without the edit.
- `src/languages/go-sdk.test.ts` checks the edit.

## Consequences

A Go handler that switches on `r.Method` sees methods it didn't before. Code written for `net/http` already handles them, usually by answering `405`.
