# 0031: Copy route bodies once

Status: accepted, 2026-11-29. [ADR 0059](0059-transpile-with-jco-0-25.md) removes the byte-list rewrite, since jco 0.25 lifts byte lists through a view itself. The host changes stay.

## Context

A response body took four copies to get from a route's memory into a `Response` on jco:

1. jco 0.24 lifts the `list<u8>` a guest passes to `output-stream.write` with `new Uint8Array(memory.buffer.slice(ptr, ptr + len))`.
2. `OutputStream.write` copied that again with `contents.slice()`.
3. `BodySink.bytes()` copied every chunk into one new array, even when there was only one.
4. undici copies a `Uint8Array` body when it builds the `Response`.

A request body took two on the way in. `InputStream.read` sliced each chunk out of the body, and jco copied the slice into the guest's memory.

The first copy has a cost of its own. `ArrayBuffer.prototype.slice` gives every copy a new backing store outside V8's heap, which the garbage collector has to track, even for the few bytes of a header value. Slicing a view of the same bytes makes the same copy, and V8 keeps a small one on its own heap.

## Decision

- **Lift through a view.** `transpileRoute` rewrites jco's lift of a `list<u8>` argument to `__polyrouteCopyBytes(memory.buffer, ptr, len)`, which returns `new Uint8Array(buffer, ptr, len).slice()`. For a shared memory it keeps jco's `new Uint8Array(buffer.slice(ptr, ptr + len))`. The code is in [`byte-lists.ts`](../../packages/polyroute/src/byte-lists.ts). Bumping `CACHE_FORMAT` makes routes transpiled before this change transpile again.
- **Keep jco's copy.** `OutputStream.write` passes the bytes it gets to its sink as they are.
- **Join only when there is something to join.** `BodySink.bytes()` returns a body written in one call as it was written.
- **Read through views.** `InputStream.read` returns a `subarray` of the body.

A response body now takes jco's copy and undici's, and a request body takes jco's.

## Why it's safe

- **The host owns what jco hands it.** jco's lift copies the bytes out of the guest's memory, before this change and after it, so nothing else holds the result and the guest can't change it. The host classes aren't exported. They're only called by the bindings `createWasiHttpHandler` instantiates, and any jco output lifts byte lists the same way.
- **jco copies a result before the call returns.** jco lowers the `list<u8>` that `input-stream.read` returns by asking the guest for memory and copying the array into it with `set`, using the array's own offset and length. Nothing writes to the bytes a stream reads from: polyroute makes a request's body from `request.arrayBuffer()` and an outbound response's body from the chunks it read, and neither is written again.
- **The lift can't fail differently.** jco checks the pointer and length against the memory on the line before the lift, and the rewrite only matches when those checks are there. So the view always fits, and an out-of-bounds pointer gets jco's error. The result is a new `Uint8Array` that owns exactly those bytes, at offset 0, as before.
- **A shared memory gets a shared buffer.** A view's `slice` makes an unshared buffer, so a shared memory keeps jco's code.
- **One chunk is the body.** `bytes()` returns the chunk only when its buffer is an `ArrayBuffer`. A `Response` and an outbound `fetch` both copy a `Uint8Array` body, so neither can change the chunk.
- **The wasmtime runtime is unchanged.** It doesn't use jco's bindings or these host classes.

## When the rewrite doesn't apply

The pattern matches jco 0.24's output exactly: the bounds check, the alignment check, and the lift, with the same names. A lift that doesn't match keeps jco's code, which is correct and slower. The build test checks the production bundle of the fixture app, which has Rust, Go, and Python routes, and fails if any of jco's lifts is left.

## Verification

- `src/byte-lists.test.ts` runs jco's lift and the rewritten one against a real `WebAssembly.Memory`. It compares the bytes, checks the result owns a buffer of exactly those bytes and keeps them when the memory changes, and compares the errors for out-of-bounds pointers and lengths. It also checks that a shared memory still gets a shared buffer, and that a lift without jco's checks, or with a different element size or different names, isn't rewritten.
- `src/runtime/host.test.ts` checks that a stream reads through views and that a body written in one call comes back as written. Both tests fail against `main`'s host.
- `test/build.test.ts` checks that no jco lift is left in the fixture bundle. `main`'s bundle of the benchmark app has 16. Two new Go route tests post an 80,000-byte body and read it back, which takes many reads and many 4,096-byte writes, and write a response three times through one reused buffer. With a lift that returns views instead of copies, the second test fails with `write 2` three times.
- The full suite passes (352 passed, 3 skipped), and so do `pnpm smoke`, `pnpm smoke --runtime wasmtime` and `pnpm smoke:packed`, 15 of 15 each.

## Results

These are `main` against this change on an Apple M1 with Node 24.21.0. The load average from other work was between 4 and 10.

The routes are the example's Rust primes route with a limit of 2, Go slug, and Python stats, plus two with 64 KB bodies: a Rust route that answers with 64 KB of HTML, and the example's Rust `shout` route, which reads a 64 KB `POST` body and answers with it in upper case.

Instructions per request, the difference between runs of 5,000 and 25,000 requests from `/usr/bin/time -l` (2,000 and 10,000 for the 64 KB response, 1,000 and 5,000 for the 64 KB echo), median of 3 alternating runs:

| Route                | Headers |    `main` |       This change |
| -------------------- | ------: | --------: | ----------------: |
| Rust, little work    |       2 |   306,544 |   291,658 (−4.9%) |
| Rust, little work    |      15 |   438,990 |   422,603 (−3.7%) |
| Rust, 64 KB response |       2 | 1,748,128 |  1,345,537 (−23%) |
| Rust, 64 KB echo     |       2 | 6,577,273 |  5,195,630 (−21%) |
| Go slug              |       2 |   612,886 |   604,426 (−1.4%) |
| Go slug              |      15 |   895,637 |   885,736 (−1.1%) |
| Python stats         |      15 | 1,222,942 | 1,211,821 (−0.9%) |

In process, `route.fetch(new Request(...))` and reading the body, with no sockets. Each is a median of 6 alternating runs, each 3 rounds of 8,000 requests for the little Rust route, 3,000 for the 64 KB response and Go, and 2,000 for the 64 KB echo:

| Route                | Headers |   `main` |     This change | Runs won |
| -------------------- | ------: | -------: | --------------: | -------: |
| Rust, little work    |       2 |  22.2 µs | 20.6 µs (−7.2%) |      6/6 |
| Rust, 64 KB response |       2 | 107.7 µs |  84.7 µs (−21%) |      6/6 |
| Rust, 64 KB echo     |       2 | 264.4 µs | 222.2 µs (−16%) |      6/6 |
| Go slug              |      15 |  87.8 µs | 85.2 µs (−3.0%) |      6/6 |

An A/A run of `main` against a copy of itself, the same way, came out at +1.6% (2/6) for the little Rust route and −0.9% (3/6) for the 64 KB response.

Go and Python spend most of each request elsewhere, so they gain least, and Go writes 4,096 bytes at a time, so a longer Go body is still joined. Not measured: HTTP throughput, Linux, Windows, and provider deployments.

## Consequences

- The host relies on jco handing it copies. If a jco release lifts byte lists as views, the build test fails, because the rewrite no longer matches, and the Go test that writes through one reused buffer would get the last write three times.
- Only `list<u8>` arguments get the view. WASI passes no other list of numbers on a request's path.
- If jco lifts byte lists through a view itself, delete the rewrite and keep the host changes.
