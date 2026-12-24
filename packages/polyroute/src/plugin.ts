import { createHash } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { Plugin, ResolvedConfig } from "vite";
import { PolyrouteError } from "./errors.js";
import { LANGUAGES, findLanguage } from "./languages/index.js";
import type { TinyGoBuild } from "./languages/types.js";
import { minifyBindings } from "./minify.js";
import { shareDeclarations } from "./shared-declarations.js";
import { INSTANCE_MODES, type InstanceMode } from "./runtime/index.js";
import { createOutboundPolicy, type OutboundOptions } from "./runtime/outbound.js";
import { transpileRoute, type TranspiledRoute } from "./transpile.js";
import { precompileRoute, type PrecompiledRoute } from "./wasmtime.js";

export interface PolyrouteOptions {
  /**
   * How a route's requests map to instances of its component.
   *
   * - `"reuse"` (default): one instance per route serves every request, one
   *   at a time, the way a long-running server process does. Global state
   *   persists between requests. An instance that traps is thrown away.
   * - `"per-request"`: every request gets a fresh instance. Nothing survives a
   *   request, at a large cost per request.
   */
  instances?: InstanceMode;
  /**
   * Lets routes send HTTP requests with their language's own client, such as
   * wstd's `Client` in Rust or `net/http` with `wasihttp` in Go, to the hosts
   * in `allow`. Without it, a route that sends requests fails to build.
   *
   * @example
   * polyroute({ outbound: { allow: ["api.github.com", "*.example.com"] } })
   */
  outbound?: OutboundOptions;
  /** Opt-in features that may change or go away in any release. */
  experimental?: ExperimentalOptions;
}

/**
 * What runs a route's WebAssembly.
 *
 * - `"jco"` (default): jco transpiles each route to JavaScript that runs its
 *   core modules in the JavaScript engine's WebAssembly.
 * - `"wasmtime"`: `vite build` compiles each route to machine code for the
 *   build OS and architecture's baseline CPU, and the server runs it through a Node-API
 *   addon. Needs the `@farming-labs/polyroute-wasmtime` package, and the server
 *   must run on the same OS and architecture as the build. Dev still uses jco.
 *   Outbound requests follow the configured allowlist and are denied by default.
 */
export type Runtime = "jco" | "wasmtime";

export const RUNTIMES: readonly Runtime[] = ["jco", "wasmtime"];

export interface ExperimentalOptions {
  /** Defaults to `"jco"`. See {@link Runtime}. */
  runtime?: Runtime;
  /**
   * Runs routes on worker threads, so their WebAssembly doesn't block the
   * server's main thread, and a route can serve requests on several CPU cores
   * at once. Each worker route gets its own pool of threads, and each thread
   * its own instances of the route, so a route's instance limit, such as an
   * outbound route's 32 concurrent requests, applies per thread.
   *
   * Worth it for a route that computes for milliseconds. A route that does
   * little work gets slower: each request costs a message to a thread and
   * back. Applies to `vite build`; dev serves routes on the main thread.
   *
   * - `true`: every route runs on worker threads.
   * - `{ routes, threads }`: see {@link WorkerOptions}.
   *
   * @example
   * polyroute({ experimental: { workers: { routes: ["app/api/primes/route.rs"] } } })
   */
  workers?: boolean | WorkerOptions;
  /**
   * Builds Go routes with TinyGo instead of Go. For the polyglot example's Go
   * route, measured in process on one machine, the core modules were about a
   * quarter the size and the first request about twice as fast.
   * Needs TinyGo 0.45 or later on PATH. TinyGo's standard library and
   * reflection support are narrower than Go's, so some packages don't build.
   * Applies to `vite build`; dev builds with Go.
   *
   * - `true`: TinyGo's default scheduler, which runs goroutines.
   * - `{ scheduler: "none" }`: see {@link TinyGoOptions}.
   *
   * @example
   * polyroute({ experimental: { tinygo: { scheduler: "none" } } })
   */
  tinygo?: boolean | TinyGoOptions;
  /**
   * How a built route loads its core modules. Defaults to `"file"`. See
   * {@link CoreModuleLoading}.
   *
   * @example
   * polyroute({ experimental: { coreModules: "import" } })
   */
  coreModules?: CoreModuleLoading;
}

