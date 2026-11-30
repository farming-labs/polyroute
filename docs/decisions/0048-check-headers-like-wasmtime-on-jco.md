# 0048: Check headers on jco the way wasmtime does

Status: accepted, 2026-11-30. Builds on [0047](0047-name-refused-python-headers.md).

## Context

A route's headers go through the host's `wasi:http` `fields`, which refuses an invalid name or value with `invalid-syntax`. wasmtime-wasi-http and jco's host disagreed on what's invalid:

| Value                                                      | wasmtime | jco      |
| ---------------------------------------------------------- | -------- | -------- |
| A control character other than tab, or DEL, such as `\x01` | refused  | accepted |
| `content-length: wrong`, `+5`, or more than a u64          | refused  | accepted |
| A second `content-length`                                  | refused  | accepted |

What jco accepted failed later and differently. Node's HTTP server throws `ERR_INVALID_CHAR` writing a value with `\x01`, after the route has answered. A `content-length` jco accepted was refused by the response check as `ROUTE_INVALID_RESPONSE`, where wasmtime's refusal reaches the route as a header error. A Python route on jco answered `ROUTE_INVALID_RESPONSE` for two `content-length` headers, and `ROUTE_ERROR` naming the header on wasmtime.

## Decision

jco's `Fields` applies wasmtime-wasi-http's rules:

- A value can't have a byte below `0x20` other than tab, or `0x7f`. That's the `http` crate's `HeaderValue` rule, which wasmtime-wasi-http uses. Bytes from `0x80` up are still allowed.
- A `content-length` value is one or more ASCII digits and at most 2⁶⁴ − 1.
- `append` and `from-list` refuse a second `content-length`, and `set` refuses more than one value for it.

Each refusal is `invalid-syntax`, as on wasmtime. Headers that arrive in a request aren't checked again, since `fetch` has already checked them.

The code is in [`host.ts`](../../packages/polyroute/src/runtime/host.ts).

## Verification

- `src/runtime/host.test.ts`: `\x01`, `\x1f` and `\x7f` values, `content-length` values `""`, `wrong`, `+5`, ` 5`, `5 `, `-1` and 2⁶⁴, and a second `content-length` through `from-list`, `append` and `set` are refused; tab, a space, bytes from `0x80` up, and 2⁶⁴ − 1 aren't. Both tests fail with the old checks.
- `test/python-response.test.ts`: a Python route's second `content-length`, or one that isn't a number, now fails with `ROUTE_ERROR` naming the header on jco as on wasmtime.

## Consequences

A route that sent one of these values on jco now fails where it set the header, the way it already did on wasmtime. A value with a raw control character never reached a client intact, so nothing that worked before stops working.
