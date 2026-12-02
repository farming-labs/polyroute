# Worker threads for compute-heavy routes

## Environment and method

Apple M1 (4 performance and 4 efficiency cores), 16 GB, macOS (Darwin 25.2.0), Node 24.21.0, rustc 1.99.1, Go 1.27.4, TinyGo 0.45.0, binaryen 133, wasm-tools 1.263.0. Other processes held the load average between 2.6 and 39 during the round; each result gives its own. The tables give ranges across interleaved rounds. Every response body was checked. No samples were discarded.

- **Latency under mixed load, over HTTP.** A server process and a client process. The client keeps 10 connections busy counting primes below 100,000 in Rust while one more loop calls a light TypeScript route, then waits 5 ms, for 4 seconds after a 1-second warmup. Four rounds alternate which build goes first.
- **Throughput.** The same 10 connections on the heavy input alone, 3 seconds after a 1-second warmup.

The mixed-load and throughput harnesses that produced these tables aren't checked in. From the repository root, `pnpm --filter polyroute-example-polyglot build --mode workers` builds the example with every Rust, Go, and Python route on worker threads, and `node scripts/bench.mjs --no-build --baseline <file>` then measures that build over HTTP alongside another build's `dist/server.js`, alternating rounds. Without `--no-build`, the script rebuilds the example without workers first. It measures the Rust, Go, Python, and light TypeScript routes; `--matched` adds primes to 100,000 and each route's TypeScript counterpart.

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

A light request gets slower. Through the prototype pool, the Rust route with almost no work served 13,655 to 18,343 requests per second on 1 to 6 threads, against 24,879 on the main thread: each request costs a message to the thread and back. That's why the option lists routes instead of moving all of them.
