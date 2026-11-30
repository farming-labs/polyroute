# 0036: Ignore a Go header set after the response starts

Status: accepted, 2026-11-29. Extends the SDK patch from [0025](0025-cancel-go-resource-cleanups.md), [0029](0029-hold-go-host-buffers-instead-of-pinning.md), [0030](0030-open-go-request-bodies-on-first-read.md), [0034](0034-batch-go-response-writes.md) and [0035](0035-send-go-responses-without-writes.md).

## Context

When the pinned `go.bytecodealliance.org/wasi` SDK's response writer sends the headers, at the first `Write` or `WriteHeader`, it replaces the handler's header map with an empty one. When the handler returns, `Close` sends whatever is in the new map as trailers, and creates an empty fields resource for them either way.

So a header set after the response has started becomes a trailer. That's common: a middleware that calls `next.ServeHTTP(w, r)` and then sets a timing or request-ID header does it on every request. On jco, which refuses trailers, the request failed with "started a response body but never finished it". The handler also lost the values it had set: `w.Header().Get` returned nothing after the first write.

`net/http` does neither. Its header map stays as the handler left it, and a header set after the response started is ignored. Its trailers are only the keys the `Trailer` header declared when the headers were sent, and keys that start with `http.TrailerPrefix`.

A probe running the same handlers under `net/http` and as a polyroute route found this along with other differences, which later changes cover.

## Decision

The SDK patch also rewrites the header and trailer code in `wasihttp/adapter_p2.go`:

- **The header map stays.** `reconcileHeaders` no longer replaces it. It skips keys with `http.TrailerPrefix`, and notes the keys the `Trailer` header declares.
- **Only declared trailers are trailers.** `Close` sends what `net/http`'s `finalTrailers` would: keys with `http.TrailerPrefix`, without the prefix, and the declared keys. Any other header set after the response started is ignored.
- **No trailers, no fields.** A response without trailers doesn't create a fields resource for them, which saves a host call.

`ignoreLateHeaders` makes the edits, which are guarded like the others. The patched SDK's digest changes.

The code is in [`go-sdk.ts`](../../packages/polyroute/src/languages/go-sdk.ts).

## Verification

- `test/go-write-budget.test.ts`, on jco and wasmtime: a handler sets `x-early`, writes, sets `x-late`, and writes `x-early`'s value. It gets `200`, `x-early: kept`, no `x-late`, and the body `early=kept`. Without the edits it fails on both runtimes.
- The same file checks that a declared trailer still goes to the host as a trailer and never becomes a header.
- `src/languages/go-sdk.test.ts` checks the rewrite, and that a changed file or a file the rewrite doesn't cover isn't rewritten.

## Results

Not creating the empty fields resource is measurable. For the example's slug route, in process on an Apple M1 with Node 24.21.0 and Go 1.27.4, instructions per request (the difference between two runs of different lengths from `/usr/bin/time -l`, median of 3 alternating runs) went from 607,971 on `main` to 583,805 with this change, 4.0% fewer. A copy of the `main` build measured 606,240, 0.3% from `main`.

## Consequences

- A declared trailer still doesn't reach a client. jco refuses it, so the request fails, and wasmtime leaves it out. The runtimes already differed on trailers before this change. Since [0040](0040-refuse-response-trailers-by-name.md), both refuse it and name it.
- A route built against the stock modules keeps the old behavior.
