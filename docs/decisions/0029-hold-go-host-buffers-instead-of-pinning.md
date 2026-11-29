# 0029: Hold the buffers Go shares with the host instead of pinning them

Status: accepted, 2026-11-28. Builds on [0025](0025-cancel-go-resource-cleanups.md), and does what [0006](0006-go-request-pin-lifetime.md) set out to do without a post-return hook.

## Context

`go.bytecodealliance.org/pkg` v0.4.1 is the runtime module behind the pinned `go.bytecodealliance.org/wasi` bindings. Every buffer that Go code shares with the host is pinned with a `runtime.Pinner`:

- **Each binding** makes a local pinner, allocates its return area through it, pins the string and slice data of its arguments, and unpins all of them when it returns. A route's request goes through about 24 of these calls, and more with more headers.
- **`cabi_realloc`**, which the host calls to get guest memory for a returned string or list, pins each allocation in one package-level pinner. Nothing in the WASIp2 bindings unpins it. Every header name and value, every body chunk, and every list the host hands back stays pinned, and so stays live, for the life of the instance.

Pinning a Go object adds a record to its memory span, and unpinning removes it, so every binding call pays for that bookkeeping. The leak in `cabi_realloc` is why a Go instance is replaced every 1,000 requests ([0001](0001-reuse-route-instances.md)). Measured with the test below, the live heap grows by about 66,000 bytes for each request with a 65,536-byte body, and the collector marks all of it on every cycle.

0006 tried calling the runtime's `Unpin` after each request through a post-return hook. That fixed the memory growth, but throughput didn't change, and the per-call pinning was untouched.

## Decision

The Go build patches the runtime module along with the SDK, using 0025's mechanism. Both copies are written once to polyroute's cache directory, and the temporary `go.mod` replaces both. The SDK's bindings call the patched runtime, so both are patched or neither is.

- **The runtime** gets an `importsInFlight` counter and a `held` list of pointers. `EnterImport` increments the counter. `LeaveImport` decrements it and, when it reaches 0, clears the list. `AllocateHeld` allocates and appends the pointer, and `Hold` appends a pointer. `cabi_realloc` holds what it allocates while a binding is in progress, and pins it as before otherwise.
- **Each synchronous WASIp2 binding** (`imports/*_0_2_8_*/wit_bindings.go`) calls `EnterImport` and defers `LeaveImport` instead of making a pinner. It allocates its return area with `AllocateHeld` and holds its arguments with `Hold`. `holdHostBuffers` makes the rewrite, and it reports any use of the pinner it doesn't recognize.
- **WASIp3 bindings keep their pins.** Their streams and futures let the host keep a pointer into the guest across calls.
- **Guards.** The runtime file must hash to `GO_SDK_RUNTIME_DIGEST` before the rewrite and to `GO_SDK_RUNTIME_PATCHED_DIGEST` after it. The SDK's digests from 0025 now cover the 24 files that either rewrite changes. If any check fails, or if the route uses another version of either module, replaces one, vendors its modules, or sets `-modfile` in `GOFLAGS`, the route builds against the modules as they are.

The code is in [`go-sdk.ts`](../../packages/polyroute/src/languages/go-sdk.ts).

## Why it's safe

- **Go's collector doesn't move heap objects.** A pin doesn't keep an object in place; it keeps the object alive while only the host can see it. Keeping it reachable from `held` does the same.
- **Arguments escape to the heap.** `Hold` stores the pointer in a package-level slice, so the compiler can't leave the data on a goroutine stack, which can move when it grows. Pinning had the same effect.
- **A binding's buffers are held until it has lifted them.** `LeaveImport` is deferred, so it runs after the binding has turned the host's pointers into Go strings and slices. From then on, those values keep the buffers alive like any other Go value. A route that keeps a header or body slice in a global keeps its buffer, and nothing else does.
- **Nothing is released while any binding is in progress.** The collector can park a goroutine in the middle of a binding and run another one. The counter only clears the list when no binding is left in progress, so a parked binding's buffers stay held.
- **`cabi_realloc` outside a binding keeps the pin.** The host calls it outside an import only to pass arguments to an export. No WASIp2 export polyroute uses takes arguments that need memory, so that path doesn't leak today, and it would behave as upstream if one did.
- **Errors and panics.** `LeaveImport` is deferred, so a panic in a binding still releases its buffers. A trap retires the instance as before.

