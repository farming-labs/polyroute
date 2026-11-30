# 0043: Refuse a status a `Response` can't have, the same way on both runtimes

Status: accepted, 2026-11-30.

## Context

`wasi:http` lets a route set any status, and a `Response` takes 200 to 599. The runtimes drew the line in different places:

- **jco** refused anything above 599 in `set-status-code`, so the guest saw the error. Rust's wstd and polyroute's Python adapter trapped. Go's SDK ignores that call's result, so a Go handler that called `WriteHeader(600)` sent `200`.
- **wasmtime** accepts 100 to 999, as the `http` crate does. The addon returned the status, and `new Response` threw `RangeError: init["status"] must be in the range of 200 to 599`, with no route name or error code.

A probe that sent the same requests to a TypeScript, Rust, Go, and Python route found all three outcomes for the same status.

## Decision

- jco's `set-status-code` takes 100 to 999, as wasmtime's does, so no guest sees an error for a status it can't send.
- Reading a route's response refuses a status above 599 with `ROUTE_INVALID_RESPONSE`, as it already refused 1xx statuses:

  ```
  Route `api/teapot/route.go` responded with status 600. A response's status must be from 200 to 599.
  ```

A status below 100 is still refused by `set-status-code` on both runtimes.

## Verification

- `test/go-write-budget.test.ts`, on jco and wasmtime: `WriteHeader(600)` and `WriteHeader(999)` fail with `ROUTE_INVALID_RESPONSE` naming the status, and the route serves the next request. Without the change, jco answered `200` and wasmtime threw a `RangeError`.
- `test/python-response.test.ts`, on both runtimes, reusing instances and per request: `Response(status=700)` fails the same way. Without the change, jco gave `ROUTE_TRAPPED` and wasmtime a `RangeError`.
- `src/runtime/host.test.ts`: `setStatusCode` keeps 100, 599, 600, and 999, and refuses 99, 1000, and 200.5.

## Consequences

A Rust or Python route that sets such a status fails with `ROUTE_INVALID_RESPONSE` on jco instead of trapping. It failed either way.
