# polyroute

**Write web routes in Rust, Go, Python, or Blood and serve them as standard `fetch` handlers.**

polyroute is a Vite plugin. Put a `route.rs`, `route.go`, `route.py`, or `route.blood` next to your `route.ts`, and the import becomes a module that exports `(request: Request) => Promise<Response>`, the same shape as a TypeScript route handler. The route compiles to a WebAssembly component, which polyroute transpiles to JavaScript and bundles into your server build. A component built in any other language works too, imported as a prebuilt `.wasm` file.

```
app/api/
  hello/route.ts     export function GET(request) { ... }
  primes/route.rs    #[wstd::http_server] async fn main(request, responder) { ... }
  slug/route.go      wasihttp.HandleFunc(func(w http.ResponseWriter, r *http.Request) { ... })
  stats/route.py     def POST(request: Request) -> Response: ...
  greet/route.blood  pub fn handle(request: polyroute.Request) -> polyroute.Response { ... }
```

The build writes a plain JavaScript server and, next to it, a `polyroute/` folder with each route's WebAssembly. Deploy both. The machine that runs them needs Node, nothing else: no Rust, Go, Python, or Blood toolchain, no wasmtime, no extra packages.

> **Experimental.** Install the prerelease with `pnpm add -D @farming-labs/polyroute@beta`.

## What it doesn't do

