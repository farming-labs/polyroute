import type { Runtime } from "../plugin.js";

export interface RouteBuildInput {
  /** Absolute path of the route file. */
  routeFile: string;
  /** Root-relative path of the route, used in messages. */
  label: string;
  /** Vite project root, for watching shared application sources. */
  root?: string;
  /** polyroute's directory inside Vite's cache directory. */
  cacheDir: string;
  /** Runtime the built component must link against. Development uses jco. */
  runtime?: Runtime;
  /** Set by the dev server, where a route that builds sooner matters more than a fast one. */
  development?: boolean;
  /** Set when a Go route builds with TinyGo. Development builds with Go. */
  tinygo?: TinyGoBuild | undefined;
}

/** How a Go route builds with TinyGo. See `experimental.tinygo`. */
export interface TinyGoBuild {
  /** TinyGo's `-scheduler`. `"none"` is faster but can't start goroutines. */
  scheduler: "asyncify" | "none";
}

export interface RouteBuildResult {
  /** A Wasm component that exports `wasi:http/incoming-handler@0.2`. */
  wasm: Uint8Array;
  /** Local source files the build read, for the dev server to watch. */
  sources: string[];
  /**
   * Bytes one reused instance sends, in responses and outbound requests, before
   * the runtime replaces it. Set it when the toolchain that built the component
   * leaks what a route sends.
   */
  sentBytesPerInstance?: number;
}

export interface Language {
  /** Shown in messages, for example "Rust". */
  readonly name: string;
  /** File extensions this language builds, with the leading dot. */
  readonly extensions: readonly string[];
  /** How to export the handler in this language, appended to `MISSING_HANDLER` errors. */
  readonly handlerHint: string;
  /**
   * Requests one reused instance serves before the runtime replaces it. Set it
   * for a language whose bindings leak memory on every request.
   */
  readonly requestsPerInstance?: number;
  /** Returns false for a file with a matching extension that polyroute should leave to Vite. */
  accepts?(routeFile: string): Promise<boolean>;
  build(input: RouteBuildInput): Promise<RouteBuildResult>;
}
