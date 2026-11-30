# 0040: Refuse response trailers by name on both runtimes

Status: accepted, 2026-11-29. Follows [0036](0036-ignore-go-headers-set-after-writing.md).

## Context

A route finishes its response body with `outgoing-body.finish`, which can pass trailers. A `Response` can't carry them, and the runtimes handled them differently:

- **jco** refused them: `finish` returned an error to the guest. The guest then dropped the unfinished body, so the request failed with "started a response body but never finished it", which doesn't mention trailers.
- **wasmtime** sent the response without them. The addon read the body's data frames and skipped the trailers frame.

So the same route failed on one runtime and lost data quietly on the other. Since [0036](0036-ignore-go-headers-set-after-writing.md), a Go handler sends trailers only when it declares them, as with `net/http`, so this now only affects a route that means to send trailers.

## Decision

Both runtimes refuse a response finished with trailers, and the error names them:

```
Route `api/hash/route.go` sent the trailer `x-checksum`, but polyroute can't send response trailers. Send it as a header instead.
```

- **jco:** `finish` still returns an error to the guest, and keeps the trailers' names. Turning the response into a `Response` checks for them before checking that the body is finished.
- **wasmtime:** the addon's `collect` returns the new outcome `"trailers"` with the names when it reads a trailers frame with any entries. The runtime turns that into the same error.
- **Empty trailers:** both runtimes now finish a body passed an empty set of trailers, since nothing is lost. jco used to refuse one.

The error's code is `ROUTE_INVALID_RESPONSE`, the code for any other response that can't be sent.

## Verification

- `test/go-write-budget.test.ts`, on jco and wasmtime: a handler that declares `Trailer: x-checksum`, writes, and sets `x-checksum` fails with `ROUTE_INVALID_RESPONSE` and a message naming `x-checksum`, and the route serves the next request. It fails without the change on both runtimes: jco gave the unfinished-body message, and wasmtime answered `200`.
- `src/runtime/host.test.ts`: `finish` refuses trailers and keeps each name once, and finishes a body passed empty trailers.

## Consequences

- A route that sends trailers on the wasmtime runtime used to get a response without them and now fails. That runtime is experimental, and the default one already failed the route.
- Outbound requests are unchanged and still differ: on jco, an outbound request whose body has trailers fails with the existing message about a dropped body, and wasmtime sends it without them.
