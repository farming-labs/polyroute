# 0053: Run routes on worker threads

Status: accepted, 2026-12-01. Experimental: `experimental.workers`.

## Context

A route's WebAssembly runs on the server's main thread. jco's bindings call into it synchronously, so a request that computes for milliseconds holds the event loop for that long. Every other request on the server waits, TypeScript routes included, and a route can't use a second core however many requests are queued for it.

In a Farm.js production server with 10 connections counting primes below 100,000 in Rust, a TypeScript route probed every 5 ms answered at 24 to 72 ms p50. The [performance round](../benchmarks/2026-12-01-route-performance-round.md) tried eight other changes, including compiler settings, wasm-opt, a native addon, and TinyGo, and none of them moved that number. They make a route's own work cheaper or smaller, but the route still runs on the main thread.

## Decision

`experimental.workers` runs the routes it lists on worker threads in `vite build` output:

```ts
polyroute({ experimental: { workers: { routes: ["app/api/primes/route.rs"], threads: 2 } } });
```

- **A worker route compiles to a pool.** Its module calls `createWorkerPool` from `@farming-labs/polyroute/runtime/workers` instead of `createWasiHttpHandler`. The pool sends each request to its least busy thread. It starts a new thread only while every thread is busy and the pool has room.
- **Each thread runs the existing handler.** The build emits one chunk per worker route that calls `serveRouteWorker`, which wraps `createWasiHttpHandler` with the same options an in-process route gets: instances, per-language limits, and the outbound policy. Instances, traps, and errors behave as they do in-process, per thread.
- **The chunk is found relative to the code that starts it.** Vite renders `import.meta.ROLLUP_FILE_URL_*` in a server build as a public URL (`/assets/...`), so the route module carries a placeholder that `renderChunk` replaces with the worker chunk's path relative to its own chunk. `generateBundle` writes the route's core modules next to the worker chunk, as it does for any chunk that loads a route.
- **Requests and responses cross as plain data.** The method, URL, header list, and body go to the thread, with the body's buffer transferred. The status, header list, and body come back the same way. `set-cookie` fields stay separate. An error crosses as its name, message, and `PolyrouteError` code, and is thrown again with the same code and message.
- **Idle threads don't keep the process alive.** A thread is `unref()`'d while it has no request in flight.
- **Failure is explicit.** A thread that exits or fails to load rejects the requests it was serving with `ROUTE_WORKER_FAILED` and leaves the pool. The pool starts a replacement the way it starts any thread: when a request arrives while every remaining thread is busy. `close()` stops the threads, and later requests throw.
- **Options fail closed.** `routes` must list route files, and a build fails with `INVALID_OPTIONS` when a listed file doesn't exist under Vite's `root`. The check uses files rather than the routes a build loads, because each build environment loads only its own routes. `threads` must be a positive integer. Combining `workers` with `experimental.runtime: "wasmtime"` throws, because the wasmtime runtime's addon and its own outbound workers haven't been checked in worker threads.

## Alternatives

- **Every route on workers by default.** Rejected. Each request through a pool costs two messages. In one prototype run on a loaded M1, the light Rust route served 13,655 to 18,343 requests per second through a pool against 24,879 on the main thread. An idle-host run is still pending, but the per-request cost doesn't depend on load. `workers: true` stays available.
- **One pool shared by all worker routes.** Fewer threads in total, but every thread would load every worker route, and a slow route would queue behind another. Per-route pools keep each route's memory and queue separate. A shared pool can come later without changing the option.
- **Workers in dev.** A worker can't load Vite's virtual modules or TypeScript sources, so dev would need a second way to produce the worker module. Dev serves routes on the main thread, as `experimental.runtime: "wasmtime"` does, and logs that once.

## Verification

- `test/workers.test.ts` builds Rust fixtures with `experimental.workers`, imports the output, and checks the chunks: the pool replaces the in-process handler, each worker chunk's core modules exist beside it, and the output imports only `node:` builtins and its own chunks. It then checks behavior: concurrent requests spread over two threads, each with its own instance (`[1, 1, 2, 2, 3, 3, 4, 4]`), state persists within a thread, and GET, POST, HEAD, 204, and 205 come back as they do in-process. `ROUTE_ERROR` and `ROUTE_TRAPPED` keep their codes and messages, and a trapped instance is replaced. Pool tests cover a thread that exits mid-request, a thread that can't load, `close()`, and invalid `threads`. Option tests cover each invalid value, a build whose listed route doesn't exist, and a build that lists a route it doesn't load.
- `pnpm smoke --workers` and `pnpm smoke:packed --workers` build the example with every Rust, Go, and Python route on worker threads, from the workspace and from the packed tarball, check that the build wrote a worker chunk for each, and pass all 15 HTTP checks, including Go, Python, and the Rust relay route's outbound request through JSPI. CI runs the packed check.
- A Farm.js 0.2.0-beta.2 app with the packed tarball built with `farm build --preset node-server`. The worker chunk, its core modules, and the shared runtime chunk land in `.output/server/farm-ssr/assets/`, and the server answers through the pool.

## Consequences

- A compute-heavy route no longer holds every other request on the server, and it can use as many cores as its pool has threads while they're idle. The evidence is one Apple M1 under a load average of 2.6 to 13. The latency result held in every round. Throughput didn't: at load average 6, single rounds ranged from 0.77× to 2.39× the main thread. An idle-host throughput run is still pending.
- Memory grows with the thread count: every thread holds its own instances and its own copy of the route's JavaScript glue. An outbound route's limit of 32 concurrent requests applies per thread, so a pool can hold 32 instances per thread.
- A worker route's light requests cost more than on the main thread.
- Global state is per thread, so a route that counts or caches sees one count or cache per thread.
