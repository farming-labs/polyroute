# 0038: Skip a Go handler's informational status

Status: accepted, 2026-11-29. Extends the SDK patch from [0037](0037-sniff-go-response-content-types.md).

## Context

`net/http` treats `WriteHeader` with a 1xx status other than `101 Switching Protocols` as an informational response, such as `103 Early Hints`: it sends that status with the current headers, and the handler still picks the final status, or gets `200` at its first write. The header map stays as it is, so the final response carries the same `Link` headers.

The pinned `go.bytecodealliance.org/wasi` SDK made the first `WriteHeader` call final whatever its status. Both runtimes refuse a 1xx final status, so a handler that sent early hints failed with "responded with status 103".

Neither runtime can send an informational response: a `Response` has one status, and the guest's response is read after the handler returns.

## Decision

The SDK patch makes `WriteHeader` return without doing anything for a status from 100 to 199 other than 101. The next `WriteHeader` or the first `Write` sets the final status as `net/http` would. `101` stays final, so a handler that tries to switch protocols still gets the runtimes' error.

`skipInformational` makes the edit, after the [0037](0037-sniff-go-response-content-types.md) edits whose code it changes. It's guarded like the others, and the patched SDK's digest changes.

## Verification

- `test/go-write-budget.test.ts`, on jco and wasmtime: a handler that sets `Link`, calls `WriteHeader(103)` and writes gets `200` with the `Link` header and its body. With `WriteHeader(201)` after the 103 it gets `201`, and `WriteHeader(100)` is skipped the same way. All three fail without the edit.
- `src/languages/go-sdk.test.ts` checks the edit, and that it only applies to the writer as the earlier rewrites leave it.

## Consequences

- A client never sees the early hints. The final response still carries their headers.
