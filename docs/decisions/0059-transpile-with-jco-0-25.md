# 0059: Transpile routes with jco 0.25 and its sync fast path

Status: accepted, 2026-12-06.

## Context

polyroute pinned `@bytecodealliance/jco-transpile` to `^0.24.0`. jco-transpile 0.25.0, released on 2026-11-30, changes the bindings it generates:

- **Its runtime is renamed.** The functions it embeds are `$cm$*` instead of `__jcoEmbeddedRuntime$*`, and several of the code shapes polyroute's rewrites match are different. With 0.25 and no other change, none of polyroute's rewrites applied, and nine build tests failed: the canaries those rewrites have for a jco release that changes its output.
- **`perfSyncFastPath`.** jco can now call a component's synchronous exports and imports without creating a task for each call, which is what [ADR 0002](0002-skip-sync-task-bookkeeping.md) does with a rewrite, and it covers exports as well. It applies only where that can't be observed. jco reports why a component isn't eligible, and a component that uses JSPI isn't: `JSPI async imports or exports were requested`.
- **`runtimeProfile`.** The default, `checked`, leaves jco's debug logs out of the bindings, so they no longer read `JCO_DEBUG` on every call. `debug` keeps them, and reads `JCO_DEBUG` when an instance is created.
- **Realloc and byte lists.** jco calls a guest's realloc through a guard that sets `mayLeave` and fresh context slots, without the thread lookup [ADR 0026](0026-look-up-realloc-threads-once-per-task.md) took out of each call. It lifts a `list<u8>` through a view, with `new Uint8Array(memory.buffer, ptr, len).slice()`, as the rewrite in [ADR 0031](0031-copy-route-bodies-once.md) did.
- **A scheduler for suspended calls.** A call that JSPI suspended resumes on the next macrotask, and jco gets there with a new `MessageChannel` each time.

Every route in polyroute's fixtures and the example, in Rust, Go, and Python, is eligible for the fast path, except those that send outbound requests, which use JSPI ([ADR 0003](0003-outbound-http-with-jspi.md)).

## Decision

polyroute depends on `^0.25.0` and transpiles every route with `perfSyncFastPath: true`. jco generates the fast path for the routes that can take it and its usual code for the rest.

- **Debug logs.** A route is transpiled with jco's `debug` profile when `JCO_DEBUG` is set while it's transpiled, and with `checked` otherwise. The profile is part of the cache key. jco's debug bindings log when an instance is created while `JCO_DEBUG` is set, so the rewrite that read it once per route is removed.
- **Sync imports of JSPI routes.** ADR 0002's rewrite stays for routes jco can't put on the fast path. It now calls `$cm$checkMayLeave`, and only applies when the bindings declare it at the top level; jco's debug runtime keeps it inside a function, so a debug route keeps jco's code. jco 0.25 also has a fast path of its own inside `_lowerImportBackwardsCompat`, which calls the import directly when the guest's task is the current one.
- **Header lists.** [ADR 0028](0028-copy-header-lists-in-one-pass.md)'s rewrite is ported to 0.25's lowering, and is simpler: it calls jco's guarded realloc for each allocation, as jco does, instead of setting `mayLeave` and the thread's storage itself. It still checks the list first, writes each ASCII name's bytes directly, copies each value with one `set`, and writes pointers and lengths through one view. It only applies when every assignment to the realloc is jco's guarded one, whose result is an unsigned number.
- **Suspended calls resume with `setImmediate`.** `$cm$onNextMacrotask` calls `setImmediate` where it exists, and jco's `MessageChannel` code otherwise. Both run the callback on a later turn of the event loop, and jco's own fallback is `setTimeout(callback, 0)`.
- **The `_createdReps` fix** in `transpile.ts` matches 0.25's `trackRep && table._createdReps.add(rep);`. Nothing reads the Set in 0.25 either.
- **Removed:** the realloc rewrite (`realloc-calls.ts`, ADR 0026) and the byte-list rewrite (`byte-lists.ts`, part of ADR 0031), since jco 0.25 does both. ADR 0031's host changes stay.

[ADR 0058](0058-share-jco-runtime-between-routes.md)'s sharing works on the renamed runtime without changes.

## Alternatives

- **Staying on 0.24.** Every fix jco makes from here on would need a backport, and the rewrites would keep growing. 0.25 also traps on handle indices with bit 31 set and has other fixes to the component model's checks.
- **Dropping the rewrites jco's fast path doesn't cover.** With none of them, a request to the example's relay route, which sends one outbound request, took 38% more instructions than on `main`, and a Rust request with browser headers 9% more.
- **Keeping the header rewrite's own `mayLeave` handling.** It would save a guard per realloc, but it would have to copy jco's context-slot handling, which 0.25 changed. Calling jco's realloc keeps the guest's view of each call jco's by construction.

## Verification

