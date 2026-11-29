# 0027: Let servers prepare routes before their first request

Status: accepted, 2026-11-28.

## Context

A route compiles its core modules and starts its instance when its first request arrives. Measured in-process, the first request after import took 23 ms for the example's Rust route, 54 ms for Go, and 56 ms for Python. Later requests took under 2 ms. For Go, compiling took 6.6 ms and instantiating 18 ms, most of it Go's runtime starting. For Python, compiling its 14 core modules took 24 ms.

A long-running server pays this on the first request to each route, after it already reports that it's ready. [0021](0021-prepare-vercel-routes-before-readiness.md) moved the same work before readiness for the private Vercel adapter. Nothing let other servers do it.

## Decision

Every route object gets `prepare(): Promise<void>`:

- **Reused instances.** It compiles the core modules and starts the instance the next request will use, then leaves that instance idle. If an instance is already running or starting, it resolves at once.
- **`"per-request"`.** It compiles the core modules. Each request still gets a new instance.
- **wasmtime.** It loads the addon and the route's machine code. The addon starts instances only inside a request, so the instance still starts with the first one.
- **Failure.** It rejects with the error the first request would get, such as `ROUTE_INSTANTIATION_FAILED` or `RUNTIME_UNAVAILABLE`. A failed start isn't kept, so the first request tries again, as it would without `prepare()`.

Routes still start lazily by default. Calling `prepare()` is up to the server or framework, because whether it helps depends on how the process starts:

- A long-running server should call it before it listens.
- Where an instance starts for a waiting request, as most serverless functions do, preparing every route adds their combined start time to that request, including routes it doesn't use. [0021](0021-prepare-vercel-routes-before-readiness.md)'s on-demand measurements show that cost.

## Verification

- `src/runtime/prepare.test.ts` checks four things with an instrumented instance. The prepared instance serves the next requests. A second `prepare()` starts nothing. A failed start rejects, and the next request starts the instance. `"per-request"` compiles once and instantiates per request.
- `test/build.test.ts` prepares a real Rust route twice, and its requests keep the instance's state.
- `test/wasmtime.test.ts` checks that `prepare()` rejects with `RUNTIME_UNAVAILABLE` while the machine code is missing and succeeds once it's back.

## Results

In-process, first request after importing the example's production build, each run in a fresh process. Medians of 3 runs on an Apple M1 with Node 24.21.0:

| Route      | Without `prepare()` | After `prepare()` |
| ---------- | ------------------: | ----------------: |
| Rust       |             23.1 ms |           17.6 ms |
| Go         |             54.3 ms |           24.0 ms |
| Python     |             55.6 ms |           30.7 ms |
| TypeScript |             15.5 ms |           12.9 ms |

Preparing the three routes together took 54 to 56 ms. Most of what remains on a prepared route's first request is V8 compiling the functions that request runs, in the bindings and in the route's WebAssembly. The TypeScript row includes Node loading its `Request` and `Response` implementation, which every first request pays.

## Consequences

- `WasiHttpRoute` has a new required member. Code that builds its own route objects to that type needs a `prepare` too.
- Starting wasmtime instances ahead of time needs a new addon method, and that's left for later.
- A server that awaits `prepare()` before it listens has no open handle yet, and Node doesn't count V8 compiling a module on its own threads as pending work. With the default lazy compilation the compile settled in each of 40 runs under load, but with `--no-wasm-lazy-compilation` Node exited with code 13 before any route compiled, Farm's `farm start` included. Each compile now holds a timer until it settles, and `test/build.test.ts` prepares every route in a fresh `node --no-wasm-lazy-compilation` process.
- Not verified: Linux, Windows, and Bun.
