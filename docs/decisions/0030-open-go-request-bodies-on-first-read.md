# 0030: Open a Go request's body on its first read

Status: accepted, 2026-11-29. Extends the SDK patch from [0025](0025-cancel-go-resource-cleanups.md) and [0029](0029-hold-go-host-buffers-instead-of-pinning.md).

## Context

`wasiToHTTPRequest` in the pinned `go.bytecodealliance.org/wasi` SDK turns each `wasi:http` request into a `net/http` request. It opens the body before the handler runs: `incoming-request.consume` and `incoming-body.stream`. After the handler returns, the deferred `Close` drops the stream, calls `incoming-body.finish`, reads the trailers with `future-trailers.get`, and drops the future.

That's six host calls and three resources, each with a cleanup to register and stop, for every request. A `GET` handler almost never reads its body, and `Close` reads trailers after the handler has returned, when nothing can look at them. After 0029, profiling the Go slug route showed these calls among the larger items left on the guest side.

## Decision

The SDK patch also rewrites two `net/http` adapter files.

- **`wasihttp/adapter_p2.go`.** A `GET`, `HEAD`, `DELETE`, `CONNECT`, `OPTIONS` or `TRACE` request gets an `inputStreamReader` marked `unopened`, without consuming the body. Other methods open the body before the handler runs, as before. These are the methods for which the SDK already tolerated a body it couldn't open.
- **`wasihttp/streams_p2.go`.** The first `Read` of an unopened reader consumes the body and opens its stream, then reads as before. `Close` returns at once if the reader has nothing open, which covers a body that was never read and one already read to the end. `Read` returns `io.EOF` when there's no stream left, instead of dereferencing a nil one.

`openRequestBodiesOnRead` makes the edits. Each must match exactly once. The two files join the SDK digests from 0025 and 0029, which now cover 26 files, and a mismatch builds the route against the stock modules, like any other guard failure.

Responses to outgoing requests (`roundtripper_p2.go`) still open their body at once, and WASIp3 is unchanged.

The code is in [`go-sdk.ts`](../../packages/polyroute/src/languages/go-sdk.ts).

## Why it's safe

- **A handler that reads the body sees the same bytes.** Its first `Read` runs the calls `wasiToHTTPRequest` used to make, in the same order, and every later `Read`, the trailers at the end of the body, and `Close` work as before.
- **The request outlives the reader.** The reader keeps the `incoming-request` it consumes from, and the SDK never drops the request explicitly, so it's still there when a handler reads late in the request.
- **Opening can't fail on a fresh request.** `consume` fails only on a second call. If it did fail, the reader returns `io.EOF`, where the SDK used to give the handler a nil `Body`.
- **Trailers.** `net/http` fills `Request.Trailer` only once the body has been read to the end, and that path is unchanged. Only `Close` without reading to the end stops reading trailers, and the handler has already returned by then.

## Verification

- `src/languages/go-sdk.test.ts` checks that the pinned SDK's adapter files get the rewrite, that `POST` bodies and outgoing responses keep opening at once, and that a changed file or a file the rewrite doesn't cover isn't rewritten.
- `test/build.test.ts` (jco) and `test/wasmtime.test.ts` send a `DELETE` with a body to the Go echo route and get it back, which goes through a body opened on the first read. The echo route's existing `GET` tests read an empty body the same way, and the counter route's 1,000-request tests never read theirs.

## Results

These are 0029's build against this change, on an Apple M1 with Node 24.21.0 and Go 1.27.4, with a load average from other work between 6 and 9.

Instructions per Go slug request, in process: the difference between runs of 5,000 and 25,000 requests from `/usr/bin/time -l`, median of 3 alternating runs.

| Headers |    0029 |      This change |
| ------: | ------: | ---------------: |
|      15 | 974,703 |  898,228 (−7.8%) |
|       2 | 700,313 | 611,242 (−12.7%) |

In process, `route.fetch(new Request(...))` and reading the body, with no sockets. Medians of 6 alternating runs, each 3 rounds of 3,000 requests. The load moved during these runs, so the timings are rough:

| Headers |     0029 |     This change | Runs won |
| ------: | -------: | --------------: | -------: |
|      15 | 104.5 µs | 95.6 µs (−8.5%) |      4/6 |
|       2 |  85.4 µs |  67.9 µs (−21%) |      5/6 |

This change wasn't measured over HTTP. 0029's A/A run showed that this machine's HTTP bench couldn't separate changes of this size while other work was running.

## Rejected alternatives

Each was measured the same way against 0029's build, with 15 headers:

- **Dropping the `incoming-request` when the handler returns.** The SDK leaves it to the resource's cleanup. An explicit drop cut instructions by another 2% but didn't change the time, and a handler that replaces `r.Body` without closing it would leave the body open while its request is dropped.
- **Removing the resource cleanups.** About 10% fewer instructions, but a route that forgets to drop a resource would keep it until the instance is replaced.
- **Serving a patched route from one instance.** With 0029 the memory stays flat, but the time didn't change, and the instruction count rose as the Go heap grew.
- **A larger `GOGC`.** 200 or 400 saved 3 to 4% after 0029, down from 9 to 12% before it, which doesn't justify setting it in both runtimes.

## Consequences

- polyroute now rewrites the SDK's `net/http` adapter as well as its generated bindings. A new SDK version builds unpatched until polyroute adds its digests.
- If upstream opens request bodies lazily, delete this rewrite.
- Not verified: Linux, Windows, provider deployments, and HTTP throughput.
