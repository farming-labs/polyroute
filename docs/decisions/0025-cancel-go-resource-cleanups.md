# 0025: Build Go routes against bindings that cancel resource cleanups

Status: accepted, 2026-11-28. Supersedes the "don't patch caller SDK dependencies" conclusions of [0008](0008-go-resource-cleanup.md), [0013](0013-go-cleanup-callback.md), and [0016](0016-combined-go-cleanup.md). The maintainer chose to carry the patch in polyroute instead of waiting for upstream.

## Context

`go.bytecodealliance.org/wasi` at the pinned `v0.1.3-0.20261119173204-d97e27847973` generates the same wrapper for every owned resource. Its constructor registers a `runtime.AddCleanup` that drops the handle once the wrapper is collected, and throws away the returned `runtime.Cleanup`. `Drop` and `TakeHandle` give up the handle but leave the cleanup registered.

Go keeps each cleanup as a record in a list on the object's memory span, sorted by offset. A new wrapper is usually the highest offset in its span, so each registration walks the whole list. Records are only removed when the wrapper is collected. With the jco runtime, a CPU profile of the example's slug route spent 20% of its time in `runtime.addspecial`, the list walk.

Earlier isolated experiments (0008, 0013, 0016) found the cause and measured a combined fix on the wasmtime runtime: +13% req/s at one connection and +25% at ten. They didn't integrate it, because it meant patching a dependency the route's author chose and there was no maintenance path for that.

## Decision

`buildGoRoute` builds against a patched copy of the SDK when it can do so without touching the author's files:

- **The patch.** `cancelResourceCleanups` rewrites each generated resource. `Drop` and `TakeHandle` stop the wrapper's cleanup. `SetHandle` registers a new one for an owned wrapper that gets a handle back. The cleanup is a plain function that receives the `*witRuntime.Handle`, instead of a closure that captures it. Borrowed wrappers still never register one. Every other method keeps its behavior.
- **Guards.** The rewrite matches wit-bindgen 0.62's exact output, and every file that calls `runtime.AddCleanup` must match. The files must hash to `GO_SDK_BINDINGS_DIGEST` before the rewrite and to `GO_SDK_PATCHED_DIGEST` after it. If any check fails, the route builds against the SDK as it is.
- **Delivery.** The patched module is a copy in polyroute's cache directory (`<vite cache>/polyroute/go/sdk/<digest>`), written once and reused. Each build writes a temporary copy of the route's `go.mod` with one added `replace` line, plus its `go.sum`, and passes it to componentize-go as `-modfile` through `GOFLAGS`. Go refuses `-overlay` for files in the module cache, so `-modfile` is the narrowest option that leaves the route's own files alone. The temporary files are removed after the build.
- **When it doesn't apply.** A different SDK version, a `go.mod` that already replaces the module, a `vendor` directory, or a `GOFLAGS` that already sets `-modfile` all build unpatched. Each is a choice the author made, and the stock SDK is correct, only slower.

The pin leak that forces a new Go instance every 1,000 requests ([0006](0006-go-request-pin-lifetime.md)) is unchanged, and so is the limit. Starting a Go instance measured about 3.5 ms in process, which is about 3.5 µs a request spread over 1,000 requests.

## Verification

- `test/go-resources.test.ts` builds a real Go route. Each request handles 64 resources one way: forgets them, drops them twice, takes and restores their handles, transfers them, transfers and forgets them, or borrows them. Then it collects garbage and answers with a new resource's handle. Leaked handles push later answers up, and a double drop traps.
  - It passes on jco and wasmtime with the patched SDK, and with the stock SDK.
  - It fails when `SetHandle` doesn't register a new cleanup, and when no cleanup is registered at all.
- `src/languages/go-sdk.test.ts` covers the rewrite on a generated resource, the digest guard against changed bindings, reuse of the cached copy, the temporary `go.mod` and its removal, and each case that builds unpatched.
- The existing Go build, write-budget, outbound, and smoke tests run against the patched SDK.

## Results

These are the example app's production builds, `main` against this change, on an Apple M1 with Node 24.21.0 and Go 1.27.4, under load from other work.

In process, `handle(new Request(...))` with no sockets. Medians of 6 alternating runs, each run 3 rounds of 8,000 requests:

| Route                                       |   `main` |     Patched SDK |
| ------------------------------------------- | -------: | --------------: |
| Go slug, 2 request headers                  |  96.1 µs |  73.7 µs (−23%) |
| Go slug, 15 browser headers                 | 154.7 µs | 136.3 µs (−12%) |
| Rust primes, 15 headers (unchanged control) |  61.7 µs |         62.1 µs |
| TypeScript slug, 15 headers (control)       |   8.9 µs |          9.0 µs |

Over HTTP: `node scripts/bench.mjs --matched --rounds 6 --duration 4 --connections 10`, medians of 6 alternating rounds.

| Route                     |                  `main` |                      Patched SDK |
| ------------------------- | ----------------------: | -------------------------------: |
| Go                        | 6,601 req/s, p95 3.0 ms | 7,295 req/s (+10.5%), p95 2.6 ms |
| TypeScript slug (control) |            25,283 req/s |                     25,421 req/s |

After the change, `runtime.addspecial` fell from 20% of the Go route's profile to 1.2%.

## Consequences

- polyroute carries a patch to someone else's generated code. A new SDK version builds unpatched until polyroute adds its digests, and a jco-style guard test fails if the pinned module ever stops matching.
- If upstream wit-bindgen starts cancelling cleanups, delete the patch and bump the pinned SDK.
- CI ran both test files on Linux, macOS, and Windows with Node 22 and 24, and the pinned SDK matched both digests on each. The timings are from macOS only.
- Not verified: provider deployments and cold starts.