## Verification

- `test/go-host-buffers.test.ts` builds a real Go route on jco and wasmtime and sends it 128 POST requests, each with a different 64 KiB body and header. On the first request, the route keeps a header value that the host wrote into guest memory during `fields.entries`, and a copy of it. Each request then collects garbage and answers with the request count, the live heap, and whether the kept bytes still match the copy.
  - With `main`'s modules, it fails on both runtimes: the heap grows 6,343,488 bytes from request 32 to request 128, against a limit of 512 KiB.
  - With this change, it passes on both runtimes. The request count shows one instance served every request, and the kept bytes stay intact.
- `src/languages/go-sdk.test.ts` covers the binding rewrite on generated code, an unmatched use of the pinner, the 132 rewritten bindings in the pinned SDK, WASIp3 bindings left pinned, the runtime rewrite and its digest guard, reuse of the cached copy, the temporary `go.mod` with both `replace` lines, and a `go.mod` that replaces the runtime module.
- The full suite passes (338 passed, 3 skipped), and so do `pnpm smoke` on jco and wasmtime and `pnpm smoke:packed`.

## Results

These are `main` against this change on an Apple M1 with Node 24.21.0 and Go 1.27.4. Other work kept the load average between 6 and 23, so the timings are rough. The instruction counts change less with load.

Instructions per request for the Go slug route, in process, the difference between runs of 5,000 and 25,000 requests from `/usr/bin/time -l`, as a median of 3 alternating runs. Both counts include replacing the instance every 1,000 requests:

| Headers |    `main` |    This change |
| ------: | --------: | -------------: |
|      15 | 1,199,779 | 986,125 (−18%) |
|       2 |   809,182 | 713,068 (−12%) |

In process, `route.fetch(new Request(...))` and reading the body, with no sockets. Medians of alternating runs, each 3 rounds of 3,000 requests:

| Headers |   `main` |     This change | Runs won |
| ------: | -------: | --------------: | -------: |
|      15 | 144.8 µs | 116.4 µs (−20%) |      8/8 |
|       2 | 101.5 µs |   93.3 µs (−8%) |      4/6 |

Over HTTP: `node scripts/bench.mjs --no-build --matched --rounds 10 --duration 3 --connections 10 --route Go --route "TypeScript (slug)"`, with `main`'s build as `--baseline`, alternating builds each round. Node's `fetch` sends 7 headers. Every run is listed, including an A/A run of `main` against itself. The load average is the 1-minute figure at the start and end of each run:

| Run               | Load average |  Go, `main` |     Go, this change | Rounds won | Its TypeScript twin |
| ----------------- | -----------: | ----------: | ------------------: | ---------: | ------------------: |
| 1                 |         9–23 | 4,569 req/s |  3,875 req/s (−15%) |       5/10 |                +17% |
| 2                 |          6–7 | 6,330 req/s |  7,452 req/s (+18%) |       9/10 |               +6.5% |
| 3                 |         9–11 | 4,439 req/s | 4,845 req/s (+9.1%) |       7/10 |               +4.2% |
| A/A, `main` twice |          7–9 | 4,666 req/s | 4,911 req/s (+5.3%) |       5/10 |                +26% |

In the A/A run, single rounds of the same build differed by 0.72× to 2.41× for Go and 0.35× to 1.84× for TypeScript. These runs can't separate the change from that noise, so they claim no HTTP number. A quiet machine should repeat them before anyone quotes one.

## Consequences

- polyroute patches a second module it doesn't own. A new version of either module builds unpatched until polyroute adds its digests, and the guard tests fail if the pinned modules stop matching.
- The 1,000-request limit stays. A route can still build against the stock modules, and the runtime doesn't yet know which way a route was built. Lifting the limit for patched routes needs that signal and a soak test. It would save the cost of starting an instance, about 3.5 µs a request.
- If upstream stops pinning in `cabi_realloc`, or wit-bindgen stops pinning in its bindings, delete the matching rewrite.
- Not verified: Linux, Windows, provider deployments, and the WASIp3 bindings, which this change doesn't touch.
