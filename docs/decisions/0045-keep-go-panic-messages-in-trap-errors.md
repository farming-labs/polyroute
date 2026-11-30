# 0045: Keep a Go panic's message in a trap error

Status: accepted, 2026-11-30.

## Context

A `ROUTE_TRAPPED` error carries the last 20 lines the request wrote to stderr. Python prints the exception last, and Rust prints the panic message without a backtrace, so the line that says what went wrong is always in those 20.

Go prints the message first, then a stack trace, two lines a frame. The frames from the route's export down to the handler already take ten lines. A handler that panics three calls down left exactly 20 lines from `panic:` on; one call deeper, the error kept only frames. This is the jco runtime's error for a nil dereference four calls below the handler, with paths shortened:

```
Route `go/route.go` trapped while handling GET /:

goroutine 1 [running]:
main.field(0x3f6000)
	.../routes/go/route.go:72 +0x3
main.decode(0x3f6000)
	.../routes/go/route.go:67 +0x2
...
```

`panic: runtime error: invalid memory address or nil pointer dereference`, the line that mattered, was only in the console. A panic inside library code, such as `encoding/json` or `html/template` calling a route's method, is usually deeper than that.

## Decision

The tail keeps the start of the latest Go panic report, a line starting `panic: ` or `fatal error: ` and up to three more until a blank line, and puts what scrolled out of the 20 lines first, followed by `…` when lines between them were dropped.

The same route's error with the change:

```
Route `go/route.go` trapped while handling GET /:
panic: runtime error: invalid memory address or nil pointer dereference
[signal 0xb code=0x0 addr=0x0 pc=0x0]

goroutine 1 [running]:
main.field(0x3f6000)
	.../routes/go/route.go:72 +0x3
...
```

Here only the two kept lines had scrolled out, so nothing is elided between them and the tail.

Both runtimes use the same `StderrTail`: jco pushes lines as the route writes them, and the wasmtime runtime pushes the call's captured stderr. Nothing changes when the start is still in the tail, or for output that isn't a Go panic report.

## Verification

- `test/build.test.ts` (jco) and `test/wasmtime.test.ts`: the Go panic fixture's new `?deep` path panics ten frames down, and the error contains `panic: fixture route panicked deep on purpose` followed by `…`. Both fail without the change.
- `src/runtime/response.test.ts`: the tail keeps its last lines, keeps a scrolled-out panic start up to a blank line, doesn't repeat the part still in the tail, and changes nothing when the panic fits.

## Consequences

A route that writes its own line starting with `panic: ` before trapping gets that line kept the same way, which is harmless.
