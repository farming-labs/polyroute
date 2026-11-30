# 0039: Fill in a Go request's URL and length like net/http

Status: accepted, 2026-11-29. Extends the SDK patch from [0030](0030-open-go-request-bodies-on-first-read.md) and [0036](0036-ignore-go-headers-set-after-writing.md).

## Context

The pinned `go.bytecodealliance.org/wasi` SDK builds a request with `http.NewRequest` from `http://` plus the authority and path. So `r.URL` has a scheme and a host, and `r.URL.String()` is an absolute URL. `http.NewRequest` also leaves `r.ContentLength` at 0 for the SDK's body reader, even when the request has a `Content-Length` header, which polyroute passes to the route.

`net/http`'s server parses `r.URL` from the request target alone, so for most requests only its path and query are set, and `r.Host` holds the host. It takes `r.ContentLength` from `Content-Length`, and uses -1, unknown, for a body sent without one. Code written for `net/http` relies on both: it logs `r.URL.String()` as a path, and checks `r.ContentLength` before reading or limiting a body.

## Decision

The SDK patch also rewrites the end of `wasiToHTTPRequest` in `wasihttp/adapter_p2.go`:

- **`r.URL` holds the request target.** Its scheme and host are cleared. `r.Host` and `r.RequestURI` are as before.
- **`r.ContentLength` comes from `Content-Length`** when that parses as a non-negative integer. Without it, a `GET`, `HEAD`, `DELETE`, `CONNECT`, `OPTIONS` or `TRACE` request keeps 0, the methods whose body [0030](0030-open-go-request-bodies-on-first-read.md) opens on first read. Any other method gets -1, as `net/http` gives a chunked request. A route can't tell a chunked body from an empty one without a length, so -1 is the honest answer.

`fillRequestFields` makes the edits, which are guarded like the others. Its import edit relies on the `strings` import the [0036](0036-ignore-go-headers-set-after-writing.md) edits add. The patched SDK's digest changes.

The code is in [`go-sdk.ts`](../../packages/polyroute/src/languages/go-sdk.ts).

## Verification

- `test/go-write-budget.test.ts`, on jco and wasmtime: a `GET` to `http://example.test:8080/a%2Fb?fields&q=1` sees `r.URL` as `/a%2Fb?fields&q=1`, with no scheme or URL host, `r.Host` as `example.test:8080`, and `r.ContentLength` 0. A `POST` with `content-length: 3` sees 3, a `POST` without one sees -1, a `PUT` with `content-length: 0` sees 0, and a `DELETE` sees 0. All five fail without the edits.
- `src/languages/go-sdk.test.ts` checks the edits.

## Consequences

- `r.RemoteAddr` is still empty: `wasi:http` doesn't tell a route who's calling.
- A route built against the stock modules keeps the old fields.
