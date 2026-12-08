import { PolyrouteError } from "../errors.js";
import {
  IncomingRequest,
  ResponseOutparam,
  createImports,
  createLineSink,
  latin1Decode,
  readOutgoingResponse,
  sentByteLength,
  type ErrorCode,
  type HostImports,
  type LineSink,
  type OutboundContext,
  type OutgoingResponse,
  type ResponseResult,
  type StreamSink,
} from "./host.js";
import { createOutboundPolicy, type OutboundOptions, type OutboundPolicy } from "./outbound.js";
import {
  StderrTail,
  assertFinalStatus,
  assertInstanceLimit,
  createResponse,
  errorCodeError,
  noResponseError,
  trappedError,
  trailersError,
  unfinishedBodyError,
} from "./response.js";

export { PolyrouteError, type PolyrouteErrorCode } from "../errors.js";
export type { OutboundOptions } from "./outbound.js";

export type FetchHandler = (request: Request) => Promise<Response>;

export interface RouteInstance {
  incomingHandler: {
    /** Returns a promise in a route transpiled with JSPI. */
    handle(request: IncomingRequest, responseOut: ResponseOutparam): Promise<void> | undefined;
  };
  _util?: { stop(): void };
}

/** The `instantiate` export of a component transpiled by jco with `instantiation: "async"`. */
export type InstantiateRoute = (
  getCoreModule: (path: string) => Promise<WebAssembly.Module>,
  imports: HostImports,
) => RouteInstance | Promise<RouteInstance>;

/**
 * How a route's requests map to instances of its component.
 *
 * - `"reuse"`: one instance serves every request, one request at a time, like a
 *   long-running server process. Global state persists between requests. An
 *   instance that traps is thrown away, and the next request gets a new one.
 * - `"per-request"`: every request gets a fresh instance, so nothing survives
 *   a request. Instantiating costs far more than most handlers do.
 */
export type InstanceMode = "reuse" | "per-request";

export const INSTANCE_MODES: readonly InstanceMode[] = ["reuse", "per-request"];

export interface WasiHttpHandlerOptions {
  /** The route's source path, used in error messages. */
  route: string;
  instantiate: InstantiateRoute;
  /**
   * Core Wasm modules of the transpiled component, keyed by file name. Each is
   * the module's bytes, base64-encoded; the `file:` URL of a file the build
   * wrote next to the bundle; or a `WebAssembly.Module` the bundle imported,
   * for runtimes that refuse to compile WebAssembly from bytes.
   */
  coreModules: Readonly<Record<string, string | URL | WebAssembly.Module>>;
  /** Defaults to `"reuse"`. */
  instances?: InstanceMode;
  /**
   * Replaces a reused instance after it has served this many requests, for
   * guests whose memory grows with every request. Defaults to no limit.
   */
  requestsPerInstance?: number;
  /**
   * Replaces a reused instance once it has sent this many bytes, counting the
   * header values and bodies of its responses and of the requests it sends, for
   * guests whose bindings leak what they send. Defaults to no limit.
   */
  sentBytesPerInstance?: number;
  /**
   * Hosts the route may send HTTP requests to. Set only for a route that
   * imports `wasi:http/outgoing-handler` and was transpiled with JSPI, whose
   * `handle` can wait for a response without blocking the event loop.
   */
  outbound?: OutboundOptions;
}

export interface WasiHttpRoute {
  readonly route: string;
  readonly fetch: FetchHandler;
  /**
   * Does the work the route's next request would otherwise start with:
   * compiling its WebAssembly and, for a reused instance, starting that
   * instance. Resolves at once when an instance is already running or starting.
   * Rejects with the error that request would get, and a failed attempt isn't
   * kept, so the request tries again.
   */
  readonly prepare: () => Promise<void>;
}

// Built once: `abort()` without a reason builds a DOMException on every
// request, which costs several times more than the rest of the abort.
const ROUTE_ANSWERED = new DOMException("The route answered its request.", "AbortError");

/**
 * A route that waits for outbound responses serves concurrent requests with
 * one reused instance each, up to this many. Further requests wait for one.
 * A route that never waits only ever needs one.
 */
export const MAX_INSTANCES_PER_ROUTE = 32;

function decodeBase64(encoded: string): Uint8Array<ArrayBuffer> {
  const native = (
    Uint8Array as unknown as { fromBase64?: (value: string) => Uint8Array<ArrayBuffer> }
  ).fromBase64;
  if (typeof native === "function") return native(encoded);
  const binary = atob(encoded);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index++) bytes[index] = binary.charCodeAt(index);
  return bytes;
}

