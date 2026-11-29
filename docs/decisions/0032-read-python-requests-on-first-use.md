# 0032: Read a Python request on first use

Status: accepted, 2026-11-29.

## Context

`polyroute.py` read the whole `wasi:http` request before calling a Python handler:

- The URL: `scheme`, `authority` and `path-with-query`, three host calls.
- The headers: `headers`, `fields.entries`, and a loop that decodes each value into a dict.
- The body: `consume`, `stream`, `blocking-read` until the stream raised `StreamError_Closed`, then `finish` and a drop of the trailers it returned.
- `path` and `query`, parsed from the URL with `urlsplit` and `parse_qsl`.

A handler pays for all of it whether it uses any of it or not. A `GET` handler almost never reads a body, many handlers never look at a header, and the example's statistics route reads only its body. CPython runs interpreted inside the component, so the loops and the exception at the end of each body cost more than they would natively.

## Decision

- **`_read_request` reads only the method**, which it needs to pick the handler. It returns a private `Request` subclass that keeps the `wasi:http` request.
- **`url`, `headers` and `body` are `functools.cached_property`s on that subclass.** Each makes the same host calls as before, in the same order within itself, the first time the handler uses it, and keeps the result.
- **`path` and `query` are `cached_property`s on `Request`**, parsed from `url` the first time they're used.

`Request(method, url, headers, body)` takes the same arguments as before. Assigning any attribute still works, because a `cached_property` doesn't define a setter.

The native runtime's `polyroute_native.py` reads the whole request in one host call, so it still builds its `Request` eagerly, and only `path` and `query` wait until they're used. The code is in [`polyroute.py`](../../packages/polyroute/python/polyroute.py).

## Why it's safe

- **A handler sees the same values.** Each property runs the code that used to run before the handler, unchanged.
- **The `wasi:http` request lives as long as the `Request`.** The subclass holds its Python object, and componentize-py drops a resource when that object is freed. When a handler keeps its `Request` past the response, as the response fixture does, it can still read what it hadn't read yet, from the same request.
- **A body that's never read is never consumed.** The host drops the request with its body unread, which is what the Go SDK patch does for bodiless methods since [0030](0030-open-go-request-bodies-on-first-read.md).
- **Errors move into the handler.** A failure reading the body is raised where the handler first uses `body`, `text()` or `json()`, instead of before the handler runs. polyroute's host doesn't fail those reads, so this only changes what a handler's own `except` can see.

## Verification

- `test/python-response.test.ts` gets two cases, each run on jco and wasmtime, reusing an instance or not:
  - A `POST` handler reports which of `headers` and `body` it hasn't read yet, then reads them. On jco, both are unread until it uses them. That case fails against `main`'s `polyroute.py`, where both are already read.
  - A handler keeps a request without reading its body, and the next request reads that body and URL. With a reused instance it gets the first request's bytes.
- The existing echo, response and outbound fixtures cover `path`, `query`, `headers` and `body` on `GET`, `POST`, `HEAD` and async handlers.

## Results

These are `main` as of 0030 against this change, both without 0031, on an Apple M1 with Node 24.21.0, with a load average from other work between 4 and 7. The routes are the example's statistics route (`POST` a JSON array, read the body) and a `GET` route that answers `{"hello": request.query.get("name", "world")}`, so it reads the URL but neither headers nor body.

Instructions per request, in process: the difference between runs of 2,000 and 10,000 requests from `/usr/bin/time -l`, median of 3 alternating runs.

| Route        | Headers |    `main` |      This change |
| ------------ | ------: | --------: | ---------------: |
| `GET` hello  |       2 | 1,252,679 |   909,513 (−27%) |
| `GET` hello  |      15 | 1,448,216 |   989,329 (−32%) |
| `POST` stats |      15 | 1,579,939 | 1,333,318 (−16%) |

In process, `route.fetch(new Request(...))` and reading the body, with no sockets. Medians of 6 alternating runs, each 3 rounds of 3,000 requests:

| Route        | Headers |   `main` |    This change | Runs won |
| ------------ | ------: | -------: | -------------: | -------: |
| `GET` hello  |      15 | 106.0 µs | 65.7 µs (−38%) |      6/6 |
| `GET` hello  |       2 |  88.0 µs | 60.3 µs (−32%) |      6/6 |
| `POST` stats |      15 | 114.2 µs | 94.8 µs (−17%) |      6/6 |

An A/A run of `main` against a copy of itself, the same way, came out at +1.0% (2/6) for the `GET` route and −0.3% (2/6) for the statistics route, at a load average under 4. An earlier A/A run at a higher load caught spikes of up to 300 µs a request and came out at −1.3% and +9.2%. Instruction counts are much less affected by load.

Not measured: the native runtime, HTTP throughput, Linux, Windows, and provider deployments.

## Consequences

- A handler that keeps a `Request` past its response keeps the `wasi:http` request alive until it lets go, along with the body the host holds for it. Before, it kept only the bytes.
- Code that checks `type(request) is Request` sees the subclass. `isinstance` still holds.