/**
 * How a route built by `vite build` loads its core modules. Dev always carries
 * them inline.
 *
 * - `"file"` (default): the route reads each one from a file next to its chunk
 *   and compiles it. Needs `node:fs` and a server that deploys those files.
 * - `"import"`: the route imports each one with a `.wasm?module` import, which
 *   the bundler that packages the server for its runtime turns into a
 *   precompiled `WebAssembly.Module`. For Cloudflare Workers, which can't read
 *   files and refuses to compile WebAssembly from bytes. Nitro's Cloudflare
 *   presets and Wrangler load such imports; Node can't.
 */
export type CoreModuleLoading = "file" | "import";

export const CORE_MODULE_LOADINGS: readonly CoreModuleLoading[] = ["file", "import"];

/**
 * The plugin's `api`, for frameworks that pick the deployment target. Vite
 * shares it between plugins as `plugin.api`.
 */
export interface PolyrouteApi {
  /**
   * Sets {@link ExperimentalOptions.coreModules} for the builds that follow, as
   * a framework does when it builds for Cloudflare Workers. Call it before the
   * build loads a route. Throws `INVALID_OPTIONS` for a combination the
   * options would reject.
   */
  setCoreModules(loading: CoreModuleLoading): void;
}

export interface TinyGoOptions {
  /**
   * TinyGo's `-scheduler`. Defaults to `"asyncify"`, which runs goroutines.
   * `"none"` makes each request cheaper, but a route that starts a goroutine,
   * or uses a package that does, fails to build.
   */
  scheduler?: "asyncify" | "none";
}

export interface WorkerOptions {
  /**
   * Route files that run on worker threads, relative to Vite's `root`, such as
   * `"app/api/primes/route.rs"`. Defaults to every route. A build fails when a
   * listed file doesn't exist.
   */
  routes?: string[];
  /**
   * Worker threads per route. Defaults to one less than the server's
   * `os.availableParallelism()`, and at least 1.
   */
  threads?: number;
}

interface ResolvedWorkerOptions {
  /** `undefined` means every route. */
  routes: ReadonlySet<string> | undefined;
  threads: number | undefined;
}

interface ResolvedPolyrouteOptions {
  instances: InstanceMode;
  outbound: OutboundOptions | undefined;
  runtime: Runtime;
  workers: ResolvedWorkerOptions | undefined;
  tinygo: TinyGoBuild | undefined;
  coreModules: CoreModuleLoading;
}

function resolveCoreModuleLoading(
  coreModules: unknown,
  runtime: Runtime,
  workers: ResolvedWorkerOptions | undefined,
): CoreModuleLoading {
  const loading = coreModules ?? "file";
  if (!CORE_MODULE_LOADINGS.includes(loading as CoreModuleLoading)) {
    throw new PolyrouteError(
      "INVALID_OPTIONS",
      `\`experimental.coreModules\` must be ${CORE_MODULE_LOADINGS.map((name) => `"${name}"`).join(" or ")}, but it's ${JSON.stringify(coreModules)}.`,
    );
  }
  if (loading === "import" && runtime === "wasmtime") {
    throw new PolyrouteError(
      "INVALID_OPTIONS",
      '`experimental.coreModules: "import"` loads routes for jco, so it can\'t be combined with `experimental.runtime: "wasmtime"`. Remove one of them.',
    );
  }
  if (loading === "import" && workers !== undefined) {
    throw new PolyrouteError(
      "INVALID_OPTIONS",
      '`experimental.coreModules: "import"` is for runtimes without files, and `experimental.workers` starts worker threads from files, so they can\'t be combined. Remove one of them.',
    );
  }
  return loading as CoreModuleLoading;
}

