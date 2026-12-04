# 0057: Limit the route caches

Status: accepted, 2026-12-04.

## Context

polyroute keeps two caches keyed by a component's content hash, in Vite's cache directory (`node_modules/.vite/polyroute`): `transpiled/`, one JSON file per transpiled route, and `cwasm/`, wasmtime's machine code per route. An entry holds the route's core modules, so a transpiled Rust route takes about 0.7 MB, a Go route 10 MB, and a Python route 26 MB. Nothing removed an entry, so every edit to a route added one for good.

Python made it worse. componentize-py 0.25 doesn't build the same component twice from the same sources ([componentize-py#247](https://github.com/bytecodealliance/componentize-py/issues/247): its pre-initialization snapshot differs between runs), so every build of a Python route, and every dev server start, transpiles it again and adds an entry that no later build reads. Five builds of the polyglot example left 145 MB in `transpiled/`, and one run of polyroute's own tests left 565 MB.

The wasmtime cache also read each entry whole on a hit, only to check that it was there; the build reads it again when it writes the output.

## Decision

- **Each of the two caches keeps up to 512 MiB.** After writing an entry, polyroute removes the least recently used entries until the rest fit.
- **An entry's modification time is its last use.** A build or dev server that reads an entry sets it to now.
- **A process keeps the entry each of its routes uses.** A build doesn't remove what it's about to read again, such as the machine code it copies into the output, and a dev server doesn't remove a route it's serving. It's one entry per route, so the ones a dev server's earlier edits wrote can go.
- **Pruning never fails a build.** An entry that's gone or can't be removed, for example one another process holds open on Windows, is skipped. Files another process is still writing end in `.tmp`, and pruning leaves them alone.
- **The wasmtime cache checks for an entry with `stat`** instead of reading it.

## Alternatives

- **Removing entries unused for some time.** That doesn't bound a day of edits to a Python route, at 26 MB a save.
- **One entry per route.** Dev and build can each need their own entry for a route (Go and TinyGo, jco and wasmtime), and processes building at once would have to share an index.
- **Not caching Python routes.** No build reads a Python route's entry today, but builds will once componentize-py's output is reproducible.
- **Caching Python builds by their inputs.** componentize-py also reads the active virtual environment's `site-packages`, so a key made from the inputs polyroute knows about could serve a stale component.
- **An option for the limit.** 512 MiB holds about 20 Python routes, or 50 Go routes. An option can come when a project needs more.

## Verification

- `src/cache.test.ts` checks the policy: the least recently used entries go first until the rest fit, an entry a route uses in this process stays however old it is, it can go once the route uses another, other files and `.tmp` files are ignored, a missing directory is fine, and using an entry makes it the newest.
- `test/cache.test.ts` transpiles a Rust route into a cache that already holds an old entry as large as the limit, and the old entry is gone afterwards. Reading the route again from the cache makes it the most recently used. `test/wasmtime-cache.test.ts` checks the same limit for machine code. All three fail without the change.
- Building the polyglot example 24 times in a row from an empty cache, on an Apple M1 with Node 24.21.0: `transpiled/` grew by one Python entry, about 25 MB, per build, from 37 MB after the first to 508 MiB in 24 entries after the 20th, and stayed at 508 MiB through the 24th. The three Rust entries (0.7 to 0.8 MB) and the Go entry (10 MB) stayed, and those routes kept building from the cache in 57 to 454 ms; only older Python entries went. Each build took 4 to 5 s throughout.

## Consequences

- Vite's cache directory holds at most about 1 GiB of polyroute's transpiled routes and machine code, plus the entries running processes are using.
- A project whose routes need more than 512 MiB of entries transpiles some of them again when it alternates between dev and build.
