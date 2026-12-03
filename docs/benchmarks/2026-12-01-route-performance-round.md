# Route performance round: worker threads, compilers, and toolchains

This round tried nine changes to make Rust and Go routes faster. Two are implemented as experimental options.

- **Worker threads** (`experimental.workers`) changed what a server can do under load. With a compute-heavy Rust route on worker threads, a TypeScript route next to it answered at 1.4 to 2.9 ms p50 instead of 24 to 72 ms in a Farm.js production server. The heavy route's own throughput gain depends on idle cores: 1.19× to 1.87× in four rounds at load average about 4, and 3.4× in one quiet run.
- **TinyGo** (`experimental.tinygo`) halved a Go route's first request and cut its core modules from 6.9 to 1.8 MB. Without a scheduler, it also cut CPU per request by 32%, for routes that don't start goroutines.

The rest made no measurable difference to speed, made routes slower, or are setup and typing changes rather than speed changes. Each has its result below.

## Environment and method

Apple M1 (4 performance and 4 efficiency cores), 16 GB, macOS (Darwin 25.2.0), Node 24.21.0, rustc 1.99.1, Go 1.27.4, TinyGo 0.45.0, binaryen 133, wasm-tools 1.263.0. Other processes held the load average between 2.6 and 39 during the round; each result gives its own. The numbers are ranges or medians of interleaved rounds, and every response body was checked. No samples were discarded.

- **CPU per request, in process.** Each build of the example app was imported in a fresh Node process per round, alternating build order between rounds. Each route ran 300 warmup requests, then 7 batches of 400 (fewer for the heavy inputs), timed with `process.cpuUsage()`. The figure is the median batch, then the median over rounds. CPU time doesn't count time the process spends descheduled, so it held up better under load than throughput. Two identical builds differed by 0 to 6% per route in each run, and by 0.4% in the TinyGo run. Routes whose binaries didn't change between builds moved by up to 9%, so effects below about 10% are noise unless an A/A pair in the same run says otherwise.
- **Latency under mixed load, over HTTP.** A server process and a client process. The client keeps 10 connections busy counting primes below 100,000 in Rust while one more loop calls a light TypeScript route, then waits 5 ms, for 4 seconds after a 1-second warmup. Four rounds alternate which build goes first.
- **Throughput.** The same 10 connections on the heavy input alone, 3 seconds after a 1-second warmup.

The harnesses that produced the round's tables aren't checked in: the in-process timer, and the HTTP clients that ran against a Farm.js server, a plain Node server, and a prototype pool. `scripts/bench.mjs` repeats the HTTP methods on the example's own server, and the re-check under [Worker threads](#worker-threads) used it. From the repository root, `pnpm --filter polyroute-example-polyglot build --mode workers` builds the example with every Rust, Go, and Python route on worker threads, and `node scripts/bench.mjs --no-build --baseline <file>` then measures that build over HTTP alongside another build's `dist/server.js`, alternating rounds. Without `--no-build`, the script rebuilds the example without workers first. It measures the Rust, Go, Python, and light TypeScript routes; `--matched` adds primes to 100,000 and each route's TypeScript counterpart. `--mixed` repeats the mixed-load method: 10 connections on primes to 100,000 while one more loop calls the light TypeScript route and waits 5 ms after each response. `--heavy` and `--light` pick other routes.

## Worker threads

`experimental.workers` ([ADR 0053](../decisions/0053-run-routes-on-worker-threads.md)).

Latency under mixed load in a Farm.js 0.2.0-beta.2 server built with `--preset node-server`, Rust primes route on 2 threads, load average 9 to 13:

| Build             | TypeScript p50 | TypeScript p95 | TypeScript samples | Rust req/s |  Rust p95 | Errors |
| ----------------- | -------------: | -------------: | -----------------: | ---------: | --------: | -----: |
| Main thread       |   24.0–72.0 ms |  29.8–128.4 ms |             49–131 |    123–337 | 34–111 ms |      0 |
| Rust on 2 threads |     1.4–2.9 ms |     4.7–6.2 ms |            458–536 |    192–257 |  50–67 ms |      0 |

The same test against a plain Node HTTP server that calls the polyglot example's routes, primes route on 4 threads, load average 3 to 6:

| Build             | TypeScript p50 | TypeScript p95 | Rust req/s |     Rust p95 | Errors |
| ----------------- | -------------: | -------------: | ---------: | -----------: | -----: |
| Main thread       |   18.7–68.6 ms |   32.5–89.5 ms |    243–432 | 40.8–73.0 ms |      0 |
| Rust on 4 threads |    0.76–1.1 ms |     1.6–8.1 ms |    337–479 | 26.3–53.0 ms |      0 |

