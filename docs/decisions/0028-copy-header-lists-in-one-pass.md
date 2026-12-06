# 0028: Copy each list of header fields into the guest in one pass

Status: accepted, 2026-11-28. [ADR 0059](0059-transpile-with-jco-0-25.md) ports it to jco 0.25, where it calls jco's guarded realloc instead of setting `mayLeave` and the thread's storage itself.

## Context

A route reads its request headers through `fields.entries`, which returns a `list<tuple<string, list<u8>>>`. jco 0.24 lowers that list into the guest one header at a time:

- It asks the guest for the list's memory, then for each name and each value, by calling `cabi_realloc` through the wrapper from [0026](0026-look-up-realloc-threads-once-per-task.md). Each call sets `mayLeave` to `false` and the thread's storage to `[0, 0]`, then puts both back. `mayLeave` is a `WebAssembly.Global` behind an accessor, so each of those writes crosses into the engine.
- It encodes each name with its general UTF-8 encoder, which measures the string, calls the realloc and encodes into a new view.
- It copies each value through two new `Uint8Array` views, and writes each pointer and length through a `DataView` lookup.

A browser sends about 15 headers, so that is over 30 realloc calls and 60 `mayLeave` writes before the route's code runs. Counting instructions with 15 headers and with 2 puts the cost at about 17,000 instructions per header for the Rust route after 0026. Removing the remaining per-call bookkeeping alone saved 2 to 3%, so the cost is in the per-header work, not in any one wrapper.

## Decision

`transpileRoute` rewrites jco's lowering of `fields.entries` so that each instance has one function that copies the whole list:

- It checks the list first. Every entry must be a `[string, Uint8Array]` pair with an ASCII name, and the memory must not be shared. Anything else returns `false` before any realloc, and jco's loop, which stays in the bindings, copies the list instead.
- It sets `mayLeave` to `false` once for the list and puts it back in a `finally`. It gives the thread fresh `[0, 0]` storage before every realloc, as jco does, and puts the previous storage back at the end.
- It calls the realloc in jco's order, with jco's sizes and alignments: the list, then for each entry the name (skipped when empty, as jco skips it) and the value.
- It writes each name's bytes directly, copies each value with one `set`, and writes each pointer and length as it goes.

The code is in [`field-entries.ts`](../../packages/polyroute/src/field-entries.ts). Bumping `CACHE_FORMAT` makes routes transpiled before this change transpile again.

## Why it's safe

- **The guest's heap is the same.** The guest sees the same realloc calls, with the same arguments, in the same order. It can't tell how the host filled the bytes between them.
- **`mayLeave` stays `false` between reallocs.** The guest can only notice `mayLeave` by calling an import, and it can only run while the host is inside one of its exports. Between two reallocs only host code runs, so keeping the flag `false` there changes nothing the guest can see. It is put back before the call returns, including when a realloc throws.
- **Memory growth.** A realloc can grow the memory, which detaches the old `ArrayBuffer`. The function keeps one view and makes a new one whenever the old one reports a length of 0.
- **Errors.** It checks each result the way jco does, with the same messages, and writes each pointer and length before the next realloc. So a misaligned or out-of-bounds result fails at the same point, with the same error and the same bytes written. A name that doesn't fit makes the same view jco would, so it fails with the same V8 error.
- **Pointers.** It calls jco's `realloc`, which returns `exports.cabi_realloc(...) >>> 0`. 0026 only rewrites reallocs assigned that way, and this rewrite needs 0026's wrapper, so every pointer is unsigned, as in jco's loop.
- **Header names.** undici and Node only hand over ASCII header names, so the ASCII check costs one loop and keeps the fallback for anything else.

## When the rewrite doesn't apply

The pattern matches jco 0.24's output after 0026's rewrite, exactly. The realloc wrapper must be 0026's, and the memory must be declared next to the realloc. If any of that doesn't match, the bindings keep jco's loop, which is correct and slower. The build test checks the production bundle of the fixture app, which has Rust, Go, and Python routes, and fails unless every `fields.entries` lowering goes through the rewrite.

## Verification