- **It doesn't make light routes faster than TypeScript.** Routes run as WebAssembly inside V8, and every call between a route and its host goes through jco's JavaScript glue. A Rust route that does almost no work costs about 1.8× a TypeScript one per request, and Go and Python about 4×. Routes that do real work can come out ahead. See [Performance](#performance).
- **It isn't a framework.** It turns a route file into a fetch handler module. Routing, middleware, and serving belong to your framework or server.
- **Routes reach the network only through HTTP, and only to hosts you allow.** A route that sends requests fails to build until you list the hosts it may call. The filesystem and sockets are linked so that language runtimes start, but there's nothing behind them. See [Outbound requests](#outbound-requests) and [What a route can use](#what-a-route-can-use).

## Quick start

You need Node 22 or newer and Vite 8, plus the toolchain for each language you write routes in:

| Language  | Route file                 | Toolchain                                                                                                  |
| --------- | -------------------------- | ---------------------------------------------------------------------------------------------------------- |
| Rust      | `route.rs`                 | Rust with the `wasm32-wasip2` target: `rustup target add wasm32-wasip2`                                    |
| Go        | `route.go` with a `go.mod` | Go 1.27.1 or newer                                                                                         |
| Python    | `route.py`                 | [componentize-py](https://github.com/bytecodealliance/componentize-py) 0.26: `pip install componentize-py` |
| Blood     | `route.blood`              | [Blood](https://github.com/anomalyco/blood#get-started) 0.0.21, Clang 16 or newer, and `wasm-ld`           |
| Any other | `route.wasm`               | Whatever builds a `wasi:http` component for that language                                                  |

The machine that builds needs these. The machine that runs the build output doesn't.

Add the plugin:

```ts
// vite.config.ts
import { polyroute } from "@farming-labs/polyroute";
import { defineConfig } from "vite";

export default defineConfig({
  plugins: [polyroute()],
});
```

Import a route from server code like any other module:

```ts
import greet from "./app/api/greet/route.rs";

const response = await greet.fetch(new Request("http://localhost/api/greet"));
```

For types, reference the module declarations once:

```ts
/// <reference types="@farming-labs/polyroute/modules" />
```

[`examples/polyglot`](examples/polyglot) is a complete app: one route in each of TypeScript, Rust, Go, and Python behind a small file router, with a dev server and a production build.

## Languages

### Rust

Write the route with [wstd](https://crates.io/crates/wstd):

```rust
// app/api/greet/route.rs
use wstd::http::body::IncomingBody;
use wstd::http::server::{Finished, Responder};
use wstd::http::{IntoBody, Request, Response};

#[wstd::http_server]
async fn main(request: Request<IncomingBody>, responder: Responder) -> Finished {
    let path = request.uri().path().to_string();
    let response = Response::builder()
        .header("content-type", "text/plain")
        .body(format!("hello from Rust at {path}").into_body())
        .unwrap();
    responder.respond(response).await
}
```

A lone `route.rs` gets a generated manifest that depends on `wstd = "0.5"`. To add crates, put a `Cargo.toml` next to the route and declare the route as a binary:

```toml
[package]
name = "search-route"
version = "0.0.0"
edition = "2024"

[[bin]]
name = "route"
path = "route.rs"

[dependencies]
wstd = "0.5"
serde_json = "1"

[workspace]
```

polyroute builds that crate as it is. In dev, editing any of its source files rebuilds the route.

During development, editing the source of a local Cargo path dependency under the Vite project root rebuilds the routes that use it. This also works when several routes share a crate outside their own directories.

### Go

A Go route is a `main` package with its own module. Register a standard `net/http` handler with [`wasihttp`](https://github.com/bytecodealliance/go-wasi):

```go
// app/api/greet/route.go
package main

import (
	"fmt"
	"net/http"

	"go.bytecodealliance.org/wasi/wasihttp"
)

func init() {
	wasihttp.HandleFunc(func(w http.ResponseWriter, r *http.Request) {
		fmt.Fprintf(w, "hello from Go at %s\n", r.URL.Path)
	})
}

func main() {}
```

Create the module next to the route. polyroute builds with [componentize-go](https://github.com/bytecodealliance/componentize-go), which runs as a Go tool of the module:

```bash
go mod init example.com/greet
go get go.bytecodealliance.org/wasi@v0.1.3-0.20261119173204-d97e27847973
go get -tool github.com/bytecodealliance/componentize-go@v0.5.3
```

The route needs its own `go.mod` because componentize-go only finds its WIT when it runs from the module root. It also only looks in modules that are already downloaded, so polyroute runs `go mod download` in the route's module before each build. The first build needs access to the Go module proxy, or a module cache that already has the route's dependencies. Every `.go` file in the route's directory is part of the route, and editing any of them, or `go.mod`, rebuilds it in dev.

polyroute builds the route against a patched copy of that `go.bytecodealliance.org/wasi` version. The upstream bindings register a cleanup for every resource and never cancel it, not even on `Drop`. Each new registration costs more than the last, until the instance is replaced. The copy cancels a resource's cleanup when it gives up its handle. It also comes with a patched copy of the runtime module the bindings use, `go.bytecodealliance.org/pkg` v0.4.1. Upstream, each binding pins every buffer it shares with the host, and the buffers the host writes into the guest are never unpinned. The copies hold those buffers only until the binding returns, which costs less and keeps a Go instance's memory flat. The copy also opens the body of a `GET`, `HEAD`, `DELETE`, `OPTIONS`, `CONNECT` or `TRACE` request only when the handler first reads it, so a handler that never reads its body skips six host calls. Its `net/http` response writer holds small writes until they add up to 64 KiB or the handler returns, then sends them in as few host calls as the stream allows: a 100-row `html/template` page takes about 28% less time on jco and 36% less on wasmtime. A handler that returns without writing sends its status and headers with an empty body, as `net/http` does. A header set after the response has started is ignored and only declared trailers are trailers, also as in `net/http`. A handler that sets no `Content-Type` gets one sniffed from the start of its body, as `net/http` does. An informational status such as `103 Early Hints` is skipped, since a route can't send one. A request's `URL` and `ContentLength` are filled in as `net/http`'s server fills them in, and any method reaches the handler as it's spelled, including `PURGE` or a lowercase `patch`; `RemoteAddr` stays empty. `WriteHeader` panics for a code outside 100 to 999, as in `net/http`, and a header the host refuses, such as `Connection`, fails the request with `ROUTE_ERROR` naming the header. The build passes both copies to Go with a temporary `-modfile`, so it doesn't change your `go.mod`, `go.sum`, or module cache. Any other version of either module, a `go.mod` that replaces one, a vendored module, or a `GOFLAGS` that sets `-modfile` builds against the modules as they are. [ADR 0025](docs/decisions/0025-cancel-go-resource-cleanups.md), [ADR 0029](docs/decisions/0029-hold-go-host-buffers-instead-of-pinning.md), [ADR 0030](docs/decisions/0030-open-go-request-bodies-on-first-read.md), [ADR 0034](docs/decisions/0034-batch-go-response-writes.md), [ADR 0035](docs/decisions/0035-send-go-responses-without-writes.md), [ADR 0036](docs/decisions/0036-ignore-go-headers-set-after-writing.md), [ADR 0037](docs/decisions/0037-sniff-go-response-content-types.md), [ADR 0038](docs/decisions/0038-skip-go-informational-statuses.md), [ADR 0039](docs/decisions/0039-fill-go-request-url-and-length.md), [ADR 0044](docs/decisions/0044-fail-go-responses-the-host-refuses.md) and [ADR 0046](docs/decisions/0046-pass-any-method-to-go-handlers.md) have the details and measurements.

#### Go on Windows

componentize-go's Go wrapper downloads its binary the first time it runs. On Windows that download fails with a 404: the wrapper asks for `componentize-go-windows-amd64.tar.gz`, but releases only ship a `.zip`. Until that's fixed upstream, put the binary in the wrapper's cache yourself, once per machine, in PowerShell:

```powershell
$version = "v0.5.3"
$sha256 = "253aec144b983c8d3c5d7fbfacc2e429e6beaa23b75f22cd0c8bb35ade66d06a"
$cache = Join-Path $env:LOCALAPPDATA "bytecodealliance\componentize-go"
$zip = Join-Path $env:TEMP "componentize-go-$version-windows-amd64.zip"
Invoke-WebRequest "https://github.com/bytecodealliance/componentize-go/releases/download/$version/componentize-go-windows-amd64.zip" -OutFile $zip
if ((Get-FileHash $zip -Algorithm SHA256).Hash -ne $sha256) { throw "$zip doesn't match the release checksum." }
Expand-Archive $zip -DestinationPath "$cache\bin" -Force
Copy-Item "$cache\bin\componentize-go.exe" "$cache\bin\componentize-go" -Force
Set-Content "$cache\version.txt" $version -NoNewline
```

The wrapper skips the download when `bin\componentize-go` exists and `version.txt` names its release, and it then runs `componentize-go.exe`. The checksum is the one in the release's `checksums.txt`. CI runs the same steps on its Windows runners.

### Python

A Python route defines a function per HTTP method. Each takes a `Request` and returns a `Response`:

```python
# app/api/greet/route.py
from polyroute import Request, Response


def GET(request: Request) -> Response:
    return Response(f"hello from Python at {request.path}\n")


def POST(request: Request) -> Response:
    return Response.json({"received": request.json()}, status=201)
```

The `polyroute` module comes with the package. It provides:

- `Request`, with `method`, `url`, `path`, `query` (a dict of the first value per key), `headers` (a dict with lowercase names, where `get`, `[]`, and `in` ignore case, so `request.headers.get("Content-Type")` works), `body` (bytes), `text()`, and `json()`.
  polyroute reads the URL, headers, and body from the host the first time the handler uses each, so a handler doesn't pay for what it doesn't read ([ADR 0032](docs/decisions/0032-read-python-requests-on-first-use.md)). [ADR 0041](docs/decisions/0041-look-up-python-request-fields-like-fetch.md) covers the lookups.
- `Response(body=None, status=200, headers=None)`, where `body` may be `str`, `bytes`, or `None`. A `str` body is sent as UTF-8 and typed `text/plain;charset=UTF-8` unless `headers` sets a `content-type`, like a TypeScript route's `new Response(string)` ([ADR 0051](docs/decisions/0051-type-python-text-bodies.md)). There's also `Response.json(data, status=200, headers=None)`.

A function named `GET`, `HEAD`, `QUERY`, `POST`, `PUT`, `PATCH`, `DELETE`, or `OPTIONS` handles that method. Any other method, and one the route doesn't define, gets `405` with an `allow` header, and `HEAD` falls back to `GET`. A handler can be `async def`, to [send requests](#outbound-requests) with `polyroute_fetch`.

Modules next to the route can be imported, as can the standard library. componentize-py imports the route at build time and snapshots it, so top-level code runs once, during the build. CPython 3.14 runs inside the component, whatever Python installed componentize-py.

### Blood

> Blood is in early pre-alpha. It changes between releases, and its README says not to use it in production. polyroute is tested with Blood 0.0.21, and a failed build with another release says so.

A Blood route defines `handle`:

```rust
// app/api/greet/route.blood
@derive(std.Json)
struct Greeting { message: str }

pub fn handle(request: polyroute.Request) -> polyroute.Response {
    let name = request.query("name") ?? "world"
    polyroute.Response.json(Greeting { message: "Hello, $name" })
}
```

The `polyroute` package comes with polyroute. It provides:

- `Request`, with `method`, `target` (the path and query as sent), `path()`, and `query(name)`, which returns the first value, decoded.
- `Response.text(body)`, `Response.json(value)` for a type that derives `std.Json`, `Response.typed(content_type, bytes)`, and `Response.empty(status)`. `with_status` and `with_header` change one.
- `Incoming`, a service with `header(name)`, `headers()`, and `body()`. A handler that uses it says so in its signature: `needs { polyroute.Incoming }`. polyroute reads each from the host when the handler asks.
- `Log`, a service with `info(line)` and `error(line)`, which write to the server's console.

Every `.blood` file in the route's directory is part of the route, except tests (`*_tests.blood`), and so are its subdirectories, up to one with its own `route.blood` or `package.blood`. Editing any of them rebuilds the route in dev, without optimizing it, so measure a Blood route in a production build. To add dependencies, put a `package.blood` next to the route:

```rust
Package {
    name: "greet"
    deps: [Dep { name: "polyroute" }, Dep { name: "csv", source: .Blood }]
}
```

Blood builds a core WebAssembly module that knows nothing of the component model. polyroute gives its imports and exports their WASI names, then wraps it with the `wasm-tools` jco ships, so there's nothing more to install ([ADR 0063](docs/decisions/0063-build-blood-routes.md)).

What a Blood route can't do yet:

- **Send HTTP requests**, or read the clock, random numbers, or the environment. A handler that needs another service fails to build, and the message names it.
- **Say why it trapped.** Blood's freestanding WebAssembly target has no stderr, so a `ROUTE_TRAPPED` error doesn't have the trap's message.

### Any other language: a prebuilt component

Import a `.wasm` file that is a component exporting `wasi:http/incoming-handler@0.2`, and it gets the same exports as any other route. That's the way in for languages polyroute doesn't build itself, and for components built elsewhere in your pipeline. polyroute checks the component's imports at build time, just like a route it built itself. So far only components from the toolchains above have been tested this way.

Core Wasm modules aren't components, so polyroute leaves them, and imports with a Vite query such as `?init` or `?url`, to Vite.

## What a route module exports

| Export                                                              | Value                                                                    |
| ------------------------------------------------------------------- | ------------------------------------------------------------------------ |
| `default`                                                           | `{ route, fetch, prepare }`, where `route` is the file's path            |
| `fetch`                                                             | The fetch handler                                                        |
| `GET`, `HEAD`, `QUERY`, `POST`, `PUT`, `PATCH`, `DELETE`, `OPTIONS` | The same fetch handler, for frameworks that look up a handler per method |

Every method reaches the route, and the route decides what to do with it. A framework that looks up a handler per method sends only the methods it finds, so the module exports `QUERY`, which Farm's routes take, as well ([ADR 0052](docs/decisions/0052-export-query-handlers.md)).

## Instances

Each route keeps one instance of its component and hands it every request, one at a time, like a long-running server process. A route that [sends requests](#outbound-requests) can have several requests waiting at once, so it gets up to 32 instances, one per request in flight:

- **Global state persists between requests:** a `static` in Rust, a package-level variable in Go, a module global in Python. Use it for caches and lookup tables, and don't leave one request's data in it for the next. A Blood route has none: Blood only allows constants at the top level.
- **A trap throws the instance away.** After a panic or an uncaught exception, the next request starts a new instance, so a trap can't affect later requests.
- **Output belongs to its request.** What a route writes to stdout and stderr goes to the console. The stderr in a `ROUTE_TRAPPED` error is only from the request that trapped: its last 20 lines, and, when a Go panic's stack trace is longer than that, the panic's first lines, which say what went wrong ([ADR 0045](docs/decisions/0045-keep-go-panic-messages-in-trap-errors.md)).
- **An instance's memory stays allocated** while the process runs: once per route, or once per instance a route that sends requests has started.
- **A Go instance is replaced after 1,000 requests.** Upstream, Go's WASI bindings (`go.bytecodealliance.org/pkg` v0.4.1) pin every buffer the host writes into the guest and never release it, so a Go instance's memory grows with every request. The modules polyroute builds against release those buffers ([ADR 0029](docs/decisions/0029-hold-go-host-buffers-instead-of-pinning.md)), but a route can still build against the stock ones, so the limit stays for now. A package-level variable in a Go route lasts at most 1,000 requests.
- **A Python instance that componentize-py 0.25 built is replaced once it has sent 32 MiB.** componentize-py 0.25 leaks every `bytes` value a route passes to the host, so such an instance's memory grows by the response bodies, header values, and request bodies it sends. The runtime counts those bytes and starts a new instance after 32 MiB, which takes about 6 ms. A route that sends 64 KB responses gets a new instance every 512 requests, and one that sends 1 KB JSON every 32,000 or so. A module global in such a route lasts until then ([ADR 0033](docs/decisions/0033-replace-python-instances-by-bytes-sent.md)). componentize-py 0.26 frees those values, so polyroute asks `componentize-py --version` when it builds a route, and a route that 0.26 or newer built keeps its instance. A version it can't read keeps the limit ([ADR 0062](docs/decisions/0062-keep-python-instances-componentize-py-0-26-builds.md)).

For strict isolation, give every request a fresh instance instead:

```ts
polyroute({ instances: "per-request" });
```

| `instances`         | Instances       | State between requests | Cost per request                              |
| ------------------- | --------------- | ---------------------- | --------------------------------------------- |
| `"reuse"` (default) | One per route   | Persists               | The handler                                   |
| `"per-request"`     | One per request | None                   | Instantiating the component, then the handler |

[docs/decisions/0001-reuse-route-instances.md](docs/decisions/0001-reuse-route-instances.md) explains the choice.

### Starting a route before its first request

A route compiles its WebAssembly and starts its instance when its first request arrives, so that request is the slowest. `prepare()` does that work ahead of time. A long-running server can call it for each route before it starts listening:

```ts
import slug from "./app/api/slug/route.go";
import stats from "./app/api/stats/route.py";

await Promise.all([slug.prepare(), stats.prepare()]);
server.listen(3000);
```

With `"per-request"`, `prepare()` only compiles. On the experimental wasmtime runtime, it loads the addon and the route's machine code, and the instance still starts with the first request. It rejects with the error the first request would get, and a failed attempt isn't kept, so that request tries again.

In-process, prepared routes answered their first request in 17.5 ms (Rust), 24 ms (Go), and 31 ms (Python), against 23, 54, and 56 ms without `prepare()`. A TypeScript route's first request took 13 to 15 ms. Most of what remains is V8 compiling the functions the request runs. Preparing all three took about 55 ms. Each run was a fresh process; medians of 3 runs on an Apple M1 with Node 24.21.0.

Don't prepare routes where an instance starts for a waiting request, as most serverless functions do. The work then happens before that request instead of during it, and for routes that request doesn't use, it's wasted. [docs/decisions/0027-prepare-routes-before-the-first-request.md](docs/decisions/0027-prepare-routes-before-the-first-request.md) has the details.

## Outbound requests

A route can call other services with its language's own HTTP client. Allow the hosts it may call:

```ts
polyroute({ outbound: { allow: ["api.github.com", "*.example.com", "localhost:8787"] } });
```

| Entry              | Allows                                       |
| ------------------ | -------------------------------------------- |
| `"api.github.com"` | That host, on any port                       |
| `"localhost:8787"` | That host, on that port only                 |
| `"*.example.com"`  | Its subdomains, but not `example.com` itself |
| `"*"`              | Any host                                     |

Nothing is allowed by default. A route that sends requests fails to build with `OUTBOUND_NOT_ALLOWED` until `outbound` is set, and a request to a host that isn't listed fails with the `wasi:http` error `HTTP-request-denied`. The route gets that error from its client, as it would a refused connection, and can answer however it likes.

| Language         | Client                                                                                      |
| ---------------- | ------------------------------------------------------------------------------------------- |
| Rust             | `wstd::http::Client`                                                                        |
| Go               | `net/http`, with `wasihttp.DefaultClient` or a `wasihttp.Transport`                         |
| Python           | `fetch` from `polyroute_fetch`, in an `async def` handler, or componentize-py's `poll_loop` |
| Prebuilt `.wasm` | Anything built on `wasi:http/outgoing-handler@0.2`                                          |

```rust
// app/api/user/route.rs
use wstd::http::body::IncomingBody;
use wstd::http::server::{Finished, Responder};
use wstd::http::{Client, IntoBody, Request, Response, StatusCode};

#[wstd::http_server]
async fn main(_request: Request<IncomingBody>, responder: Responder) -> Finished {
    let upstream = Request::get("https://api.github.com/users/octocat")
        .header("user-agent", "polyroute")
        .body(wstd::io::empty())
        .unwrap();
    let response = match Client::new().send(upstream).await {
        Ok(mut user) => {
            let body = user.body_mut().bytes().await.unwrap_or_default();
            Response::new(body.into_body())
        }
        Err(error) => Response::builder()
            .status(StatusCode::BAD_GATEWAY)
            .body(format!("{error:?}").into_body())
            .unwrap(),
    };
    responder.respond(response).await
}
```

In Python, `fetch(url, method="GET", headers=None, body=None)` returns a `Response` with `status`, `headers` (a list of name and value pairs), and `body` (bytes, read in full). A failed request raises `componentize_py_types.Err`, whose `value` is the `wasi:http` error code, such as `ErrorCode_HttpRequestDenied()`. `asyncio.gather` sends several requests at once.

```python
# app/api/user/route.py
from componentize_py_types import Err
from polyroute import Request, Response
from polyroute_fetch import fetch


async def GET(request: Request) -> Response:
    try:
        user = await fetch(
            "https://api.github.com/users/octocat", headers={"user-agent": "polyroute"}
        )
    except Err as error:
        return Response(repr(error.value), status=502)
    return Response(user.body, status=user.status)
```

`polyroute_fetch` is built on componentize-py's bundled `poll_loop`, and polyroute runs async handlers on its event loop. componentize-py puts every interface in the world into the component, whether the code uses it or not, so polyroute builds a Python route with `wasi:http/outgoing-handler` only when one of its files imports `polyroute_fetch` or `poll_loop`. `urllib` and `requests` open sockets, which polyroute denies.

While a route waits for a response, the rest of the server keeps running. By default, polyroute transpiles a route that imports `wasi:http/outgoing-handler` with [JSPI](https://v8.dev/blog/jspi), which lets V8 suspend the route's WebAssembly while JavaScript awaits a `fetch`. Its timers suspend it the same way. Routes that don't send requests are transpiled and run exactly as before. [docs/decisions/0003-outbound-http-with-jspi.md](docs/decisions/0003-outbound-http-with-jspi.md) explains the design.

- **It needs Node 24, Bun 1.3.10, Deno 2.3.2, or later.** Earlier releases, such as Node 22, have no JSPI, so there a route that sends requests fails with `UNSUPPORTED_RUNTIME`, and every other route keeps working.
- **It costs more than `fetch` from TypeScript.** Forwarding one request used 228 µs of CPU in a Rust route, 453 µs in Go, and 473 µs in Python, against 59 µs for a TypeScript handler calling `fetch`. With 10 requests in flight, they served 5,308, 2,412, and 2,348 requests/s, against 19,004. The `fetch` underneath costs the same either way. The difference is the route itself: its WebAssembly, more than 45 host calls through jco's glue, and the promises around the wait. Suspending and resuming costs about a microsecond. Measured in-process against a local server on an Apple M1 with Node 24.21.0, median of 30 interleaved rounds. `pnpm bench` measures the example's relay route over HTTP.
- **JSPI costs a little on every request**, including ones that send nothing: a minimal Rust route took 52 µs a request in-process transpiled with JSPI, against 47 µs without.
- **Bodies are buffered.** The request is sent once the route has written all of its body, and the route sees the response once all of it has arrived.
- **Compression is undone for the route.** polyroute asks for an uncompressed response unless the route sets `accept-encoding`. When `fetch` decodes a compressed response anyway, polyroute drops `content-encoding` and `content-length`, which describe the compressed bytes.
- **Redirects aren't followed for the route.** A client that follows them, such as Go's `http.Client`, sends a request per hop, and each hop is checked against `allow`.
- **Timeouts.** `connect-timeout` and `first-byte-timeout` from `request-options` together limit the wait for the response headers, and `between-bytes-timeout` limits each wait for more of the body. Requests still running when the route's handler returns are cancelled.

## The wasmtime runtime (experimental)

By default, jco transpiles each route to JavaScript, and the server runs its WebAssembly in V8. With `experimental.runtime: "wasmtime"`, `vite build` compiles each route to machine code for the building machine instead. The server then runs that code in [wasmtime](https://wasmtime.dev) through a Node-API addon:

```ts
polyroute({ experimental: { runtime: "wasmtime" } });
```

It's a prototype from [RFC 0001](https://github.com/farming-labs/polyroute/pull/15), part 2, and it may change or go away in any release.

- **It needs the addon.** Add `@farming-labs/polyroute-wasmtime` to the app. It isn't published yet, so build it in this repository with `pnpm --filter @farming-labs/polyroute-wasmtime build`, which needs Rust.
- **The deployed addon has no compiler.** The package builds separate compiler and runtime binaries. Only the runtime binary is copied into the server bundle; it loads precompiled components without Cranelift.
- **It builds for this OS and architecture.** The build writes each route's machine code to `polyroute/<hash>/<target>.cwasm`, and copies the addon to `polyroute/wasmtime/<target>.node`, next to the chunk that loads them. Components use the target's baseline CPU features, so they do not require optional instructions detected on the builder. Deploy that folder to a server with the same OS and architecture. Rebuild older output to replace host-tuned components; the new cache format doesn't overwrite the earlier entries, and they're removed once the cache passes its [limit](docs/decisions/0057-limit-route-caches.md). A server that can't load either file fails with `RUNTIME_UNAVAILABLE` on the route's first request. It never falls back to jco. See [the CPU compatibility decision](docs/decisions/0019-native-cpu-baseline.md).
- **Dev still uses jco.** Only `vite build` uses wasmtime.
- **Python batches buffered HTTP transfers.** Native builds use a private host interface to read the request and send the completed response. The Python `Request`, `Response`, and handler API stays the same; status, header, and body validation still uses the WASI host. Default builds and dev use standard `wasi:http` interfaces. See [the transfer design](docs/decisions/0007-native-python-http-transfers.md).
- **Existing Go modules need the response-writer fix.** With `go.bytecodealliance.org/wasi` v0.1.2, a single response write larger than 1 MiB traps in the native runtime. The setup command above pins the merged upstream fix. In an existing route module, run `go get go.bytecodealliance.org/wasi@v0.1.3-0.20261119173204-d97e27847973`; Polyroute does not rewrite caller dependencies. See [the regression and upstream adoption](docs/decisions/0009-go-response-write-budget.md).
- **Outbound routes use native workers.** They call the same JavaScript HTTP host and enforce the same `outbound.allow` policy. They do not require JSPI, including on Node 22. At most 32 requests run per route at once, including in `"per-request"` mode; additional calls wait for a worker.
- **Everything else matches the default runtime.** [Instances](#instances) work the same way, including `"per-request"` and Go's limit of 1,000 requests per instance, and so does the [list of what a route can use](#what-a-route-can-use). Errors use the same codes, and a `ROUTE_TRAPPED` error carries the trapped request's stderr. Routes without outbound imports make one synchronous call into the addon. [The outbound design](docs/decisions/0004-native-outbound-http.md) describes worker ownership and cancellation.

Historical measurements from the prototype before outbound support, excluding its relay route. Apple M1, Node 24.21.0, both builds alternating, median shown:

| Route                   | Cold start, jco | Cold start, wasmtime | Requests/s at 1 connection, jco → wasmtime | At 10 connections |
| ----------------------- | --------------: | -------------------: | -----------------------------------------: | ----------------: |
| TypeScript              |          133 ms |               114 ms |                            10,838 → 10,703 |   20,876 → 21,343 |
| Rust (little work)      |          152 ms |               112 ms |                              7,593 → 8,475 |   15,503 → 13,754 |
| Rust (primes to 10,000) |          159 ms |               116 ms |                              4,611 → 4,036 |     6,009 → 4,880 |
| Go                      |          223 ms |               116 ms |                              3,988 → 5,006 |     5,474 → 6,537 |
| Python                  |          237 ms |               123 ms |                              3,684 → 3,981 |     4,383 → 4,239 |

Cold start is 10 runs per route, and throughput is five 4-second rounds after a 2-second warmup. The load average from other processes was 4 to 27 during the runs, and single rounds varied by up to 3.5×, so read the throughput columns as rough. The bundle no longer parses jco's bindings, so `server.js` went from 2.2 MB to 12 KB, and every route answered its first request within 9 ms of the TypeScript route.

Throughput is mixed. In process, a request cost less CPU in wasmtime for every language: 51 µs against 68 µs for a Rust echo route, 173 µs against 288 µs for Go, and 197 µs against 228 µs for Python (median of 20 interleaved rounds). Over HTTP, Node's server costs every route the same, so the gap is smaller and within the noise for the light routes. The primes route is slower in wasmtime: on a tight loop like that one, V8's optimizing compiler makes faster code than Cranelift.

The deploy is bigger: the example's `dist` is 59 MB with wasmtime against 27 MB with jco. Python's machine code is 32 MB, Go's 14 MB, each Rust route's 0.7 MB, and the addon 14 MB.

## Worker threads (experimental)

A route's WebAssembly runs on the server's main thread, so while a route computes, every other request waits, TypeScript routes included. With `experimental.workers`, `vite build` moves the routes you list onto worker threads:

```ts
polyroute({ experimental: { workers: { routes: ["app/api/primes/route.rs"] } } });
```

- **List the routes that compute.** A route that does little work gets slower, since each request costs a message to a thread and back. `workers: true` moves every route.
- **Paths are relative to Vite's `root`.** A build fails with `INVALID_OPTIONS` when a listed file doesn't exist, so a typo can't silently leave a route on the main thread.
- **Each route gets its own pool.** `threads` sets the pool size; it defaults to one less than the server's `os.availableParallelism()`, and at least 1. Threads start as a route's requests need them, or all at once with [`prepare()`](#starting-a-route-before-its-first-request), and `close()` stops them.
- **[Instances](#instances) work per thread.** Global state lasts across the requests one thread serves, not across threads, and memory grows with the thread count. An outbound route's limit of 32 concurrent requests applies per thread. A trap throws `ROUTE_TRAPPED` and replaces that thread's instance, as on the main thread.
- **A thread that exits fails the requests it was serving** with `ROUTE_WORKER_FAILED` and leaves the pool. A replacement starts when a request arrives while every remaining thread is busy.
- **The build writes one more chunk per worker route**, `polyroute-worker-<hash>.js`, with that route's core modules in a `polyroute/` folder beside it. Deploy the whole output, as with any route.
- **Dev serves routes on the main thread.** Only `vite build` uses workers, and it can't be combined with `experimental.runtime: "wasmtime"` yet.

On an Apple M1 with Node 24.21.0, a Farm.js production server took 10 connections counting primes below 100,000 in Rust while a probe called a TypeScript route every 5 ms. With the Rust route on the main thread, the TypeScript route answered at 24 to 72 ms p50. With the Rust route on two worker threads, it answered at 1.4 to 2.9 ms. The Rust route's own throughput didn't reliably change: it served 192 to 257 requests per second on workers and 123 to 337 on the main thread. Ranges are four interleaved rounds with other processes holding the load average at 9 to 13. More threads serve more requests only while cores are idle. [docs/benchmarks/2026-12-01-route-performance-round.md](docs/benchmarks/2026-12-01-route-performance-round.md) has the method, the throughput runs, and the other changes this round measured and rejected. [ADR 0053](docs/decisions/0053-run-routes-on-worker-threads.md) records the design.

## TinyGo (experimental)

With `experimental.tinygo`, `vite build` compiles Go routes with [TinyGo](https://tinygo.org) instead of Go. The route's source and its `go.mod` stay the same. The build uses polyroute's patched SDK, with its own copy of the patched runtime module that leaves `cabi_realloc` to TinyGo's runtime:

```ts
polyroute({ experimental: { tinygo: { scheduler: "none" } } });
```

- **It needs TinyGo 0.45 or later on PATH**, and the two tools its `wasip2` target runs: [`wasm-tools`](https://github.com/bytecodealliance/wasm-tools) and binaryen's `wasm-opt`. A missing one fails the build with `TOOLCHAIN_MISSING`.
- **`scheduler: "none"` makes each request cheaper**, but a route that starts a goroutine, or uses a package that does, fails to build with a message that says so. `tinygo: true` keeps TinyGo's default scheduler, which runs goroutines.
- **TinyGo supports less of Go.** Its standard library and reflection support are narrower, so some packages don't build. The build error is TinyGo's own.
- **Dev builds with Go.** A TinyGo build is an LLVM compile, 25 to 40 seconds for the slug route here, so only `vite build` uses it, and a route that only TinyGo rejects fails at build time. It can't be combined with `experimental.runtime: "wasmtime"` yet.
- **Instances last 1,000 requests, as with Go.** TinyGo's runtime keeps each buffer the host writes into the route until the instance is replaced. Over 990 requests, the slug route's memory grew from 0.4 to 1.5 MB with TinyGo and from 0.2 to 3 MB without a scheduler, against 5.5 to 9.5 MB with Go.

The polyglot example's Go slug route, measured in process on an Apple M1 with Node 24.21.0: 8 interleaved rounds, each build in a fresh process, CPU time per request from 7 batches of 400 after 300 warmup requests. Two identical Go builds came out 0.4% apart. Other processes held the load average at 7 to 11.

| Build                       | CPU per request | First request | Core modules |
| --------------------------- | --------------: | ------------: | -----------: |
| Go (componentize-go)        |          366 µs |        137 ms |       6.9 MB |
| TinyGo                      |  334 µs (−8.6%) |         65 ms |       1.8 MB |
| TinyGo, `scheduler: "none"` | 249 µs (−31.9%) |         40 ms |       0.9 MB |

[ADR 0054](docs/decisions/0054-build-go-routes-with-tinygo.md) records the design, and the [performance round](docs/benchmarks/2026-12-01-route-performance-round.md) has the method.

## Cloudflare Workers (experimental)

A Worker can't read files, and workerd refuses to compile WebAssembly from bytes, so a route built the default way can't load its core modules there. With `experimental.coreModules: "import"`, `vite build` imports them instead:

```ts
polyroute({ experimental: { coreModules: "import" } });
```

- **The bundler that packages the Worker loads them.** Each route imports `./polyroute/<hash>/<file>.wasm?module`, a file `vite build` writes next to the route's chunk. Wrangler's default module rules and Nitro's Cloudflare presets turn that import into a `WebAssembly.Module`, which Cloudflare compiles when the Worker is uploaded. Node can't load such an import, so this output runs only where one of them packaged it.
- **A framework can choose it for you.** One that builds for Workers calls `plugin.api.setCoreModules("import")` on the plugin named `polyroute` before the build starts.
- **[Instances](#instances) belong to an isolate.** Global state lasts across the requests one isolate serves, and Cloudflare starts and evicts isolates as it likes.
- **[Outbound requests](#outbound-requests) work.** workerd has the WebAssembly Promise Integration they need, and the allowlist applies as on Node.
- **Size counts against the Worker's limit**, 3 MB compressed on the Free plan and 10 MB on Paid. A Farm.js app's whole Worker directory, compressed with `gzip -9`: 103 KiB with only a TypeScript route, 220 KiB with the Rust prime-counting route, 518 KiB with the Go slug route built by [TinyGo](#tinygo-experimental) without a scheduler, 2.0 MiB with it built by Go, and 6.2 MiB with the Python stats route built by componentize-py 0.25.1 (0.26.0 adds 164 KiB).
- **Dev doesn't change.** It carries core modules inline. The option can't be combined with `experimental.workers`, which starts threads from files, or `experimental.runtime: "wasmtime"`; either fails with `INVALID_OPTIONS`.

Checked in workerd through Miniflare 4.20260710.0, with Farm.js 0.2.3's `cloudflare-pages` output: the Rust, Go, TinyGo, and Python example routes answered as they do on Node, and an outbound Rust route reached an allowed host and was refused another. Deployed to Cloudflare with Wrangler 4.171.0 and Farm.js's `cloudflare-module` preset, a Worker with a TypeScript route and the Rust, TinyGo, and Python example routes started in under 10 ms and answered every route. From one client, including the network, the TypeScript, Rust, and TinyGo routes took 72 to 272 ms. The Python route took 1.05 s on its first request, which instantiates its 11 MB uncompressed core module in that isolate, and 0.16 to 0.71 s on the four after it; the test didn't record which isolate served each request. [ADR 0055](docs/decisions/0055-import-core-modules-on-cloudflare-workers.md) records the design.

## Bun and Deno

`vite build` still runs on Node, but the server it builds also runs on Bun and Deno. Deno needs permission to read the route files, serve HTTP, and read the environment:

```sh
bun dist/server.js
deno run --allow-read --allow-net --allow-env dist/server.js
```

- **[Outbound requests](#outbound-requests) need Bun 1.3.10 or Deno 2.3.2**, the first releases with JSPI. On earlier releases, a route that sends requests fails with `UNSUPPORTED_RUNTIME`, and every other route keeps working.
- **[Worker threads](#worker-threads-experimental) work on both.**
- **[The wasmtime runtime](#the-wasmtime-runtime-experimental) is untested on both.** It loads a Node addon.

The polyglot example's 15 smoke checks passed with Bun 1.3.10 and 1.4.5 and Deno 2.3.2, 2.4.0, and 2.9.8 on macOS arm64, from the workspace and from the packed tarball, with and without `experimental.workers`. Bun 1.2.3 and 1.3.9 and Deno 2.3.1 answered every route except the one that sends requests. CI serves the packed example with Bun 1.3.10 and Deno 2.3.2 on Linux: `pnpm smoke:packed --server bun` and `--server deno`.

## How it works

1. The language's toolchain compiles the route to a WebAssembly component:
   - Rust: `cargo build --release --target wasm32-wasip2`. All Rust routes share one target directory under Vite's cache directory (`node_modules/.vite/polyroute`), so dependencies compile once.
   - Go: `go tool componentize-go build`.
   - Python: `componentize-py`, against the `polyroute:route/route` world in [`wit/`](packages/polyroute/wit), or `polyroute:route/outbound-route` for a route that [sends requests](#outbound-requests). Native builds select the corresponding `native-route` or `native-outbound-route` world, which adds the private buffered transfer interface.
   - Blood: `blood build --target wasm32-unknown-unknown --emit cdylib`, in a workspace polyroute writes under Vite's cache directory with a copy of the route's files. polyroute turns the module into a component against `polyroute:route/route`.
   - Prebuilt components are read as they are.
2. [jco](https://github.com/bytecodealliance/jco) transpiles the component into JavaScript bindings and core Wasm modules, with its sync fast path, which calls the route's exports and imports without jco's async task bookkeeping ([ADR 0059](docs/decisions/0059-transpile-with-jco-0-25.md)). jco can't combine that with JSPI, so in a route that sends requests polyroute rewrites the bindings so calls into its synchronous host skip the bookkeeping ([why that's safe](docs/decisions/0002-skip-sync-task-bookkeeping.md)). Each list of request headers is copied into the guest in one pass, instead of one header at a time ([0028](docs/decisions/0028-copy-header-lists-in-one-pass.md)). Body bytes are copied once on their way across: the host keeps the copy jco makes of what the guest writes, and hands jco views of a request's body to copy into the guest ([0031](docs/decisions/0031-copy-route-bodies-once.md)). A route that sends requests is transpiled with JSPI, and the rewrite skips the two imports that can suspend (see [Outbound requests](#outbound-requests)). Its suspended calls resume with `setImmediate`, where jco would make a new `MessageChannel` for each. A route is transpiled with jco's debug logs only when `JCO_DEBUG` is set while it's transpiled. The output is cached by content hash, in a cache that keeps up to 512 MiB and removes the least recently used routes past that ([ADR 0057](docs/decisions/0057-limit-route-caches.md)).
3. The bindings are bundled into your server build, together with polyroute's runtime. `vite build` moves the parts of jco's runtime that every route's bindings repeat into modules the routes share, so the server bundles them once ([ADR 0058](docs/decisions/0058-share-jco-runtime-between-routes.md)), and minifies the bindings, keeping function and class names; dev serves them as they are. The core modules are written to a `polyroute/` folder next to the chunk that loads them, so starting the server doesn't parse any route's WebAssembly. In dev, they're inlined instead.
4. At runtime, polyroute hosts the component in process with a small in-memory implementation of the WASI 0.2 interfaces an HTTP handler uses. The first request to a route instantiates its component, unless [`prepare()`](#starting-a-route-before-its-first-request) already has, and later requests reuse that instance. See [Instances](#instances).

## What a route can use

| Available                                                                      | Not yet                                                 |
| ------------------------------------------------------------------------------ | ------------------------------------------------------- |
| Request method, path, query, headers, and body                                 | Files: there are no preopened directories               |
| Responses with any status (200 to 599), headers, and body                      | Sockets: every call returns `access-denied`             |
| `stdout` and `stderr`, forwarded to `console.log` and `console.error`          | Environment variables (routes see an empty environment) |
| Clocks and timers                                                              | Request and response trailers                           |
| Random numbers                                                                 |                                                         |
| HTTP requests to hosts you allow (see [Outbound requests](#outbound-requests)) |                                                         |

Language runtimes such as CPython and Go's `syscall` package import the filesystem and sockets at startup, whether or not the route uses them. polyroute links those interfaces with nothing behind them, so the route starts but can't open a file or a connection.

The build checks every other interface a route imports. If one isn't available, the build fails and names it:

```
`app/api/cache/route.rs` imports `wasi:keyvalue/store`, which polyroute's
embedded runtime doesn't provide. ...
```

A response whose status is outside 200 to 599 fails with `ROUTE_INVALID_RESPONSE` on both runtimes, since a `Response` can't have it. [ADR 0043](docs/decisions/0043-refuse-statuses-a-response-cant-have.md) has the details.

Hop-by-hop headers (`connection`, `keep-alive`, `transfer-encoding`, `upgrade`, `host`, and similar) are hidden from routes, and routes can't set them. Both runtimes refuse the same header values: a control character other than tab, a `content-length` that isn't a whole number, and a second `content-length` ([ADR 0048](docs/decisions/0048-check-headers-like-wasmtime-on-jco.md)).

A Python route that sets a header the host refuses, such as `connection` or a name with a space, fails with `ROUTE_ERROR`, and the message names the header and says why: `can't send the header connection: routes can't set it`. [ADR 0047](docs/decisions/0047-name-refused-python-headers.md) has the details.

A response finished with trailers fails with `ROUTE_INVALID_RESPONSE`, and the message names them. A `Response` can't carry trailers, so send them as headers instead. [ADR 0040](docs/decisions/0040-refuse-response-trailers-by-name.md) has the details.

A response's `content-length` must match the bytes the route wrote, except in a response to `HEAD` or a `304`, which may declare the length of the body HTTP doesn't send, as Go's `http.ServeContent` and `http.FileServer` do. The body of either is left out. [ADR 0042](docs/decisions/0042-allow-lengths-of-unsent-bodies.md) has the details.

A `204` or `205` sends no body either, so its `content-length` is left out with the body, in answer to `HEAD` too. HTTP/1.1 reads a `205`'s length as bytes still to come, and a client would wait for them. [ADR 0050](docs/decisions/0050-drop-lengths-of-no-content-responses.md) has the details.

## Errors

Every error polyroute throws is a `PolyrouteError` with a stable `code`:

| Code                         | When                                                                                        |
| ---------------------------- | ------------------------------------------------------------------------------------------- |
| `INVALID_OPTIONS`            | `polyroute()` got an option value it doesn't accept                                         |
| `TOOLCHAIN_MISSING`          | `cargo`, `go`, `componentize-py`, `blood`, or a TinyGo tool isn't on `PATH`                 |
| `TARGET_MISSING`             | The `wasm32-wasip2` Rust target isn't installed                                             |
| `BUILD_FAILED`               | The route doesn't compile; the message includes the toolchain's output                      |
| `CLIENT_IMPORT`              | A route was imported from browser code                                                      |
| `UNSUPPORTED_IMPORT`         | The route needs an interface the runtime doesn't provide                                    |
| `OUTBOUND_NOT_ALLOWED`       | The route sends HTTP requests, but `outbound` isn't set                                     |
| `MISSING_HANDLER`            | The component doesn't export `wasi:http/incoming-handler`, or a Blood route has no `handle` |
| `ROUTE_INSTANTIATION_FAILED` | The compiled route couldn't be instantiated                                                 |
| `UNSUPPORTED_RUNTIME`        | The route sends HTTP requests, and the runtime has no JSPI                                  |
| `RUNTIME_UNAVAILABLE`        | The wasmtime runtime can't load its addon or a route's machine code                         |
| `ROUTE_TRAPPED`              | The route panicked, raised, or trapped; the message includes its stderr                     |
| `ROUTE_NO_RESPONSE`          | The route returned without responding                                                       |
| `ROUTE_ERROR`                | The route responded with a `wasi:http` error code                                           |
| `ROUTE_INVALID_RESPONSE`     | The response can't be sent, for example an unfinished body                                  |
| `ROUTE_WORKER_FAILED`        | A route's worker thread exited or failed to start, or the route closed                      |

A trapped request throws from `fetch`, so your framework's error handling decides what the client sees.

A `ROUTE_ERROR` message names the code as `wasi:http` spells it, with the route's message when the code carries one: `HTTP-request-denied`, or `internal-error: ` followed by the message. Both runtimes write it the same way ([ADR 0049](docs/decisions/0049-name-error-codes-like-jco.md)).

## Performance

For language comparisons, use `node scripts/bench.mjs --matched`. It pairs the Rust and Blood prime routes, Rust relay route, Go slug route, and Python statistics route with TypeScript implementations of the same workloads. Every paired response must match the same expected bytes. The greeting is a server overhead reference, not a substitute for these workload baselines.

For [worker threads](#worker-threads-experimental), `node scripts/bench.mjs --mixed --baseline <file>` keeps every connection on primes to 100,000 while one more loop calls the light TypeScript route, and reports that route's latency beside the heavy route's throughput. `--heavy` and `--light` pick other routes.

The [Farm production probe](probes/farm/README.md) packages one Rust route for a Farm Node server and a direct WASI HTTP host. Its [latency measurements](docs/benchmarks/2026-11-26-farm-route-output.md) include matched TypeScript, a repeated baseline, light and CPU-heavy requests, and local process starts.

Use the same production app, inputs, machine, and connection count for each runtime. For example, after building both runtimes:

```bash
node scripts/bench.mjs --server /path/to/native/server.js --baseline /path/to/jco/server.js --matched --rounds 9 --duration 5 --warmup 2 --connections 1 --json > /tmp/polyroute-throughput.json
node scripts/bench.mjs --server /path/to/native/server.js --baseline /path/to/jco/server.js --matched --cold --rounds 20 --json > /tmp/polyroute-cold.json
```

Repeat throughput with `--connections 10`. Measure A/A noise by passing the same server file as both `--server` and `--baseline`. Each round reverses both the route and build order. `--json` writes a versioned report with every round, median throughput, median p50/p95/p99 request latency, cold-start median/p95, errors including warmup, and CPU, OS, Node, and load-average details. No samples are discarded. Keep raw reports outside the repository, report losses, and treat effects smaller than A/A variation as inconclusive. Include the outbound relay in both builds; omitting it does not satisfy native acceptance.

The historical table below measures different workloads and cannot establish a language speedup:

Measured with `pnpm bench` on the example's production build, with all routes served by one Node process and every response body checked:

| Route                                           | Requests/s |     p50 |    p99 | With a fresh instance per request |
| ----------------------------------------------- | ---------: | ------: | -----: | --------------------------------: |
| TypeScript `GET /api/hello`                     |     25,603 | 0.33 ms | 1.8 ms |                                 – |
| Rust `GET /api/primes?limit=2` (almost no work) |     14,004 | 0.53 ms | 3.3 ms |                             2,321 |
| Rust `GET /api/primes?limit=10000`              |      6,706 |  1.2 ms | 3.6 ms |                             2,028 |
| Go `GET /api/slug?text=hello`                   |      5,785 |  1.3 ms | 6.1 ms |                               400 |
| Python `POST /api/stats`                        |      6,240 |  1.2 ms | 5.9 ms |                               108 |

Apple M1, Node 24.21.0, 10 connections, three 4-second rounds per route after a 1-second warmup, median shown. The first columns come from rounds alternated with the build from before the bindings rewrite described below, which served 11,167, 5,383, 3,731, and 4,440 requests/s on the four non-TypeScript rows. The TypeScript route, which the rewrite doesn't touch, differed by 2.4% between the two builds, and single rounds varied by up to 25%, so read the numbers as rough. The last column is the same build with `instances: "per-request"`, measured in a second run. The Go row includes replacing its instance every 1,000 requests (see [Instances](#instances)).

Reusing the instance removes the biggest cost, which grew with the component: 254 KiB for Rust, 6.9 MB for Go, and 18.5 MB for Python, an interpreter plus a heap snapshot. A non-TypeScript route still costs more per request than a TypeScript one, about 1.8× for Rust and 4× for Go and Python here. Every call between the route and its host goes through jco's glue. jco runs each call through its async task runtime, even when both sides are synchronous, so polyroute rewrites the bindings to skip that for its synchronous host ([0002](docs/decisions/0002-skip-sync-task-bookkeeping.md)). That halved the Rust route's cost measured in-process, from 45 µs to 24 µs a request. A CPU profile of the rewritten route still puts 41% of its time in jco's bindings and 7% in the route's own WebAssembly. Most of the rest is undici's `Request` and `Response`, polyroute's host, and V8 itself. Over HTTP, Node's server adds the same cost to every route, TypeScript included.

### Cold start

`node scripts/bench.mjs --cold` starts a new server for every sample and times its first verified response. The timer stops before process cleanup. This measures local process startup, not a deployed provider's scheduling, download, or initialization time.

The historical cold-start measurements below and in the experimental runtime section used a timer that also included process shutdown. They need to be rerun with the corrected timer before using them to judge the native runtime's acceptance criteria.

| Route                   | Core modules inlined (before) | Core modules as files |
| ----------------------- | ----------------------------: | --------------------: |
| TypeScript              |                        324 ms |                139 ms |
| Rust (little work)      |                        349 ms |                168 ms |
| Rust (primes to 10,000) |                        358 ms |                165 ms |
| Go                      |                        433 ms |                253 ms |
| Python                  |                        486 ms |                235 ms |

Apple M1, Node 24.21.0, 10 runs per route alternating between the two builds, median shown. Other processes kept the load average around 20 during the run, so the absolute numbers are high. In a quieter run, a 3-line Node `http` server answered its first request in about 50 ms. The server bundle used to carry every route's core modules as base64, 35 MB of a 37.4 MB `server.js`, and every cold start parsed all of it, TypeScript routes included. Now `server.js` is 2.2 MB, and a route reads its own files on its first request. What's left includes about 2 MB of jco bindings, one copy per route, which a server that imports all its routes up front parses when it starts.

On real work, the gap goes the other way. Counting primes below 100,000, the Rust route served 439 requests/s, the same algorithm in a plain Node server 245, and `wasmtime serve`, which runs the same component across several threads, 1,506. Those are single 5-second runs with 10 connections.

So use polyroute when you want to write a route in another language and deploy it wherever Node runs. [The experimental wasmtime runtime](#the-wasmtime-runtime-experimental) loads machine code compiled at build time. [RFC 0001](docs/rfcs/0001-native-runtime.md) records its design and outstanding performance acceptance.

## Limits

- Rust routes build with wstd 0.5, Go routes with componentize-go 0.5.3 and go-wasi `v0.1.3-0.20261119173204-d97e27847973` (or TinyGo 0.45 with [`experimental.tinygo`](#tinygo-experimental)), and Python routes with componentize-py 0.26.
- componentize-py doesn't build the same component twice from the same sources ([componentize-py#247](https://github.com/bytecodealliance/componentize-py/issues/247)), so each build of a Python route transpiles it again and writes its core modules to a new `polyroute/<hash>/` folder.
- Python routes can import the standard library and modules next to the route. Third-party packages are untested; componentize-py picks up the active virtual environment's `site-packages`, so build in a clean one.
- Request and response bodies are buffered in memory. Streaming isn't supported yet.
- A route that sleeps blocks the Node event loop while it sleeps, unless it [sends requests](#outbound-requests), which makes its timers suspend it instead, or runs on [worker threads](#worker-threads-experimental).
- Core modules deploy as files next to the server: about 19 MB for a Python route, 7 MB for a Go route, and 250 KB for a Rust route. A deploy that copies `server.js` without its `polyroute/` folder fails with `ROUTE_INSTANTIATION_FAILED` on each route's first request.
- Each route bundles its own part of jco's glue code. `vite build` minifies it ([ADR 0056](docs/decisions/0056-minify-route-bindings-in-builds.md)) and bundles the runtime routes share once ([ADR 0058](docs/decisions/0058-share-jco-runtime-between-routes.md)), and each route still adds about 95 KB for Rust, 200 KB for Go, and 650 KB for Python, before compression.
- `experimental.runtime: "wasmtime"` builds for the building machine only and has only been measured on macOS arm64. Its earlier measurements predate outbound support.
- The first build of each language is slow: Rust compiles wstd, and componentize-go downloads itself on first use. Later builds are incremental.
- Tested on macOS arm64 with Node 24. Windows and Linux run in CI but haven't been verified by hand. The built server also runs on [Bun and Deno](#bun-and-deno), where `experimental.runtime: "wasmtime"` is untested. Cloudflare Workers need [`experimental.coreModules: "import"`](#cloudflare-workers-experimental).

## Development

The tests build real routes, so they need every toolchain from the [quick start](#quick-start), plus TinyGo, `wasm-tools`, and binaryen's `wasm-opt` for the [`experimental.tinygo`](#tinygo-experimental) tests.

```bash
pnpm install
pnpm --filter @farming-labs/polyroute-wasmtime build   # the addon the wasmtime tests load
pnpm test           # unit, production build, and dev server tests
pnpm smoke          # build the example and check every route over HTTP
pnpm smoke:packed   # the same, installed from a packed tarball outside the workspace
pnpm bench          # measure every route of the example's production build
```

## License

MIT. The WASI interface files in [`packages/polyroute/wit/deps`](packages/polyroute/wit/deps) are Apache-2.0 WITH LLVM-exception.

The example selects the native runtime with `pnpm --filter polyroute-example-polyglot build --mode wasmtime`. After building the addon, run `pnpm smoke --runtime wasmtime` and `pnpm smoke:packed --runtime wasmtime` to check every route, including relay, with the workspace and packed packages.