// The import is dynamic so the runtime still loads where there is no
// `node:fs`, as long as every core module is inline.
async function readCoreModuleFile(
  route: string,
  name: string,
  url: URL,
): Promise<Uint8Array<ArrayBuffer>> {
  if (url.protocol !== "file:") {
    throw new PolyrouteError(
      "ROUTE_INSTANTIATION_FAILED",
      `Route \`${route}\` can only read its core module \`${name}\` from a \`file:\` URL, but it got \`${url.href}\`.`,
    );
  }
  const { readFile } = await import("node:fs/promises");
  try {
    return await readFile(url);
  } catch (error) {
    throw new PolyrouteError(
      "ROUTE_INSTANTIATION_FAILED",
      `Route \`${route}\` couldn't read its core module \`${name}\` (${error instanceof Error ? error.message : String(error)}). Deploy the \`polyroute\` directory that \`vite build\` writes next to the server bundle.`,
      { cause: error },
    );
  }
}

function describeErrorCode(code: ErrorCode): string {
  return typeof code.val === "string" ? `${code.tag}: ${code.val}` : code.tag;
}

/**
 * The guest keeps the stdout and stderr streams it got at startup, so a reused
 * instance writes through a relay that points at the current request's output.
 */
interface Relay extends StreamSink {
  target: LineSink;
}

function createRelay(target: LineSink): Relay {
  return {
    target,
    write(bytes) {
      this.target.write(bytes);
    },
    flush() {
      this.target.flush();
    },
    isClosed: () => false,
  };
}

interface Slot {
  instance: RouteInstance;
  stdout: Relay;
  stderr: Relay;
  outbound: OutboundContext | undefined;
  served: number;
  /** Bytes of responses the instance has sent. Its outbound requests count on `outbound`. */
  sent: number;
  retired: boolean;
}

function hasJspi(): boolean {
  return typeof (WebAssembly as { Suspending?: unknown }).Suspending === "function";
}

// Node doesn't count V8 compiling a module on its own threads as pending work. When V8
// compiles every function up front (`--no-wasm-lazy-compilation`), a server that awaits
// `prepare()` before it listens has nothing else keeping it alive, and Node exits with
// code 13 before the module compiles. A timer holds the process open until it does.
function compile(bytes: BufferSource): Promise<WebAssembly.Module> {
  const keepAlive = setInterval(() => {}, 2 ** 31 - 1);
  return WebAssembly.compile(bytes).finally(() => clearInterval(keepAlive));
}

/**
 * Wraps a transpiled `wasi:http` component as a web-standard fetch handler.
 * See {@link InstanceMode} for how requests share instances.
 */
