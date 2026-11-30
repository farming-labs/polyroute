# 0037: Sniff a Go response's content type

Status: accepted, 2026-11-29. Extends the SDK patch from [0034](0034-batch-go-response-writes.md), [0035](0035-send-go-responses-without-writes.md) and [0036](0036-ignore-go-headers-set-after-writing.md).

## Context

The pinned `go.bytecodealliance.org/wasi` SDK's response writer sends the status and headers at the first `Write` or `WriteHeader`, before any of the body. A handler that sets no `Content-Type` gets none.

`net/http` sends them with the first bytes of the body instead, and when the handler set no `Content-Type`, it sets one with `http.DetectContentType` on those bytes. Go handlers rely on that: `fmt.Fprint(w, "<!doctype html>…")` is served as `text/html; charset=utf-8`, and `json.NewEncoder(w).Encode(…)` as `text/plain; charset=utf-8`. Without a type, a browser has to guess, and a response sent with `X-Content-Type-Options: nosniff` may not render at all.

The probe from [0036](0036-ignore-go-headers-set-after-writing.md) found 16 of its 40 cases differing in the content type alone.

## Decision

The SDK patch also rewrites `WriteHeader` and `Write` in `wasihttp/adapter_p2.go`, and the line [0035](0035-send-go-responses-without-writes.md) adds to `wasiHandle` in `server_p2.go`:

- **`WriteHeader` fixes the status and headers.** The first call wins, as before. If `net/http` wouldn't sniff, because the handler set a `Content-Type` (even an empty one), set a `Content-Encoding` or `Transfer-Encoding`, or chose a status without a body, it sends them at once, as before. Otherwise it keeps a copy of the headers as they are, which is what `net/http` sends.
- **`start` sends the copy with the first bytes.** Before the writer's first `write` to the stream, it sets `Content-Type` to `http.DetectContentType` of the bytes about to go out, then sends the status and headers. Since [0034](0034-batch-go-response-writes.md), those bytes are everything the handler wrote, up to 64 KiB, and `DetectContentType` reads at most 512 of them.
- **When the handler returns,** `wasiHandle` calls `start` with what the writer holds, so a handler that wrote fewer than 64 KiB gets its type sniffed from all of it. A handler that wrote nothing gets no `Content-Type`, as with `net/http`. A handler that panics still sends nothing.

This is safe because neither runtime sends any of a response before its handler returns.

`sniffContentType` makes the edits, after the [0035](0035-send-go-responses-without-writes.md) and [0036](0036-ignore-go-headers-set-after-writing.md) edits whose code it changes. They're guarded like the others, and the patched SDK's digest changes.

The code is in [`go-sdk.ts`](../../packages/polyroute/src/languages/go-sdk.ts).

## Verification

- `test/go-write-budget.test.ts`, on jco and wasmtime, checks the content type for HTML written in two pieces (`GET` and `HEAD`), a 70,008-byte PNG in one write, a type the handler set, a type set to nothing, a `Content-Encoding`, a `204`, and a `202` with no body. It also checks that a header or type set after `WriteHeader` is ignored and the type is sniffed instead. The sniffing cases and the `WriteHeader` case fail without the edits.
- `src/languages/go-sdk.test.ts` checks the rewrite, and that a changed file isn't rewritten.
- Running the probe's handlers under `net/http` and as a polyroute route, 30 of 40 cases now match on jco and 31 on wasmtime, up from 15. The rest are informational statuses, `http.Flusher`, the request's `RemoteAddr`, URL and `ContentLength`, declared trailers on jco, and a panic, which fails on both.

## Results

Instructions per request against the build with [0036](0036-ignore-go-headers-set-after-writing.md), in process, on an Apple M1 with Node 24.21.0 and Go 1.27.4: the difference between two runs of different lengths from `/usr/bin/time -l`, median of 3 alternating runs.

| Route                                    |       0036 | This change |
| ---------------------------------------- | ---------: | ----------: |
| Slug, sets `application/json`            |    584,032 |       +0.4% |
| 100-row template, sets `text/html`       | 12,221,325 |       −0.4% |
| `{"hello":"world"}` with no content type |    519,661 |      +11.6% |

A route that sets its own content type pays nothing measurable. One that doesn't pays for `DetectContentType` and a copy of its headers, as it would under `net/http`.

## Consequences

- A handler that calls `WriteHeader` and then sets a header now has it ignored even when no body follows, as with `net/http`. Before, the SDK had already sent the headers, so the result is the same.
- A route built against the stock modules keeps the old behavior.
