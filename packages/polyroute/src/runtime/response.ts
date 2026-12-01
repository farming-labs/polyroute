import { PolyrouteError } from "../errors.js";

// Response checks and route errors that every runtime reports the same way.

/** How many of a request's last stderr lines a `ROUTE_TRAPPED` error carries. */
export const STDERR_TAIL_LINES = 20;

/** Go starts a panic's report with one of these, before its stack trace. */
const GO_PANIC_START = /^(?:panic|fatal error): /;
const GO_PANIC_START_LINES = 4;

/**
 * The last `STDERR_TAIL_LINES` lines a request wrote to stderr, for a
 * `ROUTE_TRAPPED` error. A Go panic's report says what went wrong first and
 * then prints a stack trace, which can push that first part out of the tail,
 * so it's kept too: up to `GO_PANIC_START_LINES` lines, until a blank one.
 */
export class StderrTail {
  readonly #lines: string[] = [];
  #panic: string[] = [];
  #inPanicStart = false;
  /** Lines written since the panic started, counting its first. */
  #sincePanic = 0;

  push(line: string): void {
    if (GO_PANIC_START.test(line)) {
      this.#panic = [line];
      this.#inPanicStart = true;
      this.#sincePanic = 0;
    } else if (this.#inPanicStart && line !== "" && this.#panic.length < GO_PANIC_START_LINES) {
      this.#panic.push(line);
    } else {
      this.#inPanicStart = false;
    }
    this.#sincePanic++;
    this.#lines.push(line);
    if (this.#lines.length > STDERR_TAIL_LINES) this.#lines.shift();
  }

  /** The tail, after whatever start of a Go panic it no longer holds. */
  lines(): string[] {
    const gone = this.#panic.length === 0 ? 0 : this.#sincePanic - STDERR_TAIL_LINES;
    if (gone <= 0) return [...this.#lines];
    const kept = this.#panic.slice(0, gone);
    return gone > kept.length ? [...kept, "…", ...this.#lines] : [...kept, ...this.#lines];
  }
}

const NULL_BODY_STATUSES = new Set([204, 205, 304]);

export function trappedError(
  route: string,
  method: string,
  pathname: string,
  stderrTail: readonly string[],
  error: unknown,
): PolyrouteError {
  const detail =
    stderrTail.length > 0
      ? stderrTail.join("\n")
      : error instanceof Error
        ? error.message
        : String(error);
  return new PolyrouteError(
    "ROUTE_TRAPPED",
    `Route \`${route}\` trapped while handling ${method} ${pathname}:\n${detail}`,
    { cause: error },
  );
}

export function noResponseError(route: string): PolyrouteError {
  return new PolyrouteError(
    "ROUTE_NO_RESPONSE",
    `Route \`${route}\` returned without sending a response. Respond (for example with \`responder.respond(...)\` in wstd) before the handler returns.`,
  );
}

export function errorCodeError(route: string, code: string): PolyrouteError {
  return new PolyrouteError(
    "ROUTE_ERROR",
    `Route \`${route}\` answered with the wasi:http error \`${code}\` instead of a response.`,
  );
}

export function unfinishedBodyError(route: string): PolyrouteError {
  return new PolyrouteError(
    "ROUTE_INVALID_RESPONSE",
    `Route \`${route}\` started a response body but never finished it. Call \`outgoing-body.finish\` (wstd does this when the body is dropped).`,
  );
}

export function trailersError(route: string, names: readonly string[]): PolyrouteError {
  const list = names.map((name) => `\`${name}\``).join(", ");
  return new PolyrouteError(
    "ROUTE_INVALID_RESPONSE",
    `Route \`${route}\` sent the trailer${names.length === 1 ? "" : "s"} ${list}, but polyroute can't send response trailers. Send ${names.length === 1 ? "it" : "them"} as a header instead.`,
  );
}

export function assertFinalStatus(route: string, status: number): void {
  if (status < 200) {
    throw new PolyrouteError(
      "ROUTE_INVALID_RESPONSE",
      `Route \`${route}\` responded with status ${status}. Informational (1xx) statuses can't be a final response.`,
    );
  }
  if (status > 599) {
    throw new PolyrouteError(
      "ROUTE_INVALID_RESPONSE",
      `Route \`${route}\` responded with status ${status}. A response's status must be from 200 to 599.`,
    );
  }
}

/** Checks an instance limit such as `requestsPerInstance`, which `Infinity` turns off. */
export function assertInstanceLimit(name: string, value: number): void {
  if (value !== Infinity && !(Number.isInteger(value) && value > 0)) {
    throw new PolyrouteError(
      "INVALID_OPTIONS",
      `\`${name}\` must be a positive integer, but it's ${String(value)}.`,
    );
  }
}

/**
 * Checks the declared length and leaves out the body where HTTP allows none.
 * A response to `HEAD`, or a `304`, may declare the length of the body it
 * doesn't send, so only the value is checked. A `204` or `205` loses its
 * length with its body, whatever the method: a `204` can't declare one, and
 * HTTP/1.1 reads a `205`'s `content-length` as bytes still to come, so a
 * client would wait for them (ADR 0050).
 */
export function createResponse(
  route: string,
  method: string,
  status: number,
  headers: Headers,
  bytes: Uint8Array<ArrayBuffer>,
): Response {
  const declaredLength = headers.get("content-length");
  const unsent = method === "HEAD" || status === 304;
  if (declaredLength !== null && unsent && !/^\d+$/.test(declaredLength)) {
    throw new PolyrouteError(
      "ROUTE_INVALID_RESPONSE",
      `Route \`${route}\` declared \`content-length: ${declaredLength}\`, which isn't a length.`,
    );
  }
  if (declaredLength !== null && !unsent && Number(declaredLength) !== bytes.length) {
    throw new PolyrouteError(
      "ROUTE_INVALID_RESPONSE",
      `Route \`${route}\` declared \`content-length: ${declaredLength}\` but wrote ${bytes.length} bytes.`,
    );
  }

  if (status === 204 || status === 205) headers.delete("content-length");
  const hasNullBody = method === "HEAD" || NULL_BODY_STATUSES.has(status);
  return new Response(hasNullBody ? null : bytes, { status, headers });
}
