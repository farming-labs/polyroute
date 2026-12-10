# 0062: Keep Python instances that componentize-py 0.26 builds

Status: accepted, 2026-12-09. Narrows [ADR 0033](0033-replace-python-instances-by-bytes-sent.md) to routes built by componentize-py before 0.26.

## Context

[ADR 0033](0033-replace-python-instances-by-bytes-sent.md) replaces a reused Python instance once it has sent 32 MiB, because componentize-py 0.25.1's `maybe_pop_list` copies every `bytes` value a route passes to the host into a buffer it never frees. Its consequences say to drop the limit once a release frees that buffer.

componentize-py 0.26.0, released 2026-12-09, does. [componentize-py#262](https://github.com/bytecodealliance/componentize-py/pull/262) registers the buffer with `defer_deallocate`, so it's freed when the call ends, like the runtime's other temporary buffers. polyroute's CI builds with 0.26.0, but a project can still build with 0.25: `pip install componentize-py` leaves an installed 0.25.1 in place.

For a route that 0.26 built, the limit only costs something: a new instance, about 6 ms on jco, every 32 MiB sent, and module globals that reset for no reason.

## Decision

- **The build asks componentize-py for its version.** `componentize-py --version` runs beside each Python build, and the route gets `sentBytesPerInstance` only when the version is below 0.26.0. The limit moves from the `python` language to the build's result, `RouteBuildResult.sentBytesPerInstance`, because it depends on the toolchain, not the language.
- **An unreadable version keeps the limit.** So does output that doesn't start with `componentize-py <major>.<minor>.<patch>`. componentize-py's `canary` build reports 0.25.0 although it has #262, so it keeps the limit too, which costs only the replacements.
- **The runtimes don't change.** Both keep the `sentBytesPerInstance` option and the counting behind it, for 0.25 builds and for any other guest that leaks what it sends.
- **The Lambda and Vercel probe keeps its fixed limit.** Its manifests still give every Python route 32 MiB. It's a probe, and the limit only costs replacements there.

## Alternatives

- **Require componentize-py 0.26 and remove the counting.** That removes the most code, the counting in jco, wasmtime, and the probe, but it fails every build in an environment that still has 0.25.1, for a leak polyroute already bounds. Reconsider when polyroute drops 0.25.
- **Read the version from the component.** componentize-py doesn't record itself in the component's `producers` section; only `wit-component` and `component-init-transform` do, and their versions would only stand in for componentize-py's.
- **Ask once per process.** That saves a 0.18 s process that runs beside a build of several seconds, but a dev server would keep a stale answer after componentize-py is upgraded or downgraded.

## Verification

- `src/languages/python.test.ts`: 0.26.0, 0.27.1, and 1.0.0 get no limit. 0.25.1, 0.25.0, and 0.13.4 get 32 MiB, as do empty and unreadable output.
- `test/build.test.ts` runs `componentize-py --version` itself and checks that the server entry's two Python routes carry the limit exactly when that version needs it: both did with 0.25.1 on `PATH`, and neither did with 0.26.0.
- `test/python-response.test.ts` answers `componentize-py --version` for its builds, so both cases run whichever componentize-py is installed. As 0.25.1, the ADR 0033 test still sees a reused instance replaced after every 32 responses of 1 MiB, on jco and wasmtime. As 0.26.0, one instance serves 70 such responses on jco and on wasmtime, and the bundle has no `sentBytesPerInstance`. Without this change, the 0.26.0 case fails: its instance is replaced after 32 responses.
- Both test files passed with componentize-py 0.25.1 and with 0.26.0 on `PATH`.

## Results

A local probe turned the limit off in a build's output and sent 200 responses of 1 MiB to one reused jco instance, on an Apple M1 with macOS 25.2.0 and Node 24.21.0. It recorded the process's RSS change and the median time of the first and last 20 requests, in two alternating runs per version:

| componentize-py | RSS change     | Median, first 20 → last 20   |
| --------------- | -------------- | ---------------------------- |
| 0.25.1          | +114, +136 MiB | 2.2 → 16.3 ms, 2.0 → 21.7 ms |
| 0.26.0          | −88, −40 MiB   | 1.5 → 0.8 ms, 2.8 → 1.4 ms   |

On wasmtime the same probe is inconclusive. Over 1,000 responses, the process's RSS grew by hundreds of MiB with both versions, mostly the JavaScript side's response buffers, and `vmmap` didn't show the guest's linear memory as a region of that process. The fix is in componentize-py's runtime inside the component, which both hosts run unchanged. Not measured: Linux, Windows, and HTTP throughput.

## Consequences

- A Python route that componentize-py 0.26 built keeps its instance, and its module globals, for the life of the process, as Rust and TinyGo routes do. A route that 0.25 built behaves as before.
- Each Python build starts one more short process.
- When polyroute drops componentize-py 0.25, remove the Python limit, and remove the runtimes' byte counting unless another guest needs it.