On the main thread, the TypeScript route waits behind whatever the Rust route is computing. On worker threads, it waits only for its own turn on the main thread.

Throughput depends on idle cores. With a prototype pool on the example, the heavy input served 462 requests per second on the main thread and 1,554 on 4 threads (3.4×) in a run at load average 2.6. In four later rounds at load average 3.7 to 4.1, 4 threads served 1.19× to 1.87× the main thread, and never less. At load average 6, single rounds ranged from 0.77× to 2.39×. So the dependable result is the latency of everything else on the server, not the heavy route's throughput.

Rechecked on `main` after both options merged (a923c4b). The example was built twice, without workers and with `--mode workers` (every Rust, Go, and Python route on worker threads, at the default 7 threads), and each `dist/` was copied aside. Then `node scripts/bench.mjs --mixed --rounds 4 --duration 4 --baseline <main>/dist/server.js --server <workers>/dist/server.js` measured both, alternating which went first. Load average 20 to 27, median of four rounds with the range:

| Build   |      TypeScript p50 |       TypeScript p95 | TypeScript samples |      Rust req/s |              Rust p95 | Errors |
| ------- | ------------------: | -------------------: | -----------------: | --------------: | --------------------: | -----: |
| Main    | 50.4 ms (19.6–74.9) | 96.2 ms (39.9–163.2) |        67 (43–149) |   152 (130–397) | 143.8 ms (43.0–211.5) |      0 |
| Workers | 0.63 ms (0.56–0.71) |     2.3 ms (2.1–3.2) |      656 (584–679) | 885 (574–1,377) |   37.6 ms (14.0–67.1) |      0 |

A light request gets slower. Through the prototype pool, the Rust route with almost no work served 13,655 to 18,343 requests per second on 1 to 6 threads, against 24,879 on the main thread: each request costs a message to the thread and back. That's why the option lists routes instead of moving all of them.

## TinyGo

`experimental.tinygo` ([ADR 0054](../decisions/0054-build-go-routes-with-tinygo.md)). The example's Go slug route, in process, 8 interleaved rounds, load average 7 to 11. `base` and `base3` are identical Go builds made before and after the change; their Go core modules are the same bytes.

| Build                       | Go CPU per request | Go first request | Rust light CPU per request (control) | Import to first response of both | Go core modules |
| --------------------------- | -----------------: | ---------------: | -----------------------------------: | -------------------------------: | --------------: |
| Go (`base`)                 |           365.7 µs |         136.7 ms |                             145.4 µs |                           301 ms |          6.9 MB |
| Go (`base3`, A/A)           |   364.2 µs (−0.4%) |         135.9 ms |                     147.2 µs (+1.2%) |                           301 ms |          6.9 MB |
| TinyGo                      |   334.1 µs (−8.6%) |          64.6 ms |                     148.3 µs (+2.0%) |                           229 ms |          1.8 MB |
| TinyGo, `scheduler: "none"` |  249.0 µs (−31.9%) |          39.8 ms |                     146.3 µs (+0.6%) |                           209 ms |          0.9 MB |

An earlier hand-built spike, at load average up to 39, gave the same picture: TinyGo −4.9% CPU against an A/A pair 5.6% apart, `scheduler: "none"` −34.9%, and first requests of 44 and 27 ms against 89 ms.

TinyGo's runtime keeps each buffer the host writes into the guest until something frees it, and these bindings never do. Guest memory over one instance's life, 990 requests with headers and a query:

| Build                       | After 1 request | After 100 | After 500 | After 990 |
| --------------------------- | --------------: | --------: | --------: | --------: |
| Go                          |          5.5 MB |    5.5 MB |    7.0 MB |    9.5 MB |
| TinyGo                      |         0.38 MB |   0.75 MB |    1.5 MB |    1.5 MB |
| TinyGo, `scheduler: "none"` |         0.19 MB |   0.75 MB |    1.5 MB |    3.0 MB |

Go routes already replace their instance every 1,000 requests, which bounds both. CPU per request fell over each instance's life as V8 tiered up, and didn't rise in any build.

It stays opt-in. `scheduler: "none"`, where the CPU gain is, rejects any route that starts a goroutine: the test suite's echo fixture, which calls `http.ServeContent` among other things, doesn't build without a scheduler, while a route that reads its body and writes it back does. TinyGo's standard library and reflection support are narrower than Go's, the toolchain is a 1.2 GB install with two more tools on PATH, and a build takes 25 to 40 seconds, so dev keeps building with Go.

