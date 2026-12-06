# 0058: Share jco's runtime between routes in builds

Status: accepted, 2026-12-05.

## Context

jco embeds its runtime in each component's bindings: about 250 top-level functions and constants named `__jcoEmbeddedRuntime$*`, plus aliases for them, ahead of the component's own `instantiate`. Every route bundles its own copy. In the polyglot example's five routes, 249 top-level statements, 137.5 KB of each route's bindings, are the same text in all five. [ADR 0056](0056-minify-route-bindings-in-builds.md) left sharing them for later.

jco 0.24 keeps an instance's state in objects `instantiate` creates: its handle tables, tasks, and the classes for them come from `_jcoInitialize*` factories it calls. The top level of the bindings holds only functions, constants that are primitives, aliases, two constants polyroute adds (a frozen object and a `Boolean`), and `export const _util = {}`. Across the example's routes that's 935 `const` declarations and 345 functions, with no `let` or `var`. Apart from `instantiate`, each name has the same text in every route.

## Decision

`vite build` moves the declarations routes can share out of each route's bindings, into modules keyed by their content, so a server bundles each one once. `shareDeclarations` in `src/shared-declarations.ts` splits the bindings when the build loads them, before minifying them.

- **What moves.** A function, or a `const` holding a primitive, a function, or a frozen object of those, and only when nothing in the bindings reassigns it or assigns, deletes, or defines its properties. It must not use `import.meta` or `new.target`, and everything it refers to must move too, so a moved declaration can't reach per-route state. Anything else stays in the route, along with every declaration that refers to it. Shadowing isn't tracked, so a local that shares a name with a top-level declaration keeps that declaration in the route.
- **Keys.** A module's key hashes its text and the keys of the modules it imports, so two routes share a module only when it and everything it reaches are the same text. Declarations that refer to each other go in one module. A route whose bindings differ keeps its own copy of what differs, and of what reaches it.
- **Constants and aliases are copied.** A `const` holding a literal or another name is copied into each module that uses it instead of getting a module of its own. Rolldown prints each module's ID in a comment in unminified output, which cost more than the constants: one Rust route went from 103 modules with copying to 184 without.
- **Builds only.** Dev serves each route's bindings as one module, as before, so it doesn't load hundreds of modules per route. The modules are `virtual:polyroute/shared/<key>.js`.

## Alternatives

- **jco's `cmRuntimeEsModule` option.** jco 0.24 can import its runtime from a package instead of embedding it, but no package with that layout is published, and polyroute would have to ship jco's runtime for each jco version it supports.
- **One module with every route's runtime.** It would have to load after every route is transpiled, and a build can't tell when it has loaded its last route.
- **One module per route's whole runtime.** jco embeds only the parts of its runtime a component uses, so a Rust route and a Go route would share nothing.
- **Leaving it to the bundler.** Rolldown doesn't merge identical functions from different modules.

## Verification

- `src/shared-declarations.test.ts` runs split bindings from files: two routes get the same modules for the same runtime, constants and aliases are copied, state and everything that reaches it stay in the route (a `let`, a `Map`, a reassigned function, a function given a property, `import.meta`, an exported object), a declaration whose dependency differs gets a different module, and functions that call each other share one.
- `test/build.test.ts` checks that a debug message of jco's resource tables, which each of the server entry's nine routes embeds, appears once in the built entry, and that two routes in separately loaded chunks load it from one chunk. Both tests fail without this change. Every other test that runs a built route, across `build`, `outbound`, `workers`, and `core-module-imports`, runs it with shared modules.
- Sizes from `vite build` of the example's routes with Vite 8.3.8 and its default `build.minify: false` for SSR, before and after, gzipped in parentheses:

  | Routes              | Before             | After              |
  | ------------------- | ------------------ | ------------------ |
  | Rust primes alone   | 234.0 KB (45.5)    | 239.7 KB (48.3)    |
  | Adding Rust shout   | +194.1 KB (+32.5)  | +119.7 KB (+14.9)  |
  | Adding Go slug      | +275.4 KB (+40.3)  | +201.1 KB (+22.9)  |
  | Adding Python stats | +822.7 KB (+88.3)  | +748.6 KB (+70.9)  |
  | All four            | 1,527.2 KB (206.5) | 1,310.1 KB (157.4) |

  Minified as Farm.js minifies a production server, which drops the module comments, Rust primes alone is 156.0 KB (36.0 gzipped) either way, and all four routes go from 1,082.3 KB (172.1) to 929.4 KB (126.8). The example's `server.js` goes from 1,805 KB (251.6) to 1,513 KB (185.6).

- Starting the example's server on an Apple M1 with Node 24.21.0, median of 15 alternated runs: 74.4 ms to listening before, 68.3 ms after. Its memory after every route had served 50 requests was the same within 1.5 MiB.
- Instructions retired (`/usr/bin/time -l`, which other processes' load doesn't skew the way it skews timings), for the server entry's echo, crate, and counter Rust routes, its echo and counter Go routes, and its echo Python route, called in process in turn, median of three runs each:
  - Loading the entry and 300 rounds of warmup: 7,634 million before, 7,461 million after, 2.3% fewer.
  - Each call after that: 1.110 million before, 1.130 million after, 1.8% more. Two more runs measured 2.3% and 1.8% more.
  - The echo route called on its own: 583.3 thousand per call before, 583.7 thousand after.
  - Peak memory after 1,500 more rounds: 317 MiB before, 298 MiB after.

  The extra instructions appear only when several routes are busy. A moved function collects one set of V8's type feedback for every route, and each route's instance creates its own classes, so the function's property lookups see several shapes where each route's copy saw one. Keeping jco's class factories in each route didn't remove them (3.2% more, with a wider spread), since the moved helpers that use those classes' objects still see every route's.

## Consequences

- Each route after the first adds about 74 KB less to an unminified server bundle, and about 17 KB less gzipped. On Cloudflare, that counts against the Worker's compressed size limit.
- An app with one route gets 5.7 KB bigger unminified, from the module comments, and is the same size minified.
- With several routes busy, each call into a route runs about 2% more instructions, from the type feedback the routes share. One busy route runs the same.
- A server starts sooner and uses less memory, since it parses and compiles jco's runtime once.
- Splitting a route's bindings adds 30 to 110 ms to each build, most of it walking `instantiate`.
