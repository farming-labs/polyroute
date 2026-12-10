# 0033: Replace Python instances by the bytes they send

Status: accepted, 2026-11-29. Since [ADR 0062](0062-keep-python-instances-componentize-py-0-26-builds.md), it applies only to routes built by componentize-py before 0.26, which frees what a route sends.

## Context

componentize-py 0.25.1 leaks every `bytes` value a Python route passes to the host. When a call takes a `list<u8>`, its runtime's `maybe_pop_list` (`runtime/src/lib.rs`) copies the bytes into a buffer from the guest's allocator and hands the buffer to the call, but never frees it. The runtime's other temporary buffers are registered with `defer_deallocate` and freed when the call ends. wit-dylib's own test implementation of `maybe_pop_list` keeps the bytes until the call ends. componentize-py's `main` branch has the same code.

polyroute's Python glue passes `bytes` to the host for:

- every 4,096-byte chunk of a response body;
- every response header value;
- the bodies and header values of the requests a route sends with `polyroute_fetch`.

On the native runtime, the whole response goes through `native-http.send-response` as one record, whose body and header values are `list<u8>` too.

Python instances are reused for as long as the process runs, so the leak never ends. Measured on jco, a route answering with 64 KB grew its linear memory from 12.6 MB to 72.6 MB over 1,000 requests and to 206.8 MB over 3,000. Each request also got slower as the memory grew: about 280 µs a request while the instance was small, and more than 1,000 µs once it had grown past about 70 MB, with V8's garbage collector taking most of the difference. On wasmtime, the process grew from 87 MB to 382 MB over 2,000 such requests. A route answering with 100 bytes grew too slowly to see in 1,000 requests, and reading a 64 KB request body didn't leak.

The fix belongs in componentize-py. Until a release frees those buffers, polyroute has to bound what an instance can leak.

## Decision

- **The runtimes count the bytes each instance sends:** the header values and body of every response, and of every request it sends. Header names are strings, which componentize-py frees, so they don't count. On jco, `sentByteLength` reads the response when the request ends, and the outbound handler adds each request it sends. In the wasmtime addon, `collect` counts the response, and `outbound::send` counts the requests.
- **A reused instance is replaced once it has sent `sentBytesPerInstance` bytes**, the same way `requestsPerInstance` replaces a Go instance after 1,000 requests ([0006](0006-go-request-pin-lifetime.md)). Both runtimes take the option. A language sets it, and only Python does: `PYTHON_SENT_BYTES_PER_INSTANCE` is 32 MiB.
- **Routes in other languages count nothing.** The jco runtime reads a response's size only when the limit is set.
- **The Lambda and Vercel probe does the same.** Its worker in `probes/lambda` counts the same bytes, and its manifests set the same limit for Python routes, as they set Go's request limit.

## Why bytes sent and not memory

Each runtime could watch the instance's linear memory and replace it past some size. But a route can grow its memory legitimately, for example by parsing a large JSON body. Parsing a 64 KB array of numbers grew a Python instance by 34 MB, after which it stayed put. A memory limit below a route's working set would replace the instance after every request that reaches it, at about 6 ms each. The leak is exactly the bytes the route sends, so counting them bounds the leak and nothing else.

## Why 32 MiB

A new Python instance takes about 6 ms on jco (median of 40 requests to a route that starts one per request). Replacing an instance after 32 MiB keeps its memory under about 47 MB, before the slowdown above. That's one new instance every 512 responses of 64 KB, which costs about 12 µs a request, and one every 32,000 or so responses of 1 KB.

## Verification

- `test/python-response.test.ts` sends 70 responses of 1 MiB, on jco and wasmtime, with reused and per-request instances. A reused instance is replaced after it has sent 32 of them, and the count of requests it served starts again at 1. Without the limit, no instance is replaced, and the test fails on both runtimes.
- `test/build.test.ts` checks that `sentBytesPerInstance` must be a positive integer, like `requestsPerInstance`.
- The addon's `responses_finish_and_release_every_resource` test checks that `collect` counts the header values and the body. The probe compiles the same test against its own `collect`.
- The probe's shared cases send 34 responses of 1 MiB to a Python route through the Lambda Runtime API and Vercel bridge checks. A reused instance is replaced after 32. Without the limit, the 33rd response comes from the same instance and the case fails.

## Results

These are `main` against this change on an Apple M1 with Node 24.21.0, on jco, for a Python route that answers each `GET` with 64 KB. Memory is the largest instance's linear memory after 3,000 requests. Time is the mean over 3,000 requests after 200 warmup requests, replacements included, from 3 alternating runs:

|                       | `main`           | This change      |
| --------------------- | ---------------- | ---------------- |
| Memory after 3,000    | 206.8 MB         | 47.4 MB          |
| Mean time per request | 646, 780, 768 µs | 284, 321, 278 µs |

`main` keeps slowing down as its instance grows, so a longer run would show a larger gap. Routes that send little are unchanged, because they reach 32 MiB rarely. Not measured: HTTP throughput, Linux, Windows, and provider deployments.

## Consequences

- A Python route's module globals last until its instance has sent 32 MiB, not for the life of the process.
- The limit counts what polyroute's glue sends. A route that calls `wasi:http` bindings directly with large `bytes` values also leaks them, and those count only if they end up in a response or an outbound request.
- When a componentize-py release frees `maybe_pop_list`'s buffer, check the release, then drop Python's `sentBytesPerInstance`. The option itself can stay for any other guest that leaks what it sends.