- `src/field-entries.test.ts` runs jco 0.25's lowering, with its realloc guard, utf8 encoder, and `DataView` cache, and the rewritten one against a real `WebAssembly.Memory`. It compares every realloc call, the `mayLeave` and context slots the guest sees during it, every write to `mayLeave`, the error, the state after, and the memory's bytes. The cases cover browser headers (an empty value, an empty name, a non-ASCII value, a value that is a view into a larger buffer), an empty list, memory growth at the first, second, third, and sixth call, every fallback, and a realloc that returns a misaligned or out-of-bounds pointer for the list, a name, or a value, and a return pointer past the end of memory.
- `test/build.test.ts` checks the server entry's bindings: no import is lowered through jco's task runtime and the only tasks are Go's start functions; there are no debug logs; every header list goes through the rewrite; every byte list is lifted through a view; no `_createdReps.add` is left; and every route's `$cm$onNextMacrotask` tries `setImmediate` first. The last check fails without the change. `test/outbound.test.ts` checks that every import of the Rust, Go, and Python outbound routes that can't suspend skips jco's task runtime, and sends real requests through them. The `JCO_DEBUG` test builds a route with it set and checks that it logs, and that a route built without it doesn't.
- The full suite passes, and so does `pnpm smoke`.

## Results

These are `main` (cc02f9a) against this change on an Apple M1 with Node 24.21.0 and Vite 8.3.8, with the example app. Other work held the load average at 13 to 36, which made timings and throughput unusable: a TypeScript control route's throughput varied 3.5 times between rounds. Instruction counts change less with load.

Sizes of the example's `server.js`, which Vite leaves unminified for SSR while polyroute minifies each route's bindings, in KB of 1,024 bytes:

| Part of `server.js`            |          `main` |     This change |
| ------------------------------ | --------------: | --------------: |
| Rust primes route              |           112.8 |            94.0 |
| Rust shout route               |           115.9 |            96.6 |
| Rust relay route (JSPI)        |           179.2 |           188.3 |
| Go slug route                  |           195.1 |           199.2 |
| Python stats route             |           727.1 |           653.5 |
| jco's runtime the routes share |            90.6 |            61.9 |
| Whole file (gzipped)           | 1,477.5 (179.8) | 1,350.5 (177.7) |

Instructions the server process retires per request, from `/usr/bin/time -l`: the difference between runs of 200 and 1,700 sequential requests over HTTP, divided by 1,500, median of three runs, seven for Go. Node's `fetch` sends 7 request headers; the second group sends 17, like a browser.

| Route                            | Headers |    `main` |       This change |
| -------------------------------- | ------: | --------: | ----------------: |
| Rust, little work                |       7 | 1,206,000 | 1,183,000 (−1.9%) |
| Rust shout, with a body          |       7 | 1,387,000 | 1,346,000 (−3.0%) |
| Go slug                          |       7 | 2,105,000 | 1,965,000 (−6.7%) |
| Python stats                     |       7 | 2,185,000 |         2,188,000 |
| Rust relay, one outbound request |       7 | 2,627,000 | 2,666,000 (+1.5%) |
| Rust, little work                |      17 | 1,414,000 |         1,411,000 |
| Go slug                          |      17 | 2,603,000 | 2,582,000 (−0.8%) |
| Python stats                     |      17 | 2,506,000 |         2,511,000 |

Go's seven runs spread from 1,989,000 to 2,228,000 on `main` and from 1,918,000 to 1,978,000 with this change. The builds in between, measured the same way:

- jco 0.25 with the fast path and none of polyroute's rewrites: the relay route took 3,704,000 against `main`'s 2,687,000 (+38%), and Rust with 17 headers 1,546,000 against 1,419,000 (+9%).
- With the sync-imports rewrite ported, the relay route took 2,996,000 against 2,631,000 (+14%). A CPU profile showed `MessageChannel`, `postMessage`, and `$cm$onNextMacrotask`, which `main` doesn't call. With `setImmediate` in their place, it took 2,742,000 against 3,064,000 without it, and 2,686,000 on `main`.
- With the header rewrite ported, Rust with 17 headers took 1,410,000 against 1,439,000.

## Consequences

- polyroute carries four rewrites of jco's output instead of six. The sync-imports rewrite applies only to routes that send requests, and only those routes use the scheduler the `setImmediate` change rewrites.
- Routes are smaller in the example: each Rust route by about 19 KB, the Python route by 74 KB, and the runtime the routes share by 29 KB. The Go route grows by 4 KB and the relay route by 9 KB. Gzipped, the whole server is 2 KB smaller.
- A request costs about the same as before: from 3% fewer instructions to 1.5% more, and 6.7% fewer for Go.
- `JCO_DEBUG` has to be set when a route is transpiled, for `vite build` or the dev server, as well as when it runs.
- A route that sends requests resumes its suspended calls with `setImmediate` where it exists, as on Node, and with jco's `MessageChannel` elsewhere.
