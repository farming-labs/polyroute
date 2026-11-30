# 0041: Look up a Python request's headers in any case, and its query's first value

Status: accepted, 2026-11-30.

## Context

A Python route's `Request` has `headers`, a dict with lowercase names, and `query`, a dict of the query string's parameters. Two lookups didn't do what a route author expects from the other languages' routes or from the README:

- **Headers:** `request.headers.get("Content-Type")` returned `None` for a request with a content type, because the dict's keys are lowercase and a dict lookup is exact. A `fetch` `Headers` object, Go's `http.Header`, and Rust's `HeaderMap` all ignore case, and so do Flask, Django, and Starlette. Nothing failed. The route just acted as if the header was missing.
- **Query:** `query` was `dict(parse_qsl(...))`, which keeps a repeated key's last value. The README has said "a dict of the first value per key" since Python routes were added, and `URLSearchParams.get` and Go's `Query().Get` also return the first value. A test written later pinned the last value.

A probe that sent the same requests to a TypeScript, Rust, Go, and Python route found both: for `POST` with `Content-Type: application/json`, the Python route saw no content type, and for `?a=1&a=2` it saw `2` where the others saw `1`.

## Decision

- `request.headers` is a `dict` subclass with lowercase names, as before. `[]`, `get`, and `in` lowercase a string name first, so `request.headers["Authorization"]` and `"X-Request-Id" in request.headers` work. Iterating, `len`, `==`, and `json.dumps` see the same lowercase dict as before.
- `request.query` keeps each key's first value, as the README says.
- A `Request` built by hand, as in a route's own unit tests, lowercases the names of the headers it's given, so the lookups work there too.

Both readers build the same dict: the standard `wasi:http` one and the native host's buffered one ([0007](0007-native-python-http-transfers.md)).

## Verification

`test/python-response.test.ts`, on jco and wasmtime, reusing instances and per request: a request with `x-probe: yes` and `?q=one&q=two` reads `"yes"` through `get("X-Probe")`, `["X-PROBE"]`, and `in`, and `q` is `"one"`. It fails on main in all four combinations: `["X-PROBE"]` raises `KeyError`. The existing metadata test now expects the first value of `q`.

## Consequences

- A route that relied on the last value of a repeated key now gets the first. To read every value, parse `request.url` with `urllib.parse.parse_qs`.
- Setting or deleting a header through `request.headers` is still an exact dict operation. Routes read request headers; they don't change them.
