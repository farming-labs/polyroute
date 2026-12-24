# 0063: Build Blood routes from core modules

Status: accepted, 2026-12-23. Experimental: Blood is in early pre-alpha.

## Context

[Blood](https://github.com/anomalyco/blood) 0.0.21 compiles to `wasm32-unknown-unknown` and `wasm32-wasip1`. It has no WASI 0.2 target, no WIT bindings generator, and its `extern service` declares an import by symbol only, so every import lands in the `env` module. polyroute runs components that export `wasi:http/incoming-handler@0.2`.

## Decision

- **The adapter is written in Blood**, in `packages/polyroute/blood`. The `polyroute` package is what a route uses. The `polyroute_entry` package declares the `wasi:http` functions it calls with their canonical ABI signatures, and exports `handle` and `cabi_realloc`.
- **polyroute renames the imports and exports.** `blood-component.ts` rewrites the names in the module's import and export sections from a table, then embeds the WIT world and wraps the module with the `componentEmbed` and `componentNew` functions of jco's own `wasm-tools`. An import outside the table fails the build and is named.
- **Each route has its own workspace and store**, under Vite's cache directory, with a copy of its files. A store belongs to one workspace: with a store shared by three routes, Blood built whichever route's workspace opened it first, whatever directory it ran in. A route's store takes about 80 MB as `du` counts it, of which all but about 15 MB are hard links to Blood's user-wide cache.
- **Dev builds with `--dev`.** Of a 541 ms rebuild after a one-line edit, Blood spent 1.3 ms checking the change and 449 ms in Clang and the linker, optimizing. `--dev` skips the optimizing and keeps overflow and bounds checks. `vite build` optimizes.
- **A superseded build runs again.** When two processes build one route, Blood fails the older with "source was superseded by a newer owner".
- **Requests are read on demand.** The method and URL are read for every request. Headers and the body are behind the `polyroute.Incoming` service, so the host calls happen only when a handler makes them, and the handler's signature says which it needs.
- **`handle` is one function**, as in Rust, not one per method as in Python. Finding which methods a file defines would take a parser for a language that still changes its syntax.

## Alternatives

- **`wasm32-wasip1` with the preview 1 adapter.** It would give routes stdio, and trap messages, but adds an adapter module and its imports to every route, and Blood links only `fd_read`, `fd_write`, and `proc_exit` there.
- **A C shim with `import_module` attributes.** `Ffi.c_sources` could compile one, and then every Blood route would build C.
- **Skipping the component model**, with a private ABI between Blood and the runtime. It would save jco's glue on each host call, and need its own host, on both runtimes, and its own tests. A component runs on every target polyroute already supports.

## Consequences

- Building a Blood route needs `blood`, Clang, and `wasm-ld`. Nothing more is needed to make the component.
- A Blood release can break the adapter. `BLOOD_VERSION` is the tested release, and a build that fails with another one says so.
- Blood routes can't send requests, and a trap has no message.