- `src/field-entries.test.ts` runs jco's lowering and the rewritten one against a real `WebAssembly.Memory` with the same realloc, and compares every realloc call, the `mayLeave` and storage the guest sees during it, the error, the state after, and the memory's bytes. The cases cover browser headers, an empty list, memory growth at the first, second, third and sixth call, every fallback (a non-ASCII name, an array value, a `Uint16Array`, a numeric name), and a realloc that returns a misaligned or out-of-bounds pointer. jco's lowering writes `mayLeave` twice per realloc; the rewrite writes it twice per list.
- The bundle test fails without the rewrite (`expected +0 to be 9`) and passes with it.
- The full suite passes (329 passed, 3 skipped), and so does `pnpm smoke` on jco. The wasmtime runtime doesn't use jco's bindings, so this change doesn't reach it.

## Results

These are `main` against this change on an Apple M1 with Node 24.21.0. The load average from other work was 6 to 17, so the timings are rough. Instruction counts change less with load.

In process, `route.fetch(new Request(...))` and reading the body, with no sockets. The routes are the example's: Rust primes with a limit of 2, Go slug, and Python stats. Each is a median of 6 alternating runs, each 3 rounds of 8,000 requests for Rust and TypeScript and 3,000 for Go and Python, with 15 browser request headers:

| Route                             |   `main` |     This change | Runs won |
| --------------------------------- | -------: | --------------: | -------: |
| Rust, little work                 |  44.7 µs |  36.4 µs (−19%) |      5/6 |
| Go slug                           | 181.3 µs | 128.2 µs (−29%) |      5/6 |
| Python stats                      | 143.3 µs |  135.6 µs (−5%) |      4/6 |
| TypeScript, little work (control) |   8.9 µs |          9.0 µs |      2/6 |

Instructions per request, the difference between runs of 5,000 and 25,000 requests from `/usr/bin/time -l`, as a mean of 2:

| Route                | Headers |    `main` |     This change |
| -------------------- | ------: | --------: | --------------: |
| Rust, little work    |      15 |   534,000 |  443,800 (−17%) |
| Rust, little work    |       2 |   312,600 |         311,400 |
| Go slug              |      15 | 1,438,000 | 1,322,000 (−8%) |
| Go slug              |       2 |   895,300 |         897,100 |
| Python stats         |      15 | 1,482,300 | 1,356,400 (−8%) |
| Python stats         |       2 | 1,220,300 | 1,200,400 (−2%) |
| TypeScript (control) |      15 |   146,200 |         146,500 |

With 2 headers there is almost nothing to copy, so the change does nothing there. The per-header cost for Rust drops from about 17,000 to about 10,200 instructions.

Over HTTP: `node scripts/bench.mjs --no-build --matched --rounds 10 --duration 3 --connections 10`, with `main`'s build as `--baseline`, alternating builds each round. Node's `fetch` sends 7 headers, and 9 for the Python `POST`. The load average rose from 6 to 17 during the run.

| Route             |       `main` |          This change | Rounds won | Its TypeScript twin |
| ----------------- | -----------: | -------------------: | ---------: | ------------------: |
| Rust, little work | 14,712 req/s | 16,018 req/s (+8.9%) |       8/10 |               +2.9% |
| Go                |  6,641 req/s |   8,416 req/s (+27%) |       9/10 |               −8.8% |
| Python            |  5,927 req/s |  6,258 req/s (+5.6%) |       7/10 |               −0.7% |

Go's p95 went from 3.1 ms to 2.3 ms. Go's time drops much more than its instruction count, in process and over HTTP, and its TypeScript twin moved −8.8% in the same run. Take the Go timings as noisy until a quieter machine repeats them; the instruction counts are the firmer number.

## Consequences

- polyroute depends on one more piece of jco's output, and on 0026's rewrite running first. Upgrading jco needs the bundle test to pass, as for [0002](0002-skip-sync-task-bookkeeping.md) and 0026.
- Only `fields.entries` gets the one-pass copy. Other lists of strings are rare on a request's path. Add them here if a profile shows them.
- If jco lowers these lists in one pass itself, delete this rewrite.
- Not verified: Linux, Windows, provider deployments, and an A/A run of the HTTP bench for this change.