## Per-method handlers: measured, not adopted

A route module exports the same handler under every method, and the route answers `405` for methods it doesn't take. Exporting only the methods a route handles would let a framework answer `405` without entering WebAssembly. The cost of each path through the example's dispatcher, in process, 6 rounds of 7 batches of 400, load average 3.3 to 4.5:

| Request                                                              |      CPU per request |
| -------------------------------------------------------------------- | -------------------: |
| Rust `DELETE`, answered `405` by the route                           |  40.6 µs (39.6–43.5) |
| Go `DELETE`, answered `405` by the route                             | 79.8 µs (78.2–122.7) |
| TypeScript `DELETE` with no `DELETE` export, `405` by the dispatcher |  13.9 µs (13.1–17.7) |
| Rust light `GET`, for reference                                      |  32.5 µs (31.0–34.8) |

Narrowing the exports would save 27 µs (Rust) to 66 µs (Go) on a request the route refuses anyway, and nothing on a request it serves. polyroute can't see which methods a Rust or Go handler accepts, so it would need a declaration from the user, and a wrong one would refuse valid requests. Not worth an API.

## A generated go.mod for a lone route.go: works, no speed change

Today a Go route needs its own `go.mod`, `go.sum`, and two `go get` commands. A prototype built a directory holding only `route.go`: Go's `-overlay` supplied a generated `go.mod` and `go.sum` without writing into the route's directory, and componentize-go got the SDK's WIT path and world with `-d` and `-w`, since it only reads `componentize-go.toml` when a `go.mod` exists on disk. The output matched the per-module build except for the module path.

| Build of the slug route             |      Warm build | Cold build (fresh `GOCACHE`) |
| ----------------------------------- | --------------: | ---------------------------: |
| Route's own module (today)          | 0.94–2.11 s (4) |             66.8, 61.5 s (2) |
| Generated go.mod through `-overlay` | 1.18–1.51 s (4) |             69.4, 56.8 s (2) |

It removes setup steps, not time, so it's left for its own change: it needs polyroute to pin and ship every dependency's checksums, and a rule for routes that do bring a `go.mod`.

## Typed clients from a schema: works, type-only

Farm.js's API client takes a route's response type from `GET.__types.response`. A Rust or Go route's `GET` is a plain `FetchHandler`, so the client returns `any`. A prototype generated `route.d.rs.ts` from a `route.schema.json` next to the route. TypeScript's `allowArbitraryExtensions` resolves `./route.rs` to it before polyroute's ambient `*.rs` module. `tsc` 5.9.3 against `@farm.js/core` 0.2.0-beta.2's `createAPIClient` then typed `data.primes` as `number` and rejected a misspelled field and a numeric `limit` query. Without the file, the response was `any` and the client didn't accept a `query` at all.

It changes no runtime code, so it's not a speed change, and the schema isn't checked against what the route returns. A real version would derive it from the route's types. It also needs a Farm.js fix first: `farm generate` run on its own lists only TypeScript routes, because its route manager checks for the polyroute plugin through a Vite dev server that the CLI doesn't start.

## WASI 0.3: runs, 11.6× the CPU

Rust 1.99.1 has no `wasm32-wasip3` target, so this was Go only. `go tool componentize-go -w bytecodealliance:wasi/wasip3 build` built the slug route against the SDK's P3 world, after componentize-go downloaded a patched Go 1.27.1 with `runtime.wasiOnIdle` (golang/go#76775): 7.1 MB, exporting `wasi:http/handler@0.3.0`. jco-transpile 0.24 transpiled it with the component model's async built-ins, and `@bytecodealliance/preview3-shim` 0.14.1 served `wasi:http/types@0.3.0` with polyroute's host for the rest. It returned the right body.

| Slug route, in process, 6 interleaved rounds, load average 2.6 to 2.9 |        CPU per request | Process memory |
| --------------------------------------------------------------------- | ---------------------: | -------------: |
| WASIp2 (polyroute today)                                              |     125.0 µs (106–316) |         165 MB |
| WASIp2, A/A                                                           |     124.1 µs (108–330) |         164 MB |
| WASIp3, JSPI                                                          | 1,447 µs (1,287–2,556) |         450 MB |
| WASIp3, without JSPI (one run)                                        |               3,374 µs |              – |

A profile of the P3 route put 32.5% of its time in V8 itself (JSPI stack switches among it), 25.4% in jco's async glue, 12.1% in garbage collection, 17.6% in the route's WebAssembly, and 1.3% in preview3-shim. The gap is jco's async runtime, not the shim or the guest, so a faster guest wouldn't close it. The P3 bindings also lack polyroute's cleanup patch, which shows up as `runtime.addspecial` in the profile. The two harnesses start their clocks at different points, so first-request times aren't compared.

