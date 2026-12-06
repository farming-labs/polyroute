# 0026: Look up the guest's thread once per task when calling its realloc

Status: superseded by [ADR 0059](0059-transpile-with-jco-0-25.md), 2026-12-06. jco 0.25 no longer looks the thread up in each realloc call, and the rewrite is removed.

## Context

When jco lowers a string or a list into a guest, it asks the guest for memory by calling its `cabi_realloc`. jco 0.24 wraps every such call in a closure that does what the component model requires during a realloc: the guest may not call an import, and it gets fresh thread-local storage. To find the state it changes, the wrapper does this on every call:

- It looks up the component's async state in a `Map`.
- It copies the current-task register.
- It looks the guest's thread up in that state's thread table, which builds a result object.
- It creates a `restore` closure and spreads its arguments.

Each request header costs two calls, one for the name and one for the value. A browser request with 15 headers makes over thirty before the route's code runs, and lowering the response and other results adds more. A CPU profile of the example's routes put most of each `fields.entries` call in these wrappers. That call is 22% of the Rust route's time, 19% of Go's, and 10% of Python's. Replacing the wrapper with a bare call to `cabi_realloc`, which is not correct, cut instructions per request by 10% for Rust, 13% for Go, and 5% for Python. That is the most any change to the wrapper can save.

## Decision

`transpileRoute` rewrites jco's bindings so that each realloc has one wrapper per instance, declared next to the realloc. Each wrapper:

- Keeps the component's async state after looking it up the first time.
- Keeps the current-task register object and the thread it found for it. It looks the thread up again only when the register is a different object, or when the last lookup found no thread.
- Sets `mayLeave` to `false` and the thread's storage to `[0, 0]` for the call, and puts both back in a `finally`, as jco's wrapper does.

The code is in [`realloc-calls.ts`](../../packages/polyroute/src/realloc-calls.ts). Bumping `CACHE_FORMAT` makes routes transpiled before this change transpile again.

## Why the cached values are safe

- **The register.** jco never edits a register object. `withCurrentTaskMeta` and `setCurrentTaskMeta` install a new `{ taskID, threadID, componentIdx }` for each task, and put the previous object back, or `null`, when the task ends. So while the register is the same object, the task and thread it names are the same. A previous object that comes back belongs to a task that is still running, so its thread is still alive.
- **The thread.** The thread a register names doesn't change while that register is installed. A wrapper that found none, for example before a thread exists, looks again on the next call instead of keeping the miss.
- **The async state.** A component's state is created on first lookup and never replaced or removed. The rewrite checks that the bindings have exactly one write to that `Map`: the `set` in `getOrCreateAsyncState`.
- **The result.** The rewrite applies only to reallocs that jco assigns as `exports.cabi_realloc(...) >>> 0` (or `cabi_import_realloc`), which always return a number. jco's branch for a realloc that returns a promise can't run, so the wrapper leaves it out.

## When the rewrite doesn't apply

The patterns match jco 0.24's output exactly. If jco's register read, its async state writes, or a realloc's assignment don't match, the bindings keep jco's wrappers, which are correct and slower. A wrapper whose code doesn't match keeps jco's code, and the others are still rewritten. The build test checks the production bundle of the fixture app, which has Rust, Go, and Python routes, and fails if any of jco's wrappers is left.

## Verification

- `src/realloc-calls.test.ts` runs jco's wrapper and the rewritten one against the same calls. The calls cover a register that changes, a register that's cleared, a thread that isn't found, and a realloc that throws. Both give the guest the same `mayLeave` and storage during each call and leave the same state after it. The rewritten one looks the thread up 5 times where jco's does 9.
- The bundle test fails without the rewrite and passes with it.
- The full suite and `pnpm smoke` on both runtimes pass.

## Results

These are the example app's production builds, `main` against this change, on an Apple M1 with Node 24.21.0.

In process, `handle(new Request(...))` with 15 browser request headers and no sockets. These are medians of 8 alternating runs, each 3 rounds of 6,000 requests. The load average from other work was 15 to 20, so treat them as rough.

| Route                     |   `main` |     This change | Runs won |
| ------------------------- | -------: | --------------: | -------: |
| Rust, little work         |  73.9 µs |   67.4 µs (−9%) |      6/8 |
| Go slug                   | 166.8 µs |  153.3 µs (−8%) |      8/8 |
| Python stats              | 176.4 µs | 159.1 µs (−10%) |      7/8 |
| TypeScript slug (control) |   9.7 µs |          9.7 µs |        — |

Instructions per request change less with load. Each count is the difference between runs of 2,000 and 10,000 requests, from `/usr/bin/time -l`, as a mean of 2:

| Route                     |    `main` |      This change |
| ------------------------- | --------: | ---------------: |
| Rust, little work         | 1,131,000 |  1,098,000 (−3%) |
| Go slug                   | 2,153,000 | 1,904,000 (−12%) |
| Python stats              | 1,962,000 |  1,926,000 (−2%) |
| TypeScript slug (control) |   199,000 |          203,000 |

Over HTTP: `node scripts/bench.mjs --matched --rounds 10 --duration 3 --connections 10`, alternating builds each round, with a load average of 3 to 5. "Rounds won" counts the rounds where this change served more requests than `main`.

| Route             |       `main` |          This change | Rounds won | Its TypeScript twin |
| ----------------- | -----------: | -------------------: | ---------: | ------------------: |
| Go                |  8,275 req/s |  8,816 req/s (+6.5%) |      10/10 |               −0.4% |
| Rust, little work | 16,938 req/s | 17,480 req/s (+3.2%) |       9/10 |               +1.6% |
| Python            |  6,390 req/s |  6,507 req/s (+1.8%) |       7/10 |               −0.9% |

Go's p95 went from 2.3 ms to 2.2 ms. An earlier Go run measured 6,970 against 8,798 req/s, also 10 of 10 rounds. Measuring `main` against an identical copy of itself for Go gave −3.4%. Rust's and Python's HTTP gains are close to how far their TypeScript twins moved, so only Go's is clearly beyond noise.

## Consequences

- polyroute depends on one more piece of jco's output. Upgrading jco needs the bundle test to pass, as for [0002](0002-skip-sync-task-bookkeeping.md).
- If jco adds its own fast path for these wrappers, delete this rewrite.
- Not verified: Linux, Windows, the wasmtime runtime (which doesn't use jco), and provider deployments.
