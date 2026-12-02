import { availableParallelism } from "node:os";
import { Worker, parentPort } from "node:worker_threads";
import { PolyrouteError, type PolyrouteErrorCode } from "../errors.js";
import {
  createWasiHttpHandler,
  type FetchHandler,
  type WasiHttpHandlerOptions,
  type WasiHttpRoute,
} from "./index.js";

export interface WorkerPoolOptions {
  /** The route's source path, used in error messages. */
  route: string;
  /** The module each worker thread runs, built by polyroute to call {@link serveRouteWorker}. */
  worker: string | URL;
  /**
   * How many worker threads serve the route. Defaults to one less than
   * `os.availableParallelism()`, and at least 1.
   */
  threads?: number;
}

export interface WorkerPoolRoute extends WasiHttpRoute {
  /**
   * Stops the route's worker threads. Requests they were serving fail, and
   * later requests throw.
   */
  readonly close: () => Promise<void>;
}

type HeaderList = [string, string][];

type WorkerMessage =
  | { id: number; kind: "prepare" }
  | {
      id: number;
      kind: "fetch";
      method: string;
      url: string;
      headers: HeaderList;
      body: ArrayBuffer | null;
    };

interface SerializedError {
  name: string;
  message: string;
  code?: string;
}

type WorkerReply =
  | { id: number; ok: true; response?: SerializedResponse }
  | { id: number; ok: false; error: SerializedError };

interface SerializedResponse {
  status: number;
  headers: HeaderList;
  body: ArrayBuffer | null;
}

// Each `set-cookie` field stays separate, as iterating `Headers` keeps them.
function headerList(headers: Headers): HeaderList {
  const list: HeaderList = [];
  headers.forEach((value, name) => list.push([name, value]));
  return list;
}

interface Pending {
  resolve: (reply: WorkerReply) => void;
  reject: (error: Error) => void;
}

interface Thread {
  worker: Worker;
  pending: Map<number, Pending>;
  failed: boolean;
}

export function defaultWorkerThreads(): number {
  return Math.max(1, availableParallelism() - 1);
}

/**
 * Serves a route from worker threads, so its WebAssembly runs off the
 * server's main thread. Each thread holds its own instances of the route,
 * created the way {@link createWasiHttpHandler} creates them in-process.
 * Threads start on first use, or all at once on `prepare()`.
 */
