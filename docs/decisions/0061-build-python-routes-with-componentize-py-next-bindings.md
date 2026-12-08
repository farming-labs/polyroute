# 0061: Build Python routes with componentize-py's next bindings

Status: accepted, 2026-12-07. componentize-py#267 replaced #266 on 2026-12-08, and its canary runs on both runtimes: see the update below.

## Context

componentize-py's next release changes the Python bindings it generates ([componentize-py#240](https://github.com/bytecodealliance/componentize-py/pull/240), on `main` and in its `canary` build of 2026-11-30, not in 0.25.1):

- The bindings move from a `wit_world` package to a `wit` package laid out by WIT package and version. `wit_world.imports.types` becomes `wit.imports.wasi.http_v0_2.types`, `wit_world.imports.streams` becomes `wit.imports.wasi.io_v0_2.streams`, and `wit_world.imports.native_http` becomes `wit.imports.polyroute.route.native_http`.
- An app no longer exports `wasi:http/incoming-handler` by defining a class named `IncomingHandler` in its module. It registers the class with the interface's `guest` decorator.

polyroute's glue imports `wit_world`, so with that release every Python route fails to build with `ModuleNotFoundError: No module named 'wit_world'`. The README tells people to `pip install componentize-py`, which installs the newest release.

The canary still reports version 0.25.0, so polyroute can't tell the two layouts apart by version.

## Decision

- **`polyroute.py` imports the bindings from `wit_world`, and from `wit` when `wit_world` doesn't exist.** With `wit`, it registers the route's handler class with `incoming_handler.guest`. With `wit_world`, the class is still exported by its name in the generated `polyroute_app` module.
- **`polyroute_fetch` and `polyroute_native` take `types` from `polyroute`,** so one place picks the layout. `polyroute_native` imports `native_http` from whichever layout exists.
- Routes' own imports don't change. componentize-py still bundles `poll_loop`, filled in with the new module names at build time, and `componentize_py_types`.

## Alternatives

- **Requiring the new release.** It isn't out, and CI and existing installs use 0.25.1.
- **A flag for the old layout.** componentize-py has none. `--bindings-module` renames only the top-level package.
- **Checking componentize-py's version.** The canary reports 0.25.0.

## Verification

The Python tests, `vitest run -t '[Pp]ython'` over the nine test files that build Python routes:

| componentize-py                 | On jco                            | On the wasmtime runtime           |
| ------------------------------- | --------------------------------- | --------------------------------- |
| 0.25.1                          | pass                              | pass                              |
| canary, 2026-11-30              | pass                              | fail: wasmtime can't compile it   |
| canary, without this change     | fail: no module named `wit_world` | fail: no module named `wit_world` |
| `main` with componentize-py#266 | pass                              | pass                              |

That's 176 tests with 0.25.1 and with #266, and the 89 that run on jco with the canary. `src/languages/python.test.ts` also checks that importing `outgoing_handler` from the new layout gives a route `wasi:http/outgoing-handler`.

The canary's components can't run on the wasmtime runtime for a reason outside the bindings. componentize-py#242 made the runtime's internal `componentize-py:init` export an `async func`. Its WASIp2 runtime is built from the same WIT, so every component, including those for worlds without async functions, now defines `task.return`, `task.cancel`, the `waitable-set` builtins, and `context.get` and `context.set`. 0.25.1's components define none of them. Wasmtime rejects them unless its `component-model-async` feature is on, and `@farming-labs/polyroute-wasmtime` builds Wasmtime without it: "`task.return` requires the component model async feature".

Building the addon with that feature, which Wasmtime's default build includes, makes all 176 tests pass on both versions. It adds about 1.8% to the instructions per request of Rust and Python routes on the wasmtime runtime. Each count below is the difference between runs of 2,000 and 10,000 requests from `/usr/bin/time -l`, the mean of 3 runs alternating builds, on an Apple M1 at a load average of 8 to 22:

| Route                | Without |    With | Change |
| -------------------- | ------: | ------: | -----: |
| Rust, primes to 2    | 541,300 | 551,000 |  +1.8% |
| Python stats         | 958,800 | 976,300 |  +1.8% |
| TypeScript (control) | 317,100 | 319,300 |  +0.7% |

The runtime addon also grows from 5.4 MB to 6.1 MB. That change is left out. componentize-py's maintainer agreed that the WASIp2 runtime should keep a synchronous `init` ([componentize-py#265](https://github.com/bytecodealliance/componentize-py/issues/265)), and [componentize-py#266](https://github.com/bytecodealliance/componentize-py/pull/266) does that: its WASIp2 components export `init` as a plain `func` and define none of the async builtins. With componentize-py built from #266, all 176 tests pass on both runtimes, and the addon stays as it is.

## Consequences

- Python routes keep building on jco when componentize-py's next release ships.
- The wasmtime runtime compiles Python routes built with that release if it includes componentize-py#266. If it ships without it, the fallback is turning on the addon's `component-model-async` and bumping its `.cwasm` cache format.
- When polyroute requires a componentize-py with the new layout, the `wit_world` imports can go. That release also moves the component's interpreter to CPython 3.15, which the README will need to say.

## Update, 2026-12-08: componentize-py#267 replaced #266

componentize-py's maintainer closed #266 and merged [componentize-py#267](https://github.com/bytecodealliance/componentize-py/pull/267) instead. `wit/init.wit` now defines two worlds, one whose `init` is an `async func` and one, for the WASIp2 runtime, whose `init` is a plain `func`. Their records move into a `componentize-py:init/types` interface, so every component imports that interface. It holds only types.

The `canary` build of 2026-12-08, made from `main` after #267, still reports version 0.25.0. A component it builds exports `init` as a plain `func`, imports `componentize-py:init/types`, and defines none of the async builtins (`wasm-tools print`). Both runtimes run components with that import unchanged:

| componentize-py    | On jco | On the wasmtime runtime |
| ------------------ | ------ | ----------------------- |
| canary, 2026-12-08 | pass   | pass                    |
| 0.25.1             | pass   | pass                    |

Each run passed the same 176 Python tests, 87 of them on the wasmtime runtime, with the addon built as `main` builds it, without `component-model-async`. `src/languages/python.test.ts` passes with the canary too. The fallback in the consequences above isn't needed unless #267 is reverted before the release.