function resolveWorkerOptions(
  workers: ExperimentalOptions["workers"],
  runtime: Runtime,
): ResolvedWorkerOptions | undefined {
  if (workers === undefined || workers === false) return undefined;
  if (
    workers !== true &&
    (typeof workers !== "object" || workers === null || Array.isArray(workers))
  ) {
    throw new PolyrouteError(
      "INVALID_OPTIONS",
      `\`experimental.workers\` must be \`true\` or an object, but it's ${JSON.stringify(workers)}.`,
    );
  }
  if (runtime === "wasmtime") {
    throw new PolyrouteError(
      "INVALID_OPTIONS",
      '`experimental.workers` runs routes with jco, so it can\'t be combined with `experimental.runtime: "wasmtime"` yet. Remove one of them.',
    );
  }
  const { routes, threads } = workers === true ? {} : workers;
  if (threads !== undefined && (!Number.isInteger(threads) || threads < 1)) {
    throw new PolyrouteError(
      "INVALID_OPTIONS",
      `\`experimental.workers.threads\` must be a positive integer, but it's ${JSON.stringify(threads)}.`,
    );
  }
  if (routes !== undefined) {
    const invalid = Array.isArray(routes)
      ? routes.filter(
          (route) =>
            typeof route !== "string" ||
            // A route's label is relative to `root`, so a path with a root never
            // matches one: POSIX or Windows absolute, drive-relative (`C:app`), or UNC.
            path.win32.parse(route).root !== "" ||
            findLanguage(route) === undefined,
        )
      : [routes];
    if (invalid.length > 0 || !Array.isArray(routes) || routes.length === 0) {
      throw new PolyrouteError(
        "INVALID_OPTIONS",
        `\`experimental.workers.routes\` must list route files relative to Vite's \`root\`, such as \`"app/api/primes/route.rs"\`, but it's ${JSON.stringify(routes)}.`,
      );
    }
  }
  return {
    routes: routes === undefined ? undefined : new Set(routes.map(normalizeRoutePath)),
    threads,
  };
}

