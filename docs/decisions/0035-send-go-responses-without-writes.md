# 0035: Send a Go response when the handler writes nothing

Status: accepted, 2026-11-29. Extends the SDK patch from [0025](0025-cancel-go-resource-cleanups.md), [0029](0029-hold-go-host-buffers-instead-of-pinning.md), [0030](0030-open-go-request-bodies-on-first-read.md) and [0034](0034-batch-go-response-writes.md).

## Context

The pinned `go.bytecodealliance.org/wasi` SDK sets a request's `response-outparam` the first time the handler calls `Write` or `WriteHeader`. A handler that does neither never sets it. The deferred `Close` sees no stream and returns, so the host has no response, and polyroute fails the request: "Route `…` returned without sending a response."

`net/http` sends a handler's status and headers with an empty body in that case, `200 OK` unless the handler said otherwise. The SDK's own WASIp3 server does the same. Handlers rely on it: one that answers `OPTIONS` with CORS headers, or acknowledges a webhook, often returns without writing.

## Decision

The SDK patch also rewrites `wasiHandle` in `wasihttp/server_p2.go`. After the handler returns, it runs the writer's `reconcile` once through the writer's `headerOnce`, the same call `Write` and `WriteHeader` make. If the handler already wrote, that does nothing. Otherwise it sets the response from the handler's headers and status, and the deferred `Close` finishes an empty body.

The edit sits after the handler call, not in `Close`, so it runs only when the handler returns. A handler that panics still sends nothing, as before. Both runtimes already fail a call that traps, even once it has set its response, so `Close` would have worked today. But that would depend on the runtime, and this doesn't.

`respondOnReturn` makes the edit. It must match exactly once, and a mismatch builds the route against the stock modules, like any other guard failure. The patched SDK's digests change, and `server_p2.go` joins the files they cover.

The code is in [`go-sdk.ts`](../../packages/polyroute/src/languages/go-sdk.ts).

## Verification

- `test/go-write-budget.test.ts`, on jco and wasmtime: a `GET` and a `POST` handler that set a header and return get a `200` with that header and an empty body. Without the edit, all four fail with "returned without sending a response". A handler that panics before writing still fails, and the route keeps serving afterward.
- `src/languages/go-sdk.test.ts` checks that the pinned SDK's server gets the edit, and that a changed file or a file the edit doesn't cover isn't rewritten.

## Consequences

- A route built against the stock modules, because of a different SDK version, a `replace`, vendoring or a `-modfile` in `GOFLAGS`, still fails a handler that writes nothing.
