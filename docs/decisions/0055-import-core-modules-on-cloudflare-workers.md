# 0055: Import core modules on Cloudflare Workers

Status: accepted, 2026-12-03. Experimental: `experimental.coreModules`.

## Context

A built route reads each of its core modules from a file next to its chunk (`new URL("./polyroute/<hash>/<file>.wasm", import.meta.url)`), then compiles it with `WebAssembly.compile`. In dev, the modules are inline base64, compiled the same way. Neither works in Cloudflare Workers: a Worker has no file system to read the file from, and workerd refuses to compile WebAssembly from bytes at runtime. Cloudflare compiles a Worker's WebAssembly when the Worker is uploaded, and the Worker gets each module through an import: Wrangler's default module rules load `**/*.wasm` and `**/*.wasm?module` as precompiled modules, and Nitro's Cloudflare presets do the same for `.wasm?module` imports.

[RFC 0001](../rfcs/0001-native-runtime.md) noted that a Workers target "would import them instead of reading them". Farm.js, which builds for Cloudflare as one of its four first-class targets, failed such a build with an app that had a native route, naming the core module files.

The rest of the runtime already works there. The host doesn't import Node modules, the dynamic `node:fs/promises` import only runs for a file URL, and workerd has `WebAssembly.Suspending`, which outbound routes need.

## Decision

`experimental.coreModules: "import"` makes `vite build` import each core module:

```ts
polyroute({ experimental: { coreModules: "import" } });
```

- **The route module imports a placeholder per core module**, `polyroute-core-module:<hash>/<file>`, which `resolveId` marks external. `renderChunk` rewrites it to `./polyroute/<hash>/<file>?module`, and `generateBundle` writes the file next to each chunk that has the route, as it does for `"file"`. The worker-thread chunks already resolve their own paths this way. The placeholder keeps Vite from resolving the `.wasm` file against the route's source directory, where it doesn't exist.
- **The runtime takes a `WebAssembly.Module` as a core module** and instantiates from it without compiling. Its other sources, base64 and file URLs, are unchanged.
- **`"file"` stays the default.** Node can't load a `.wasm?module` import, so `"import"` output runs only where a Workers bundler packaged it.
- **Frameworks can set it.** `plugin.api.setCoreModules("import")` changes the mode before a build, for a framework that knows its deployment target, such as Farm.js building for its Cloudflare presets. Vite shares `api` between plugins for this purpose. It validates the same way the option does.
- **It's rejected with `experimental.workers` and `experimental.runtime: "wasmtime"`**, with `INVALID_OPTIONS`. Worker threads start from a chunk file and read their modules from files, and wasmtime loads machine code through a Node addon; Workers has neither.
- **Dev doesn't change.** It carries the modules inline, and Vite's dev server runs on Node.

## Alternatives

- **Detecting Workers from Vite's config.** `@cloudflare/vite-plugin` resolves the `workerd` condition in its Worker environment, but Farm.js's Cloudflare build doesn't, and its SSR build has no other Workers signal. An explicit option and an `api` call that a framework makes can't guess wrong.
- **Compiling with `new WebAssembly.Module` inline.** workerd refuses that too.
- **Emitting the import with the real relative path from the start.** The route module's importer is the route source file, so Vite would resolve the path against the source directory before the chunk exists. The placeholder is resolved once the chunk's own location is known.

## Verification

- `test/core-module-imports.test.ts` builds Rust routes with `"import"`, one of them in a lazily loaded chunk in another directory. It checks that each chunk imports exactly the files written next to it, with nothing read through `new URL` and nothing inlined. The routes then run in a child process that loads `.wasm?module` as a precompiled module and makes `WebAssembly.compile`, `compileStreaming`, and `instantiate` from bytes reject, as workerd does: a route answers, a counter keeps state, a trap throws `ROUTE_TRAPPED`, the next request starts a new instance from the same modules, and the lazily loaded route answers. Without the runtime change, the three runtime tests fail with `ROUTE_INSTANTIATION_FAILED`. It also covers `plugin.api.setCoreModules` and each invalid combination.
- In workerd, through Miniflare 4.20260710.0, with Farm.js 0.2.3's `cloudflare-pages` output and this option set: the polyglot example's Rust primes route answered `{"limit":100000,"primes":9592}` and `405` for `DELETE`, the Go slug route answered with Go and with TinyGo (`scheduler: "none"`), and the Python stats route answered `POST [1,2,3,4]`. Nitro moved each core module into `_worker.js/wasm/`. An outbound Rust route reached a host on its allowlist through Miniflare's outbound service, and another host was refused with `HttpRequestDenied`.
- The compressed size of that app's Worker directory (`gzip -9`), against the 3 MB Free and 10 MB Paid limits: 103 KiB with only a TypeScript route, 220 KiB with the Rust route, 518 KiB with the TinyGo route, 2.0 MiB with the Go route built by Go, and 6.2 MiB with the Python route.

## Consequences

- Rust and TinyGo routes fit a Free plan Worker; a Go route built by Go and a Python route need the Paid plan, and the Python route takes most of its limit.
- An isolate's instances keep state only for the requests that isolate serves, and Cloudflare decides how long it lives.
- On a deployed Worker (Wrangler 4.171.0, Farm.js `cloudflare-module` output from Farm.js `main` at 075aee9b6, Polyroute 0.1.0-beta.5), the TypeScript, Rust, TinyGo, and Python routes answered, and the Worker started in under 10 ms. The Python route's first request took 1.05 s, which instantiates its 11 MB uncompressed core module in that isolate, and the four after it 0.16 to 0.71 s (the test didn't record which isolate served each), against 72 to 272 ms for the others, from one client including the network.
