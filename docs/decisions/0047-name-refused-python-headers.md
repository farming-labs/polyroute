# 0047: Name a Python response header the host refuses

Status: accepted, 2026-11-30.

## Context

A Python route's response headers go to the host as a list. When the host refused one, such as `connection` or a name with a space, the request trapped:

- On jco, `Fields.from_list` raised `componentize_py_types.Err: HeaderError_Forbidden()`, which the handler didn't catch. The `ROUTE_TRAPPED` error showed that line, without the header's name.
- On wasmtime, the native transfer's host call failed, and the `ROUTE_TRAPPED` error showed a wasm backtrace ending in `invalid response headers: HeaderError::Forbidden`, without the header's name.

A TypeScript route gets a `TypeError` naming the header from `new Headers`.

## Decision

A refused header answers the request with the `wasi:http` error `internal-error`, whose message names the header and the reason, so the route fails with `ROUTE_ERROR`:

```
Route `api/route.py` answered with the wasi:http error `internal-error: can't send the header connection: routes can't set it` instead of a response.
```

The reasons follow the host's `header-error`: `routes can't set it` for `forbidden`, `its name or value isn't valid` for `invalid-syntax`, and `it can't be set now` for `immutable`. Headers are named in lowercase, as they're sent.

- **jco** (`polyroute.py`): `Fields.from_list` doesn't say which entry it refused, so after a refusal the entries are appended again one at a time to find it. Only a refused response pays for that.
- **wasmtime** (`python_http.rs`): the native transfer appends the entries one at a time instead of with `from_list`, keeping a copy of each name to report it. The checks are the host's own, so the order and the second-`content-length` rule are unchanged.

A field limit the host traps on, too many fields or too many bytes, still traps.

## Verification

- `test/python-response.test.ts`, on jco and wasmtime, reusing and replacing instances: a name with a space, a value with a newline, and `connection` fail with `ROUTE_ERROR` naming the header and reason, and the next request is served. On wasmtime, a second `content-length`, and one that isn't a number, are named too. These tests expected `ROUTE_TRAPPED` before, and the 14 refused-header cases fail without the change.

## Consequences

- jco accepts a second `content-length`, or one that isn't a number, in `Fields`, and the response check refuses it later with `ROUTE_INVALID_RESPONSE`. That difference between the runtimes predates this change.
- The Lambda probe builds the same `python_http.rs`, so its provenance hash changes.
