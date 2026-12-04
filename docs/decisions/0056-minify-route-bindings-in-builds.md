# 0056: Minify route bindings in builds

Status: accepted, 2026-12-04.

## Context

Each route bundles its own copy of the JavaScript bindings jco generates for its component: jco's embedded runtime, then an `instantiate` function with one trampoline per host import, lifting and lowering that import's types for that component's memories and handle tables. jco prints them with tabs, long local names, and debug branches, and Vite doesn't minify an SSR build unless the app asks it to. Nitro's presets and Wrangler don't minify the server either, so the bindings reach Node and Workers as jco printed them.

In the polyglot example's `vite build`, the bindings were 2,363 KB of its 2,419 KB `server.js`: 262 KB for the Rust primes route, 377 KB for the Go slug route, and 1,079 KB for the Python stats route. Node parses all of them when the server starts, and on Cloudflare they count against the Worker's compressed size limit.

## Decision

`vite build` minifies each route's bindings when it loads them, with oxc-minify and the options jco's own `minify` uses: `module: true`, `compress: { target: "es2019" }`, and `mangle: { keepNames: true }`.

- **Names stay.** `keepNames` keeps function and class names, so jco's errors and resource classes keep theirs in messages and stack traces, and so do the trampolines (`_trampoline<n>`). Locals such as handle tables and jco's task contexts get short names.
- **Dev doesn't change.** It serves the bindings as jco printed them and polyroute rewrote them, so they stay readable while debugging a route.
- **The cache doesn't change.** polyroute's rewrites match jco's printed output, and the transpile cache keeps that output. The build minifies after both, so a cached route needs no new transpile.
- **No new install.** jco-transpile already depends on `oxc-minify` `^0.151.0`; polyroute declares the same range.

## Alternatives

- **jco's `minify` option.** It minifies before polyroute's rewrites, which look for jco's printed output, so none of them would apply.
- **Leaving it to the app's bundler.** An app can set `build.minify` for its server build, but Vite's default for SSR is off, as is Nitro's, and the bindings are generated code no one reads in production.
- **Sharing jco's embedded runtime between routes.** About 137 KB of each route's bindings in the example is jco runtime that's identical across its routes. jco 0.24 creates that runtime's state per instantiation, so routes might share one copy, but that depends on how jco lays out its output. It's left for later.

## Verification

- `test/build.test.ts` checks that the built entry's bindings no longer contain `_jcoTaskCompatImportContext`, a local of jco's `instantiate`, and still contain `class ComponentAsyncState` and `_trampoline` names. Every route test in that file, `outbound.test.ts`, `core-module-imports.test.ts`, and `workers.test.ts` runs routes from minified output, including routes that send requests with JSPI, Python, Go, and routes on worker threads. `test/dev.test.ts` checks that dev serves the bindings unminified. The tests that check polyroute's rewrites of jco's output read the transpiled bindings instead of the built entry.
- The polyglot example's `server.js`, built with Vite 8.3.8 and its default `build.minify: false` for SSR: 2,477 KB and 288.8 KB gzipped before, 1,805 KB and 251.6 KB after. Rolldown prints the minified bindings on separate lines, so the result is larger than oxc-minify's output. Per route, before and after, gzipped in parentheses: Rust primes 262 KB (36.0) to 185 KB (31.2), the outbound Rust relay 379 KB (47.6) to 265 KB (41.1), Go slug 377 KB (44.6) to 269 KB (38.7), and Python stats 1,079 KB (92.7) to 799 KB (82.9).
- Starting that server on an Apple M1 with Node 24.21.0, median of 15 alternated runs: 63.0 ms to listening before, 59.9 ms after. The first request to the Rust, Go, and Python routes took the same time with either build (14, 39, and 41 ms).

## Consequences

- A server's bundle is about 27% smaller, and gzipped about 13%, for every app with native routes, and Node starts it about 3 ms sooner with the example's five routes.
- A stack frame inside the bindings shows a short name for a local, but function and class names stay. `JCO_DEBUG` works as before.
- Minifying a route's bindings takes 10 to 35 ms of each build.
