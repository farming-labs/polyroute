# 0060: Read a route's imports before transpiling it

Status: accepted, 2026-12-06.

## Context

[ADR 0003](0003-outbound-http-with-jspi.md) transpiles a route that sends requests with JSPI, and every other route without it. Whether a route sends requests depends on whether it imports `wasi:http/outgoing-handler`, and jco reports a component's imports only after transpiling it. So polyroute transpiled every route without JSPI first, and a route that imports the outgoing handler a second time, with JSPI, discarding the first pass.

Python routes pay for that on every build and every dev server start: componentize-py doesn't build the same component twice ([ADR 0057](0057-limit-route-caches.md)), so the transpile cache never has them. A Python route that sends requests took 2.3 s to transpile, and half of that was the discarded pass.

## Decision

- **`componentImports` reads the names a component imports from its binary**: the import sections at its top level, in the component model's [binary format](https://github.com/WebAssembly/component-model/blob/main/design/mvp/Binary.md). It skips every other section by its size, so the imports of components nested inside aren't included. It returns `undefined` for anything it doesn't read: a name with a version suffix, a value import, a kind or type bound added later, a malformed number or name, and bytes past a section's end.
- **`transpileRoute` picks jco's options from those names.** It transpiles with JSPI when they include the outgoing handler, and without it when they don't or when it can't tell.
- **jco's list of imports has the last word.** When it disagrees with the names polyroute read, the route is transpiled again with the other options, as before. The output is the same as before, so the cache format doesn't change.

## Alternatives

- **wasm-tools' `componentWit`**, which jco-transpile exports, prints a component's world as WIT text for polyroute to parse. It took 30 ms for a Python route, and 90 to 130 ms the first time in a process, on every route including those that don't send requests, where a Rust route's whole transpile takes about 60 ms. Reading the import sections takes under 1 ms.
- **Asking the language.** Python's build knows, since it picks the `outbound-route` world, but Rust and Go builds don't.
- **Searching the bytes for the interface's name.** It can also appear in a custom section or a nested component.

## Verification

- `src/component-imports.test.ts` reads components that wasm-tools builds from WAT: one with every kind of import a component can declare, one with a nested component, one with other sections between its imports, and one with none. Byte-level cases cover each thing it doesn't read and every truncation of an import section. Removing the check for unknown kinds, for numbers longer than 5 bytes or past 2^32 - 1, for UTF-8, or for bytes left in a section fails one of them.
- `test/transpile.test.ts` transpiles the Rust, Go, and Python fixture routes that send requests, and a Rust route that doesn't, into an empty cache. jco is called once for each, with JSPI only for the routes that send requests. Two more tests make the names wrong in each direction and check that the route is transpiled again and comes out the same as without the mistake. The tests for the three routes that send requests, and for a wrong guess of JSPI, fail without the change.
- For nine Rust, Go, and Python components, the names match jco's `imports`, which leaves out the versions.

## Results

`transpileRoute` into an empty cache, on an Apple M1 with Node 24.21.0 and a load average of about 6, median of six runs alternating with the code before:

| Route                       |   Before |    After |
| --------------------------- | -------: | -------: |
| Rust, sends requests        |   180 ms |    91 ms |
| Go, sends requests          |   961 ms |   553 ms |
| Python, sends requests      | 2,279 ms | 1,219 ms |
| Rust, doesn't send requests |    61 ms |    58 ms |

## Consequences

- A route that sends requests transpiles in about half the time. For a Python route that's about 1 s off every build, dev server start, and save in dev, on top of componentize-py's own 8 s.
- polyroute reads part of the component model's binary format. A component with something it doesn't read is transpiled twice, as before.