export function createWorkerPool(options: WorkerPoolOptions): WorkerPoolRoute {
  const { route } = options;
  const threads = options.threads ?? defaultWorkerThreads();
  if (!Number.isInteger(threads) || threads < 1) {
    throw new PolyrouteError(
      "INVALID_OPTIONS",
      `\`experimental.workers.threads\` must be a positive integer, but it's ${String(threads)}.`,
    );
  }
  const pool: Thread[] = [];
  let nextId = 0;
  let closed = false;

  const fail = (thread: Thread, error: Error): void => {
    if (thread.failed) return;
    thread.failed = true;
    const index = pool.indexOf(thread);
    if (index !== -1) pool.splice(index, 1);
    for (const pending of thread.pending.values()) pending.reject(error);
    thread.pending.clear();
  };

  const start = (): Thread => {
    const worker = new Worker(options.worker);
    const thread: Thread = { worker, pending: new Map(), failed: false };
    // An idle thread doesn't keep the process alive; a busy one does.
    worker.unref();
    worker.on("message", (reply: WorkerReply) => {
      const pending = thread.pending.get(reply.id);
      if (pending === undefined) return;
      thread.pending.delete(reply.id);
      if (thread.pending.size === 0) worker.unref();
      pending.resolve(reply);
    });
    worker.on("error", (error) => {
      fail(
        thread,
        new PolyrouteError(
          "ROUTE_WORKER_FAILED",
          `Route \`${route}\`'s worker thread failed: ${error.message}`,
          { cause: error },
        ),
      );
    });
    worker.on("exit", (code) => {
      fail(
        thread,
        new PolyrouteError(
          "ROUTE_WORKER_FAILED",
          closed
            ? `Route \`${route}\` was closed while it served this request.`
            : `Route \`${route}\`'s worker thread exited with code ${code} while it served this request.`,
        ),
      );
    });
    pool.push(thread);
    return thread;
  };

  const send = (thread: Thread, message: WorkerMessage, transfer: ArrayBuffer[] = []) =>
    new Promise<WorkerReply>((resolve, reject) => {
      if (thread.pending.size === 0) thread.worker.ref();
      thread.pending.set(message.id, { resolve, reject });
      thread.worker.postMessage(message, transfer);
    });

  // The least busy thread, or a new one while the pool has room and every
  // thread is busy.
  const pick = (): Thread => {
    let best: Thread | undefined;
    for (const thread of pool) {
      if (best === undefined || thread.pending.size < best.pending.size) best = thread;
    }
    if (best === undefined || (best.pending.size > 0 && pool.length < threads)) return start();
    return best;
  };

  const assertOpen = (): void => {
    if (closed) {
      throw new PolyrouteError("ROUTE_WORKER_FAILED", `Route \`${route}\` was closed.`);
    }
  };

  const prepare = async (): Promise<void> => {
    assertOpen();
    while (pool.length < threads) start();
    const replies = await Promise.all(
      pool.map((thread) => send(thread, { id: nextId++, kind: "prepare" })),
    );
    for (const reply of replies) if (!reply.ok) throw deserializeError(reply.error);
  };

  const fetch: FetchHandler = async (request) => {
    assertOpen();
    let body: ArrayBuffer | null = null;
    if (request.body !== null) {
      body = await request.arrayBuffer();
      // The pool can close while the request body is being read.
      assertOpen();
    }
    const reply = await send(
      pick(),
      {
        id: nextId++,
        kind: "fetch",
        method: request.method,
        url: request.url,
        headers: headerList(request.headers),
        body,
      },
      body === null ? [] : [body],
    );
    if (!reply.ok) throw deserializeError(reply.error);
    if (reply.response === undefined) {
      throw new PolyrouteError(
        "ROUTE_WORKER_FAILED",
        `Route \`${route}\`'s worker thread answered without a response.`,
      );
    }
    const { status, headers, body: responseBody } = reply.response;
    return new Response(responseBody, { status, headers });
  };

  const close = async (): Promise<void> => {
    closed = true;
    await Promise.all(pool.map((thread) => thread.worker.terminate()));
  };

  return { route, fetch, prepare, close };
}

/**
 * Serves a route's requests from inside a worker thread. Polyroute's build
 * calls it from the module {@link createWorkerPool} starts.
 */
export function serveRouteWorker(options: WasiHttpHandlerOptions): void {
  const port = parentPort;
  if (port === null) {
    throw new PolyrouteError(
      "INVALID_OPTIONS",
      `Route \`${options.route}\`'s worker module must run in a worker thread.`,
    );
  }
  const handler = createWasiHttpHandler(options);
  port.on("message", async (message: WorkerMessage) => {
    try {
      if (message.kind === "prepare") {
        await handler.prepare();
        port.postMessage({ id: message.id, ok: true } satisfies WorkerReply);
        return;
      }
      const response = await handler.fetch(
        new Request(message.url, {
          method: message.method,
          headers: message.headers,
          body: message.body,
        }),
      );
      const body = response.body === null ? null : await response.arrayBuffer();
      const reply: WorkerReply = {
        id: message.id,
        ok: true,
        response: { status: response.status, headers: headerList(response.headers), body },
      };
      port.postMessage(reply, body === null ? [] : [body]);
    } catch (error) {
      port.postMessage({
        id: message.id,
        ok: false,
        error: serializeError(error),
      } satisfies WorkerReply);
    }
  });
}

function serializeError(error: unknown): SerializedError {
  if (error instanceof PolyrouteError) {
    return { name: error.name, message: error.message, code: error.code };
  }
  if (error instanceof Error) return { name: error.name, message: error.message };
  return { name: "Error", message: String(error) };
}

function deserializeError(error: SerializedError): Error {
  if (error.code !== undefined) {
    return new PolyrouteError(error.code as PolyrouteErrorCode, error.message);
  }
  const result = new Error(error.message);
  result.name = error.name;
  return result;
}