export function createWasiHttpHandler(options: WasiHttpHandlerOptions): WasiHttpRoute {
  const { route, requestsPerInstance = Infinity, sentBytesPerInstance = Infinity } = options;
  assertInstanceLimit("requestsPerInstance", requestsPerInstance);
  assertInstanceLimit("sentBytesPerInstance", sentBytesPerInstance);
  const reuse = (options.instances ?? "reuse") === "reuse";
  const policy: OutboundPolicy | undefined =
    options.outbound === undefined ? undefined : createOutboundPolicy(options.outbound);
  const maxInstances = policy === undefined ? 1 : MAX_INSTANCES_PER_ROUTE;
  const compiled = new Map<string, Promise<WebAssembly.Module>>();
  // Output written outside a request, such as while a reused instance starts.
  const idle = {
    stdout: createLineSink((line) => console.log(line)),
    stderr: createLineSink((line) => console.error(line)),
  };

  const getCoreModule = (path: string): Promise<WebAssembly.Module> => {
    let module = compiled.get(path);
    if (module === undefined) {
      const source = options.coreModules[path];
      if (source === undefined) {
        return Promise.reject(
          new PolyrouteError(
            "ROUTE_INSTANTIATION_FAILED",
            `Route \`${route}\` asked for the core module \`${path}\`, which wasn't bundled. Rebuild the app so the route is transpiled again.`,
          ),
        );
      }
      const pending =
        source instanceof WebAssembly.Module
          ? Promise.resolve(source)
          : typeof source === "string"
            ? compile(decodeBase64(source))
            : readCoreModuleFile(route, path, source).then(compile);
      compiled.set(path, pending);
      // A failed read or compile isn't kept, so the next request tries again.
      pending.catch(() => {
        if (compiled.get(path) === pending) compiled.delete(path);
      });
      module = pending;
    }
    return module;
  };

  const instantiateSlot = async (stdout: LineSink, stderr: LineSink): Promise<Slot> => {
    if (policy !== undefined && !hasJspi()) {
      throw new PolyrouteError(
        "UNSUPPORTED_RUNTIME",
        `Route \`${route}\` sends HTTP requests, which needs WebAssembly JavaScript Promise Integration (\`WebAssembly.Suspending\`). This JavaScript runtime doesn't have it. Run the server on Node 24, Bun 1.3.10, Deno 2.3.2, or later.`,
      );
    }
    const relays = { stdout: createRelay(stdout), stderr: createRelay(stderr) };
    const outbound = policy === undefined ? undefined : { policy, signal: undefined, sentBytes: 0 };
    try {
      const instance = await options.instantiate(
        getCoreModule,
        createImports({ ...relays, outbound }),
      );
      return { instance, ...relays, outbound, served: 0, sent: 0, retired: false };
    } catch (error) {
      if (error instanceof PolyrouteError) throw error;
      throw new PolyrouteError(
        "ROUTE_INSTANTIATION_FAILED",
        `Route \`${route}\` couldn't be instantiated: ${error instanceof Error ? error.message : String(error)}`,
        { cause: error },
      );
    }
  };

  // Reused instances that aren't serving a request, most recently used last.
  const idleSlots: Slot[] = [];
  // Reused instances that are starting, idle, or serving a request.
  let liveSlots = 0;
  const waiting: Array<() => void> = [];

  const acquire = async (): Promise<Slot> => {
    for (;;) {
      const slot = idleSlots.pop();
      if (slot !== undefined) return slot;
      if (liveSlots < maxInstances) {
        liveSlots++;
        try {
          const started = await instantiateSlot(idle.stdout, idle.stderr);
          idle.stdout.end();
          idle.stderr.end();
          return started;
        } catch (error) {
          // A failed start isn't kept, so the next request tries again.
          liveSlots--;
          waiting.shift()?.();
          throw error;
        }
      }
      await new Promise<void>((resolve) => waiting.push(resolve));
    }
  };

  const retire = (slot: Slot): void => {
    slot.retired = true;
    slot.instance._util?.stop();
  };

  const release = (slot: Slot): void => {
    if (slot.retired) liveSlots--;
    else idleSlots.push(slot);
    waiting.shift()?.();
  };

  const prepare = async (): Promise<void> => {
    if (!reuse) {
      await Promise.all(Object.keys(options.coreModules).map(getCoreModule));
      return;
    }
    if (liveSlots > 0) return;
    release(await acquire());
  };

  const fetch: FetchHandler = async (request) => {
    const url = new URL(request.url);
    const body =
      request.body === null ? new Uint8Array(0) : new Uint8Array(await request.arrayBuffer());

    const stderrTail = new StderrTail();
    const stdout = createLineSink((line) => console.log(line));
    const stderr = createLineSink((line) => {
      console.error(line);
      stderrTail.push(line);
    });

    // An acquired instance serves only this request until it's released.
    const slot = reuse ? await acquire() : await instantiateSlot(stdout, stderr);
    const { instance } = slot;
    slot.stdout.target = stdout;
    slot.stderr.target = stderr;
    // Requests the route sends are cancelled once it has answered this one.
    const controller = slot.outbound === undefined ? undefined : new AbortController();
    if (slot.outbound !== undefined) slot.outbound.signal = controller!.signal;

    let result: ResponseResult | undefined;
    const incoming = new IncomingRequest({
      method: request.method,
      url,
      headers: request.headers,
      body,
    });
    const outparam = new ResponseOutparam((value) => {
      result = value;
    });

    try {
      const pending = instance.incomingHandler.handle(incoming, outparam);
      if (pending !== undefined) await pending;
    } catch (error) {
      // A trapped instance can't be trusted or even called again.
      retire(slot);
      stderr.end();
      throw trappedError(route, request.method, url.pathname, stderrTail.lines(), error);
    } finally {
      controller?.abort(ROUTE_ANSWERED);
      if (slot.outbound !== undefined) slot.outbound.signal = undefined;
      stdout.end();
      stderr.end();
      slot.stdout.target = idle.stdout;
      slot.stderr.target = idle.stderr;
      slot.served++;
      if (sentBytesPerInstance !== Infinity && result?.tag === "ok") {
        slot.sent += sentByteLength(result.val);
      }
      const sent = slot.sent + (slot.outbound?.sentBytes ?? 0);
      if (
        !slot.retired &&
        (!reuse || slot.served >= requestsPerInstance || sent >= sentBytesPerInstance)
      ) {
        retire(slot);
      }
      if (reuse) release(slot);
    }

    if (result === undefined) throw noResponseError(route);
    if (result.tag === "err") throw errorCodeError(route, describeErrorCode(result.val));
    return toWebResponse(route, request.method, result.val);
  };

  return { route, fetch, prepare };
}

function toWebResponse(route: string, method: string, response: OutgoingResponse): Response {
  const { status, headers, body } = readOutgoingResponse(response);
  assertFinalStatus(route, status);
  if (body?.trailers !== undefined) throw trailersError(route, body.trailers);
  if (body !== undefined && !body.finished) throw unfinishedBodyError(route);

  const bytes = body?.bytes ?? new Uint8Array(0);
  const webHeaders = new Headers();
  for (const [name, value] of headers) webHeaders.append(name, latin1Decode(value));
  return createResponse(route, method, status, webHeaders, bytes);
}