## Rejected

| Change                                                     | Result                                                                                                                                                                                                                                                                                                                                                                                                      | Why rejected                                                                                                                              |
| ---------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| Rust `lto = true`, `codegen-units = 1`                     | Rust binaries 248–292 KB → 212–244 KB. CPU per request −6.7% to +2.4%                                                                                                                                                                                                                                                                                                                                       | Within noise. V8 compiles the Wasm again either way                                                                                       |
| Rust `+simd128` (with the profile above)                   | CPU per request +2% to +11%                                                                                                                                                                                                                                                                                                                                                                                 | Slower or noise; trial division doesn't vectorize                                                                                         |
| `wasm-opt -O3` on every core module                        | Output 25.9 → 23.1 MB (Python 18 → 16 MB, Go 6.8 → 6.2 MB, Rust about −35%). CPU per request: Rust +2% to +11%, Go +22%, Python +8.5%. No cold-start change                                                                                                                                                                                                                                                 | No speed gain. `--all-features` produced modules V8 rejects, and Python needs `--enable-extended-const`. Python takes minutes to optimize |
| A native Node addon (napi-rs)                              | Counting primes below 100,000: native Rust 3.5–3.9 ms, the Wasm route about 4.4 ms, plain JavaScript 5.3 ms                                                                                                                                                                                                                                                                                                 | 15–25% on compute, for a build tied to one OS and architecture, the same trade-off as the wasmtime runtime                                |
| Caching compiled Wasm                                      | `WebAssembly.compile` took 0.4 ms (Rust), 7.8 ms (Go), and 3.5 ms (Python); V8 compiles lazily                                                                                                                                                                                                                                                                                                              | Nothing to save. Node has no on-disk Wasm code cache                                                                                      |
| wstd 0.6.8                                                 | CPU per request: light +7%, primes to 10,000 −8%, primes to 100,000 −1%                                                                                                                                                                                                                                                                                                                                     | No speed difference, and its handler signature breaks every `route.rs`                                                                    |
| WASI 0.3 (Go)                                              | CPU per request 125 → 1,447 µs, process memory 165 → 450 MB                                                                                                                                                                                                                                                                                                                                                 | 11.6× slower through jco's async runtime. No Rust target yet                                                                              |
| Per-method exports                                         | Saves 27–66 µs on a refused request, nothing on a served one                                                                                                                                                                                                                                                                                                                                                | Needs a method declaration polyroute can't check                                                                                          |
| TinyGo `-gc=precise`, `-gc=leaking`                        | `precise` builds the same bytes as the default on `wasip2`. `leaking` (with `scheduler: "none"`): Go module 905 → 708 KB, CPU per request +0.7% (two default builds were 3.5% apart; 8 interleaved rounds, load average 27 to 35)                                                                                                                                                                           | No gain, and `leaking` never frees memory                                                                                                 |
| jco `importBindings`, `validLiftingOptimization`, `minify` | `"optimized"` and `"direct-optimized"` emit JavaScript that declares a trampoline twice. `"hybrid"` builds, and the Go route fails to instantiate because the host functions lack jco's `cabiLower` marker. `validLiftingOptimization`: CPU per request −8% to +6%, while two identical builds were up to 17.9% apart (6 interleaved rounds, load average 16 to 43). `minify`: CPU per request +22% to +99% | No gain, or broken. `validLiftingOptimization` also skips the checks the canonical ABI requires on values a guest returns                 |

## Where the remaining cost is

- **Light requests.** In process, the near-empty Rust route cost 32 to 147 µs of CPU per request depending on load, and the TypeScript twin 16 to 39 µs. A profile spreads that over jco's glue, the WASI host, wstd's executor, and undici's `Request` and `Response`, with no single hot spot. A 40,000-request profile of that route, sampled every 50 µs, splits it into jco's glue about 25%, polyroute's host about 18%, undici's `Request` and `Response` 15%, web streams 6%, and the guest's Wasm 6.5%; no polyroute function passes 2%. Removing polyroute's host entirely would make a light request at most about 1.2× cheaper.
- **Cold start.** Each Rust route ships about 300 KB of jco JavaScript for about 200 KB of Wasm, and every route bundles its own copy of jco's embedded runtime. Parsing that and starting the guest, not compiling Wasm, is what a first request waits for. For Go, TinyGo's smaller runtime is the one change here that moved it.
