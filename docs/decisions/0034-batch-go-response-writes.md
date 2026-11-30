# 0034: Send a Go response's writes in batches

Status: accepted, 2026-11-29. Extends the SDK patch from [0025](0025-cancel-go-resource-cleanups.md), [0029](0029-hold-go-host-buffers-instead-of-pinning.md) and [0030](0030-open-go-request-bodies-on-first-read.md).

## Context

The pinned `go.bytecodealliance.org/wasi` SDK's `net/http` response writer, `responseOutparamWriter`, sends each `Write` to the response's stream right away. `outgoingBody.Write` splits it into pieces of at most 4,096 bytes and sends each with `blocking-write-and-flush`, one host call apiece.

`html/template`, `fmt.Fprintf` and `encoding/json` write a response a few bytes at a time. A template rendering a 100-row table, 5,177 bytes, makes hundreds of writes, so hundreds of host calls, and on jco each write becomes another chunk the host joins at the end. A route that answers with 64 KB in one `Write` makes 16 calls.

Neither runtime sends any of a response before its handler returns. The jco runtime builds the `Response` once `handle` returns, and refuses a body the guest hasn't finished. The wasmtime addon collects the body after the call. So when the bytes reach the host doesn't change what a client gets.

## Decision

The SDK patch also rewrites `responseOutparamWriter` in `wasihttp/adapter_p2.go`:

- **`Write` holds small writes.** It copies them into a buffer, which it sends once it holds 64 KiB or more. A write of 64 KiB or more with nothing held is sent at once, without a copy.
- **`send` uses `write`, as much at a time as `check-write` allows.** Both runtimes allow 1 MiB. A last piece of up to 4,096 bytes, which is all most responses are, goes in one `blocking-write-and-flush`, which takes that much without a `check-write`. So does a piece when `check-write` allows nothing.
- **`Close` sends what's held before it flushes and finishes the body.** If that send fails, the body is left unfinished, so the host reports an unfinished body instead of sending a short one.
- **Errors keep their meaning.** A closed stream is still `io.EOF`, and any other failure gets the same message as before.

`batchResponseWrites` makes the edits, after `openRequestBodiesOnRead`'s edits to the same file, whose `io` import they use. Each must match exactly once, and a mismatch builds the route against the stock modules, like any other guard failure. The patched SDK's digest changes.

Request bodies sent with `net/http`'s client (`roundtripper_p2.go`) still write as before, and WASIp3 is unchanged.

The code is in [`go-sdk.ts`](../../packages/polyroute/src/languages/go-sdk.ts).

## Why it's safe

- **A client gets the same response.** The body is assembled from the same bytes in the same order, and both runtimes already waited for the whole body.
- **A handler can reuse its buffer.** `Write` copies what it holds, as `io.Writer` requires, and a large write is sent before `Write` returns.
- **Memory.** The writer holds at most 64 KiB plus one write, on top of the copy the host keeps anyway.
- **What doesn't change.** The writer doesn't implement `http.Flusher`, before or after, so no handler could flush a partial response. A handler that never writes still sends no response, as before; [0035](0035-send-go-responses-without-writes.md) changes that.

## Verification

- `src/languages/go-sdk.test.ts` checks that the pinned SDK's response writer gets the rewrite, that outgoing request bodies don't, and that a changed file or a file the rewrite doesn't cover isn't rewritten.
- `test/go-write-budget.test.ts`, on jco and wasmtime, gets back every byte of a response made of 20,000 writes of 7 bytes, small writes followed by a 200,000-byte one, a write just under and just over 64 KiB, three writes of 1.5 MB, which is more than one `write` can take, and an empty write. The route writes each from one reused buffer. Its existing cases cover request bodies of 0 bytes to 1 MiB plus one, and the response that echoes them.
- An in-process comparison of `main` and this change returned identical status, `content-type` and bytes for 15 responses on each runtime: templates of 0 to 5,000 rows, up to 272,387 bytes, and single writes of 0 bytes to 3,000,000.

## Results

These are `main` against this change, on an Apple M1 with Node 24.21.0 and Go 1.27.4. The routes are a template rendering a table of 100 or 1,000 rows, one `Write` of 64 KB, and the example's slug route, which writes about 30 bytes of JSON.

Instructions per request, in process: the difference between two runs of different lengths from `/usr/bin/time -l`, median of 3 alternating runs.

| Route      | Runtime  |      `main` |        This change |
| ---------- | -------- | ----------: | -----------------: |
| 100 rows   | jco      |  30,032,522 |  22,396,994 (−25%) |
| 100 rows   | wasmtime |  28,207,310 |  17,419,501 (−38%) |
| 1,000 rows | jco      | 341,758,189 | 262,980,259 (−23%) |
| 1,000 rows | wasmtime | 336,553,606 | 209,744,664 (−38%) |
| 64 KB      | jco      |   2,324,147 |   1,983,626 (−15%) |
| 64 KB      | wasmtime |   1,256,550 |   1,069,916 (−15%) |
| Slug       | jco      |     837,699 |    838,687 (+0.1%) |
| Slug       | wasmtime |     529,313 |    532,593 (+0.6%) |

The slug route's difference is noise. In 5 more alternating wasmtime runs, `main` measured 531,993, a copy of the same build 530,311, and this change 533,431: the A/A gap is about the size of the A/B gap.

In process, `route.fetch(new Request(...))` and reading the body, with no sockets, for the 100-row template. Medians of 6 alternating runs, each 3 rounds of 2,000 requests, at a load average around 5:

| Runtime  |     `main` |     This change | Runs won |
| -------- | ---------: | --------------: | -------: |
| jco      | 1,340.0 µs | 961.4 µs (−28%) |      6/6 |
| wasmtime | 1,521.6 µs | 972.8 µs (−36%) |      6/6 |

Not measured: HTTP throughput, Linux, Windows, and provider deployments.

## Consequences

- A Go handler's write errors can arrive one write later, or at `Close`, instead of from the `Write` that caused them. Neither runtime fails a response write before the body is finished, so this changes nothing a route can see today.
