# 0054: Build Go routes with TinyGo

Status: accepted, 2026-12-02. Experimental: `experimental.tinygo`.

## Context

componentize-go builds a Go route with the standard Go compiler: a WASIp1 module with Go's full runtime, adapted to a component. The polyglot example's slug route is 6.9 MB of core modules, its first request takes 137 ms in process, and each later one about 366 µs of CPU, measured as in the table below.

TinyGo compiles Go through LLVM with a smaller runtime and targets WASIp2 directly. In the [performance round](../benchmarks/2026-12-01-route-performance-round.md), a hand-built TinyGo component of the same route ran through polyroute's runtime unchanged. Two things stood in the way of building it from a route:

- The runtime module the SDK's bindings use, `go.bytecodealliance.org/pkg` v0.4.1, exports `cabi_realloc` and links `runtime.procPin`. TinyGo's runtime exports `cabi_realloc` itself and has no `procPin`, so the build fails.
- TinyGo's runtime imports WASI 0.2.12 (`wasi:cli/exit@0.2.12` among them), and the SDK's world is 0.2.8. The world the build targets must include both.

## Decision

`experimental.tinygo` builds Go routes with TinyGo in `vite build`:

```ts
polyroute({ experimental: { tinygo: { scheduler: "none" } } });
```

- **The route stays the same.** Its source and `go.mod` build with either compiler. polyroute runs `go mod download` and patches the SDK as it does for Go ([ADR 0025](0025-cancel-go-resource-cleanups.md), [ADR 0029](0029-hold-go-host-buffers-instead-of-pinning.md)), then runs `tinygo build -target=wasip2 -opt=2 -no-debug -scheduler=<scheduler>` with the patched modules passed through the same temporary `-modfile`.
- **TinyGo gets its own copy of the patched runtime module.** It's the Go copy with everything from the stock `cabi_realloc` to the end of `runtime.go` replaced by a no-op `Unpin`. It keeps the held allocations the bindings call. It lives in its own cache directory, pinned by its own digest, so the Go copy and every Go build stay byte for byte as they were.
- **The world comes from TinyGo's own target.** polyroute reads the WASI version from the `wit-world` in TinyGo's `targets/wasip2.json` (`wasi:cli/command@0.2.12` in 0.45), copies the SDK's WIT and TinyGo's WASI packages into one package in its cache, and adds a world that includes the SDK's `wasip2` world, `wasi:cli/imports`, and `wasi:cli/exit` at that version. A target polyroute doesn't recognize fails the build and names it.
- **`scheduler` mirrors TinyGo's flag.** `"asyncify"`, TinyGo's default, runs goroutines. `"none"` makes requests cheaper, and TinyGo rejects a route that starts a goroutine at build time; polyroute adds which option to remove.
- **Failures are explicit.** No `tinygo` on PATH, or no `wasm-tools` or `wasm-opt`, which TinyGo's `wasip2` target runs, throws `TOOLCHAIN_MISSING` naming the tools. A route whose SDK polyroute can't patch fails with `BUILD_FAILED` and the reason, since the stock runtime module can't link with TinyGo. Invalid options throw `INVALID_OPTIONS`, and so does combining it with `experimental.runtime: "wasmtime"`, which hasn't been checked.
- **Dev builds with Go** and logs that once. A TinyGo build takes 25 to 40 seconds for the slug route here, against 1 to 2 seconds for an incremental Go build.

## Alternatives

- **TinyGo by default.** Rejected for now. Its standard library and reflection support are narrower than Go's, and the toolchain is a separate install of about 1.2 GB with two more tools on PATH.
- **TinyGo in dev too.** Rejected: dev would wait half a minute per edit. A route that only TinyGo rejects fails in `vite build` instead.
- **Freeing the buffers TinyGo's `cabi_realloc` keeps.** TinyGo's runtime records each allocation the host asks for until `free`, and these bindings lift strings that point into those buffers, so freeing them would leave the strings dangling. The 1,000-request instance limit Go routes already have bounds it, and the measured growth is smaller than Go's.

## Verification

- `test/tinygo.test.ts` builds the existing Go fixtures with TinyGo and checks the output: no core module names the `wasi_snapshot_preview1` adapter componentize-go embeds, and each route is under 3 MB against about 7 MB. The routes answer as they do with Go for the path, query, headers, a second package file, a long body, and HEAD through `http.ServeContent`; a goroutine runs; a panic throws `ROUTE_TRAPPED`; and state lasts 1,000 requests before the instance is replaced. `test/tinygo-none.test.ts` builds a route that reads its body with `scheduler: "none"` and checks its response both on the main thread and with one worker thread. It checks that a route that starts a goroutine fails the build with the hint. `test/tinygo-options.test.ts` covers `TOOLCHAIN_MISSING` without `tinygo` on PATH, the missing-tool messages, and each invalid option.
- `src/languages/go-sdk.test.ts` checks the TinyGo runtime copy has no `cabi_realloc` export or `go:linkname`, keeps the held allocations, and lives apart from the Go copy.
- The example's default build produced the same Go and Rust core modules, byte for byte, before and after the change.
- Measured in process on an Apple M1, Node 24.21.0, 8 interleaved rounds with each build in a fresh process, load average 7 to 11. Two identical Go builds came out 0.4% apart on the Go route, and the Rust route, which TinyGo doesn't touch, moved by 0.6 to 2%:

| Go slug route               | CPU per request | First request | Import to first response of 2 routes | Core modules |
| --------------------------- | --------------: | ------------: | -----------------------------------: | -----------: |
| Go (componentize-go)        |          366 µs |        137 ms |                               301 ms |       6.9 MB |
| TinyGo                      |  334 µs (−8.6%) |         65 ms |                               229 ms |       1.8 MB |
| TinyGo, `scheduler: "none"` | 249 µs (−31.9%) |         40 ms |                               209 ms |       0.9 MB |

- Guest memory over one instance's 990 requests: Go 5.5 to 9.5 MB, TinyGo 0.38 to 1.5 MB, TinyGo without a scheduler 0.19 to 3 MB. CPU per request fell over the instance's life in all three, as V8 tiered up, and didn't rise.

## Consequences

- A Go route can start in about half the time, ship a quarter of the bytes, and, without goroutines, cost about a third less CPU per request.
- Dev and production run different compilers for the same route. A route that builds with Go and not TinyGo fails in `vite build`, and behavior that differs between the two runtimes shows up only in production output.
- CI installs TinyGo, `wasm-tools`, and binaryen on every runner to build the fixtures.