function normalizeRoutePath(route: string): string {
  return path.posix.normalize(route.split("\\").join("/")).replace(/^\.\//, "");
}

function resolveOptions(options: PolyrouteOptions): ResolvedPolyrouteOptions {
  const instances = options.instances ?? "reuse";
  if (!INSTANCE_MODES.includes(instances)) {
    throw new PolyrouteError(
      "INVALID_OPTIONS",
      `\`instances\` must be ${INSTANCE_MODES.map((mode) => `"${mode}"`).join(" or ")}, but it's ${JSON.stringify(instances)}.`,
    );
  }
  const outbound =
    options.outbound === undefined
      ? undefined
      : { allow: createOutboundPolicy(options.outbound).allow };
  const experimental = options.experimental ?? {};
  if (typeof experimental !== "object" || experimental === null) {
    throw new PolyrouteError(
      "INVALID_OPTIONS",
      `\`experimental\` must be an object, but it's ${JSON.stringify(experimental)}.`,
    );
  }
  const runtime = experimental.runtime ?? "jco";
  if (!RUNTIMES.includes(runtime)) {
    throw new PolyrouteError(
      "INVALID_OPTIONS",
      `\`experimental.runtime\` must be ${RUNTIMES.map((name) => `"${name}"`).join(" or ")}, but it's ${JSON.stringify(runtime)}.`,
    );
  }
  const workers = resolveWorkerOptions(experimental.workers, runtime);
  const tinygo = resolveTinyGoOptions(experimental.tinygo, runtime);
  const coreModules = resolveCoreModuleLoading(experimental.coreModules, runtime, workers);
  return { instances, outbound, runtime, workers, tinygo, coreModules };
}

const TINYGO_SCHEDULERS = ["asyncify", "none"] as const;

function resolveTinyGoOptions(
  tinygo: ExperimentalOptions["tinygo"],
  runtime: Runtime,
): TinyGoBuild | undefined {
  if (tinygo === undefined || tinygo === false) return undefined;
  if (tinygo !== true && (typeof tinygo !== "object" || tinygo === null || Array.isArray(tinygo))) {
    throw new PolyrouteError(
      "INVALID_OPTIONS",
      `\`experimental.tinygo\` must be \`true\` or an object, but it's ${JSON.stringify(tinygo)}.`,
    );
  }
  if (runtime === "wasmtime") {
    throw new PolyrouteError(
      "INVALID_OPTIONS",
      '`experimental.tinygo` hasn\'t been checked with `experimental.runtime: "wasmtime"` yet. Remove one of them.',
    );
  }
  const { scheduler = "asyncify" } = tinygo === true ? {} : tinygo;
  if (!TINYGO_SCHEDULERS.includes(scheduler)) {
    throw new PolyrouteError(
      "INVALID_OPTIONS",
      `\`experimental.tinygo.scheduler\` must be ${TINYGO_SCHEDULERS.map((name) => `"${name}"`).join(" or ")}, but it's ${JSON.stringify(scheduler)}.`,
    );
  }
  return { scheduler };
}

const RUNTIME_ID = "@farming-labs/polyroute/runtime";
const WASMTIME_RUNTIME_ID = "@farming-labs/polyroute/runtime/wasmtime";
const WORKERS_RUNTIME_ID = "@farming-labs/polyroute/runtime/workers";
const BINDINGS_ID = "virtual:polyroute/bindings/";
const RESOLVED_BINDINGS_ID = `\0${BINDINGS_ID}`;
const SHARED_ID = "virtual:polyroute/shared/";
const RESOLVED_SHARED_ID = `\0${SHARED_ID}`;
const WORKER_ID = "virtual:polyroute/worker/";
const RESOLVED_WORKER_ID = `\0${WORKER_ID}`;
// Stands in for a worker chunk's path until the chunk that starts it renders.
// Vite renders `import.meta.ROLLUP_FILE_URL_*` as a public URL, not a file.
const WORKER_FILE_PLACEHOLDER = /(["'`])polyroute-worker-file:([^"'`]+)\1/g;
// Stands in for a core module's `.wasm?module` import until the chunk that
// imports it renders, since the build writes the file next to that chunk.
const CORE_MODULE_ID = "polyroute-core-module:";
const CORE_MODULE_PLACEHOLDER = /(["'`])polyroute-core-module:([^"'`]+)\1/g;
const ROUTE_FILE = new RegExp(
  `\\.(?:${LANGUAGES.flatMap((language) => language.extensions.map((extension) => extension.slice(1))).join("|")})(?:\\?.*)?$`,
);
// Vite's own asset queries, such as `route.rs?raw` or `module.wasm?init`.
const VITE_QUERY = /[?&](?:raw|url|init|inline|no-inline|worker|sharedworker)(?:[&=]|$)/;
// The methods frameworks look up a handler for, Farm's QUERY among them.
const METHODS = ["GET", "HEAD", "QUERY", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"] as const;

function runtimeEntry(name: "index" | "wasmtime" | "workers"): string {
  const built = fileURLToPath(new URL(`./runtime/${name}.js`, import.meta.url));
  return existsSync(built)
    ? built
    : fileURLToPath(new URL(`./runtime/${name}.ts`, import.meta.url));
}

function toPosix(file: string): string {
  return file.split(path.sep).join("/");
}

/** Where a build writes a core module, relative to the chunk that loads it. */
function coreModuleFile(key: string, name: string): string {
  return `polyroute/${key}/${name}`;
}

/** Where a build writes a route's machine code, relative to the chunk that loads it. */
function machineCodeFile(route: PrecompiledRoute): string {
  return `polyroute/${route.key}/${route.target}.cwasm`;
}

/** Where a build writes the wasmtime addon, relative to the chunk that loads it. */
function addonFile(target: string): string {
  return `polyroute/wasmtime/${target}.node`;
}

const ROUTE_EXPORTS = [
  "export default route;",
  "export const fetch = route.fetch;",
  ...METHODS.map((method) => `export const ${method} = route.fetch;`),
  "",
];

/**
 * Where a route's core modules come from: inline (dev), or, in a build, files
 * next to its chunk or `.wasm?module` imports of them. See {@link CoreModuleLoading}.
 */
type CoreModuleSource = "inline" | CoreModuleLoading;

/**
 * The module a route file compiles to. Outside `"inline"`, it loads its core
 * modules from files next to its chunk instead of carrying them inline, so a
 * server bundle doesn't parse every route's WebAssembly when it starts.
 */
export function createRouteModule(
  label: string,
  transpiled: TranspiledRoute,
  instances: InstanceMode,
  limits: InstanceLimits = {},
  coreModules: CoreModuleSource = "inline",
  outbound?: OutboundOptions,
): string {
  return [
    `import { createWasiHttpHandler } from ${JSON.stringify(RUNTIME_ID)};`,
    `import { instantiate } from ${JSON.stringify(`${BINDINGS_ID}${transpiled.key}.js`)};`,
    ...(coreModules === "import"
      ? Object.keys(transpiled.coreModules).map(
          (name, index) =>
            `import core${index} from ${JSON.stringify(`${CORE_MODULE_ID}${transpiled.key}/${name}`)};`,
        )
      : []),
    "",
    "const route = createWasiHttpHandler({",
    ...handlerOptionLines(label, transpiled, instances, limits, coreModules, outbound),
    "});",
    "",
    ...ROUTE_EXPORTS,
  ].join("\n");
}

function handlerOptionLines(
  label: string,
  transpiled: TranspiledRoute,
  instances: InstanceMode,
  limits: InstanceLimits,
  coreModuleSource: CoreModuleSource,
  outbound: OutboundOptions | undefined,
): string[] {
  const coreModules = Object.entries(transpiled.coreModules).map(([name, encoded], index) => {
    const source =
      coreModuleSource === "import"
        ? `core${index}`
        : coreModuleSource === "file"
          ? `new URL(${JSON.stringify(`./${coreModuleFile(transpiled.key, name)}`)}, import.meta.url)`
          : JSON.stringify(encoded);
    return `    ${JSON.stringify(name)}: ${source},`;
  });
  return [
    `  route: ${JSON.stringify(label)},`,
    `  instances: ${JSON.stringify(instances)},`,
    ...limitLines(limits),
    ...(outbound === undefined ? [] : [`  outbound: ${JSON.stringify(outbound)},`]),
    "  instantiate,",
    "  coreModules: {",
    ...coreModules,
    "  },",
  ];
}

/**
 * The module each worker thread of a worker route runs. It reads the route's
 * core modules from files next to its own chunk.
 */
export function createWorkerEntryModule(
  label: string,
  transpiled: TranspiledRoute,
  instances: InstanceMode,
  limits: InstanceLimits = {},
  outbound?: OutboundOptions,
): string {
  return [
    `import { serveRouteWorker } from ${JSON.stringify(WORKERS_RUNTIME_ID)};`,
    `import { instantiate } from ${JSON.stringify(`${BINDINGS_ID}${transpiled.key}.js`)};`,
    "",
    "serveRouteWorker({",
    ...handlerOptionLines(label, transpiled, instances, limits, "file", outbound),
    "});",
    "",
  ].join("\n");
}

/**
 * The module a worker route compiles to: a pool of threads that each run the
 * emitted chunk `workerReference` names.
 */
export function createWorkerPoolModule(
  label: string,
  workerReference: string,
  threads: number | undefined,
): string {
  return [
    `import { createWorkerPool } from ${JSON.stringify(WORKERS_RUNTIME_ID)};`,
    "",
    "const route = createWorkerPool({",
    `  route: ${JSON.stringify(label)},`,
    `  worker: new URL(${JSON.stringify(`polyroute-worker-file:${workerReference}`)}, import.meta.url),`,
    ...(threads === undefined ? [] : [`  threads: ${JSON.stringify(threads)},`]),
    "});",
    "",
    ...ROUTE_EXPORTS,
  ].join("\n");
}

/** How long a reused instance lasts, from the route's language and its build. */
interface InstanceLimits {
  requestsPerInstance?: number;
  sentBytesPerInstance?: number;
}

function limitLines({ requestsPerInstance, sentBytesPerInstance }: InstanceLimits): string[] {
  return [
    ...(requestsPerInstance === undefined
      ? []
      : [`  requestsPerInstance: ${JSON.stringify(requestsPerInstance)},`]),
    ...(sentBytesPerInstance === undefined
      ? []
      : [`  sentBytesPerInstance: ${JSON.stringify(sentBytesPerInstance)},`]),
  ];
}

/** The module a route file compiles to when wasmtime runs it. */
export function createWasmtimeRouteModule(
  label: string,
  precompiled: PrecompiledRoute,
  instances: InstanceMode,
  limits: InstanceLimits = {},
  outbound?: OutboundOptions,
): string {
  const url = (file: string) => `new URL(${JSON.stringify(`./${file}`)}, import.meta.url)`;
  return [
    `import { createWasmtimeHandler } from ${JSON.stringify(WASMTIME_RUNTIME_ID)};`,
    "",
    "const route = createWasmtimeHandler({",
    `  route: ${JSON.stringify(label)},`,
    `  instances: ${JSON.stringify(instances)},`,
    ...limitLines(limits),
    `  target: ${JSON.stringify(precompiled.target)},`,
    `  addon: ${url(addonFile(precompiled.target))},`,
    `  component: ${url(machineCodeFile(precompiled))},`,
    ...(outbound === undefined ? [] : [`  outbound: ${JSON.stringify(outbound)},`]),
    "});",
    "",
    ...ROUTE_EXPORTS,
  ].join("\n");
}

/**
 * Builds route files written in other languages into modules that export a
 * web-standard fetch handler.
 */
export function polyroute(options: PolyrouteOptions = {}): Plugin {
  const { instances, outbound, runtime, workers, tinygo, ...resolved } = resolveOptions(options);
  let { coreModules } = resolved;
  const api: PolyrouteApi = {
    setCoreModules(loading) {
      coreModules = resolveCoreModuleLoading(loading, runtime, workers);
    },
  };
  let config: ResolvedConfig;
  // Each route's bindings by transpile key, with the label of a route that uses them.
  const bindings = new Map<string, { code: string; label: string }>();
  // Declarations a build's routes share, by key, with the label of a route that uses them.
  const sharedModules = new Map<string, { code: string; label: string }>();
  // Worker entry modules by ID.
  const workerEntries = new Map<string, string>();
  // Route modules a build loads, by module ID, so their core modules can be
  // written next to whichever chunk each one ends up in.
  const builtRoutes = new Map<string, TranspiledRoute | PrecompiledRoute>();

  return {
    name: "polyroute",
    enforce: "pre",
    api,

    configResolved(resolved) {
      config = resolved;
      if (runtime === "wasmtime" && config.command === "serve") {
        config.logger.info(
          'polyroute: `experimental.runtime: "wasmtime"` applies to `vite build`. Dev serves routes with jco.',
        );
      }
      if (workers !== undefined && config.command === "serve") {
        config.logger.info(
          "polyroute: `experimental.workers` applies to `vite build`. Dev serves routes on the main thread.",
        );
      }
      // Checked against the files rather than the routes a build loads, since
      // each build environment loads only its own routes.
      if (workers?.routes !== undefined && config.command === "build") {
        const missing = [...workers.routes].filter(
          (route) =>
            statSync(path.resolve(config.root, route), { throwIfNoEntry: false })?.isFile() !==
            true,
        );
        if (missing.length > 0) {
          throw new PolyrouteError(
            "INVALID_OPTIONS",
            `\`experimental.workers.routes\` lists ${missing.map((route) => `\`${route}\``).join(", ")}, but there's no such file under Vite's \`root\`, ${config.root}. List paths relative to it.`,
          );
        }
      }
      if (tinygo !== undefined && config.command === "serve") {
        config.logger.info(
          "polyroute: `experimental.tinygo` applies to `vite build`. Dev builds Go routes with Go.",
        );
      }
    },

    resolveId: {
      filter: {
        id: [
          /^@farming-labs\/polyroute\/runtime(?:\/wasmtime|\/workers)?$/,
          /^virtual:polyroute\//,
          /^polyroute-core-module:/,
        ],
      },
      handler(id) {
        // Left to the bundler that packages the server, once `renderChunk`
        // points it at the file next to the chunk.
        if (id.startsWith(CORE_MODULE_ID)) return { id, external: true };
        if (id === RUNTIME_ID) return runtimeEntry("index");
        if (id === WASMTIME_RUNTIME_ID) return runtimeEntry("wasmtime");
        if (id === WORKERS_RUNTIME_ID) return runtimeEntry("workers");
        return `\0${id}`;
      },
    },

    load: {
      filter: { id: [ROUTE_FILE, /^\0virtual:polyroute\//] },
      async handler(id) {
        if (id.startsWith(RESOLVED_BINDINGS_ID)) {
          const key = id.slice(RESOLVED_BINDINGS_ID.length).replace(/\.js$/, "");
          const entry = bindings.get(key);
          if (entry === undefined) {
            throw new PolyrouteError(
              "BUILD_FAILED",
              `polyroute has no bindings for \`${key}\`. Import the route file itself, not its generated bindings.`,
            );
          }
          // Dev serves the bindings as they are, so they stay readable while
          // debugging. A build moves the runtime code every route embeds into
          // modules the routes share, and minifies the rest, which halves it.
          if (config.command !== "build") return entry.code;
          const { code, modules } = shareDeclarations(
            entry.code,
            entry.label,
            (key) => `${SHARED_ID}${key}.js`,
          );
          for (const [key, shared] of modules) {
            if (sharedModules.has(key)) continue;
            sharedModules.set(key, { code: shared, label: entry.label });
          }
          return minifyBindings(code, entry.label);
        }
        if (id.startsWith(RESOLVED_SHARED_ID)) {
          const key = id.slice(RESOLVED_SHARED_ID.length).replace(/\.js$/, "");
          const entry = sharedModules.get(key);
          if (entry === undefined) {
            throw new PolyrouteError(
              "BUILD_FAILED",
              `polyroute has no shared module \`${key}\`. Import the route file itself, not its generated modules.`,
            );
          }
          return minifyBindings(entry.code, entry.label);
        }
        if (id.startsWith(RESOLVED_WORKER_ID)) {
          const code = workerEntries.get(id);
          if (code === undefined) {
            throw new PolyrouteError(
              "BUILD_FAILED",
              `polyroute has no worker module \`${id.slice(1)}\`. Import the route file itself, not its generated modules.`,
            );
          }
          return code;
        }

        if (VITE_QUERY.test(id)) return null;
        const routeFile = id.replace(/\?.*$/, "");
        const language = findLanguage(routeFile);
        if (language === undefined) return null;
        if (language.accepts !== undefined && !(await language.accepts(routeFile))) return null;

        const label = toPosix(path.relative(config.root, routeFile));
        if (this.environment.config.consumer === "client") {
          throw new PolyrouteError(
            "CLIENT_IMPORT",
            `\`${label}\` is a server route but was imported from browser code. Import it only from server code.`,
          );
        }

        const cacheDir = path.join(config.cacheDir, "polyroute");
        const started = performance.now();
        const buildRuntime = config.command === "build" ? runtime : "jco";
        const { wasm, sources, sentBytesPerInstance } = await language.build({
          root: config.root,
          routeFile,
          label,
          cacheDir,
          runtime: buildRuntime,
          development: config.command === "serve",
          tinygo: config.command === "build" ? tinygo : undefined,
        });
        for (const source of sources) this.addWatchFile(source);
        const transpiled = await transpileRoute(
          wasm,
          label,
          cacheDir,
          language.handlerHint,
          buildRuntime,
        );
        if (transpiled.outbound && outbound === undefined) {
          throw new PolyrouteError(
            "OUTBOUND_NOT_ALLOWED",
            `\`${label}\` sends HTTP requests (it imports \`wasi:http/outgoing-handler\`), and polyroute allows none by default. List the hosts routes may call, for example \`polyroute({ outbound: { allow: ["api.example.com"] } })\`.`,
          );
        }
        bindings.set(transpiled.key, { code: transpiled.bindings, label });
        const limits: InstanceLimits = {
          ...(language.requestsPerInstance === undefined
            ? {}
            : { requestsPerInstance: language.requestsPerInstance }),
          ...(sentBytesPerInstance === undefined ? {} : { sentBytesPerInstance }),
        };
        config.logger.info(
          `polyroute: built ${label} (${(wasm.byteLength / 1024).toFixed(0)} KiB) in ${Math.round(performance.now() - started)} ms`,
          { timestamp: true },
        );
        if (runtime === "wasmtime" && config.command === "build") {
          const precompiled = await precompileRoute(wasm, label, cacheDir);
          builtRoutes.set(id, precompiled);
          return createWasmtimeRouteModule(
            label,
            precompiled,
            instances,
            limits,
            transpiled.outbound ? outbound : undefined,
          );
        }
        const isBuild = config.command === "build";
        if (
          isBuild &&
          workers !== undefined &&
          (workers.routes === undefined || workers.routes.has(label))
        ) {
          const name = createHash("sha256").update(`${label}\0${transpiled.key}`).digest("hex");
          const workerName = `polyroute-worker-${name.slice(0, 16)}`;
          const workerId = `${WORKER_ID}${workerName}.js`;
          const resolvedWorkerId = `\0${workerId}`;
          workerEntries.set(
            resolvedWorkerId,
            createWorkerEntryModule(
              label,
              transpiled,
              instances,
              limits,
              transpiled.outbound ? outbound : undefined,
            ),
          );
          builtRoutes.set(resolvedWorkerId, transpiled);
          // Each worker chunk needs its own name: Rolldown gives emitted
          // chunks that share a name the same reference.
          const reference = this.emitFile({ type: "chunk", id: workerId, name: workerName });
          return createWorkerPoolModule(label, reference, workers.threads);
        }
        if (isBuild) builtRoutes.set(id, transpiled);
        return createRouteModule(
          label,
          transpiled,
          instances,
          limits,
          isBuild ? coreModules : "inline",
          transpiled.outbound ? outbound : undefined,
        );
      },
    },

    renderChunk(code, chunk) {
      if (code.includes(CORE_MODULE_ID)) {
        // `generateBundle` writes the file next to this chunk.
        code = code.replace(
          CORE_MODULE_PLACEHOLDER,
          (_match, quote: string, file: string) =>
            `${quote}./${coreModuleFile(path.posix.dirname(file), path.posix.basename(file))}?module${quote}`,
        );
        if (!code.includes("polyroute-worker-file:")) return code;
      }
      if (!code.includes("polyroute-worker-file:")) return null;
      const dir = path.posix.dirname(chunk.fileName);
      return code.replace(WORKER_FILE_PLACEHOLDER, (_match, quote: string, reference: string) => {
        const relative = path.posix.relative(dir, this.getFileName(reference));
        return `${quote}${relative.startsWith("../") ? relative : `./${relative}`}${quote}`;
      });
    },

    generateBundle: {
      // After Vite's own hook, which drops every emitted asset from a server
      // build unless `build.emitAssets` is set. These files are code the server
      // reads at runtime, so they're emitted once that has run.
      order: "post",
      handler(_, bundle) {
        const emitted = new Set<string>();
        for (const chunk of Object.values(bundle)) {
          if (chunk.type !== "chunk") continue;
          const dir = path.posix.dirname(chunk.fileName);
          const emit = (file: string, source: () => Uint8Array) => {
            const fileName = path.posix.join(dir, file);
            if (emitted.has(fileName)) return;
            emitted.add(fileName);
            this.emitFile({ type: "asset", fileName, source: source() });
          };
          for (const id of chunk.moduleIds) {
            const built = builtRoutes.get(id);
            if (built === undefined) continue;
            if ("file" in built) {
              emit(machineCodeFile(built), () => readFileSync(built.file));
              emit(addonFile(built.target), () => readFileSync(built.addonFile));
              continue;
            }
            for (const [name, encoded] of Object.entries(built.coreModules)) {
              emit(coreModuleFile(built.key, name), () => Buffer.from(encoded, "base64"));
            }
          }
        }
      },
    },
  };
}
