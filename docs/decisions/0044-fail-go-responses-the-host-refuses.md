# 0044: Fail a Go response the host refuses instead of sending another

Status: accepted, 2026-11-30. Follows [0043](0043-refuse-statuses-a-response-cant-have.md).

## Context

Go's `wasihttp` response writer drops two errors that a handler can't see:

- **Status.** It sets the status with `set-status-code` and ignores the result. A status the host refuses, such as `WriteHeader(99)`, kept the default, so the route answered `200`. `net/http` panics for a code outside 100 to 999 (`checkWriteHeaderCode`). Since [0043](0043-refuse-statuses-a-response-cant-have.md), both runtimes take 100 to 999, so this is the only range left that the SDK can get wrong.
- **Headers.** When the host refuses a header, it returns `failed to set header Connection: {1 <nil>}` from `Write` and never sets the response. Handlers rarely check that error, so the request failed with `ROUTE_NO_RESPONSE`, "returned without sending a response", which points at the wrong cause. The host refuses hop-by-hop headers such as `Connection`, which a Go handler sometimes sets, and names or values that aren't valid. A Rust or Python route that sets one traps with the reason in its stderr.

A probe that sent the same requests to a TypeScript, Rust, Go, and Python route found both.

## Decision

The patched SDK's writer gets one more edit table:

- `WriteHeader` panics with `invalid WriteHeader code 99`, as `net/http` does, before anything else. The request fails with `ROUTE_TRAPPED`, and the message carries the panic.
- When the host refuses a header, the writer answers the request with the `internal-error` error code and a message that names the header and says why, instead of sending nothing. `Write` still returns that error to the handler. The request fails with `ROUTE_ERROR`:

  ```
  Route `api/health/route.go` answered with the wasi:http error `internal-error: can't send the header Connection: routes can't set it` instead of a response.
  ```

  An error code rather than a panic, because the writer reaches this point from `Write` or after the handler returns. Either way the panic's stack trace is longer than the 20 lines of stderr a `ROUTE_TRAPPED` error keeps, so the message would be cut. The instance isn't trapped, so it serves the next request.

`GO_SDK_PATCHED_DIGEST` changes.

## Verification

- `test/go-write-budget.test.ts`, on jco and wasmtime: `WriteHeader(99)` and `WriteHeader(1000)` fail with `ROUTE_TRAPPED` and `invalid WriteHeader code`, and a handler that sets `Connection: close` fails with `ROUTE_ERROR` naming the header. Each serves the next request. Without the edits, the statuses answered `200` and the header gave `ROUTE_NO_RESPONSE`.
- `src/languages/go-sdk.test.ts`: the rewrite makes all three edits, and its edits apply once.

## Consequences

A Go route that set a hop-by-hop header still fails, now with an error that says why. Dropping the header instead, as a proxy would, was left out: every other language fails, and the README says routes can't set them.
