# 0052: Export a `QUERY` handler

Status: accepted, 2026-11-30.

## Context

A route module exports its fetch handler as `fetch` and again under `GET`, `HEAD`, `POST`, `PUT`, `PATCH`, `DELETE`, and `OPTIONS`, for frameworks that look up a handler per method. Farm is one: it builds a route's endpoints from the exports named in its method list, `GET`, `HEAD`, `QUERY`, `POST`, `PUT`, `DELETE`, `PATCH`, and `OPTIONS` (`API_ROUTE_METHODS` in `@farm.js/core`). A TypeScript route there can export `QUERY`, the safe method with a body that carries a query. A Rust, Go, or Python route couldn't be reached with it: the module had no `QUERY` export, so Farm registered no endpoint for it, though the route's handler gets every method it's sent.

A Python route had the same gap inside the guest. `polyroute.py` dispatches to functions named after the seven methods, so `def QUERY` was ignored and a `QUERY` request got `405`.

## Decision

The route module exports the fetch handler under `QUERY` too, between `HEAD` and `POST`, in Farm's order, and `modules.d.ts` declares it for `.rs`, `.go`, `.py`, and `.wasm` routes. A Python route's `def QUERY` handles `QUERY` requests, and a route that defines one lists it in the `allow` header of a `405`.

Other methods, such as `PURGE`, still reach a route only through `fetch`, and a Python route still answers them with `405`. A function named after one isn't called: a module's uppercase names aren't all handlers (an imported class such as `UUID` is one too), so dispatching to any of them would let a request call whatever the module imports.

## Verification

- `test/build.test.ts`: a Rust route's module exports `fetch` under all eight names, and its `QUERY` export answers a `QUERY` request with the route's own `method=QUERY`. On main, `QUERY` is `undefined`.
- `test/build.test.ts` (jco) and `test/wasmtime.test.ts`: the Python echo route's `def QUERY` answers a `QUERY` request with the body it parsed, wrapped as `{"query": ...}`, and the route's `405` lists `GET, HEAD, POST, QUERY`. On main, the request gets `405`.

## Consequences

- In Farm, a `QUERY` request to a Rust, Go, or Python route now reaches the route, which handles it as it handles any method it's sent.
