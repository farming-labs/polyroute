import { realpathSync } from "node:fs";
import { mkdir, open, readFile, readdir, utimes } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build, type Rolldown } from "vite";
import { CACHE_LIMIT_BYTES } from "../src/cache.js";
import { polyroute, type PolyrouteOptions } from "../src/index.js";
import { findLanguage } from "../src/languages/index.js";
import { transpileRoute } from "../src/transpile.js";

export const fixturesDir = fileURLToPath(new URL("./fixtures/", import.meta.url));

/** Shared across tests and runs so wstd compiles once per machine. */
export const cacheDir = fileURLToPath(
  new URL("../node_modules/.cache/polyroute-test/", import.meta.url),
);

/**
 * The time limit for a test whose subject is a build, as vitest.config.ts sets
 * for hooks. Building the Python route alone takes about 8 s.
 */
export const BUILD_TIMEOUT_MS = 300_000;

export interface BuiltEntry {
  file: string;
  code: string;
}

export async function buildServerEntry(
  entry: string,
  outDir: string,
  root = fixturesDir,
  options: PolyrouteOptions = {},
): Promise<BuiltEntry> {
  const result = await build({
    root,
    configFile: false,
    logLevel: "silent",
    cacheDir,
    plugins: [polyroute(options)],
    build: { ssr: entry, outDir, emptyOutDir: true, minify: false },
  });
  const outputs = (Array.isArray(result) ? result : [result]) as Rolldown.RolldownOutput[];
  // Emitted chunks, such as worker routes' chunks, are entries too. Vite
  // reports native real paths: macOS's temporary directory is a symlink, and
  // Windows' can be an 8.3 short path that only the native call expands.
  const entryFile = realpathSync.native(path.resolve(root, entry));
  const chunk = outputs
    .flatMap((output) => output.output)
    .find(
      (item): item is Rolldown.OutputChunk =>
        item.type === "chunk" &&
        item.isEntry &&
        item.facadeModuleId !== null &&
        !item.facadeModuleId.startsWith("\0") &&
        realpathSync.native(item.facadeModuleId) === entryFile,
    );
  if (chunk === undefined) throw new Error(`The build of ${entry} produced no entry chunk.`);
  const file = path.join(outDir, chunk.fileName);
  return { file, code: await readFile(file, "utf8") };
}

/**
 * Writes a cache entry as large as the cache's limit, last used a day ago, so
 * the next entry a build writes puts the cache over its limit. The file is
 * sparse where the file system supports it.
 */
export async function writeOldCacheEntry(file: string): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true });
  const handle = await open(file, "w");
  try {
    await handle.truncate(CACHE_LIMIT_BYTES);
  } finally {
    await handle.close();
  }
  const day = new Date(Date.now() - 86_400_000);
  await utimes(file, day, day);
}

/**
 * The bindings polyroute generates for fixture routes, as dev serves them.
 * `vite build` minifies them, so read polyroute's rewrites of jco's output
 * here. The routes come from the cache a build of the same fixtures fills.
 */
export async function transpiledBindings(labels: readonly string[]): Promise<string> {
  const routeCache = path.join(cacheDir, "polyroute");
  const bindings = await Promise.all(
    labels.map(async (label) => {
      const { wasm, handlerHint } = await buildRoute(label);
      return (await transpileRoute(wasm, label, routeCache, handlerHint)).bindings;
    }),
  );
  return bindings.join("\n");
}

/** A fixture route's component, built with the cache the tests share. */
export async function buildRoute(
  label: string,
): Promise<{ wasm: Uint8Array; handlerHint: string }> {
  const routeFile = path.join(fixturesDir, label);
  const language = findLanguage(routeFile);
  if (language === undefined) throw new Error(`No language builds ${label}.`);
  const { wasm } = await language.build({
    root: fixturesDir,
    routeFile,
    label,
    cacheDir: path.join(cacheDir, "polyroute"),
  });
  return { wasm, handlerHint: language.handlerHint };
}

export async function buildClientEntry(entry: string, outDir: string): Promise<void> {
  await build({
    root: fixturesDir,
    configFile: false,
    logLevel: "silent",
    cacheDir,
    plugins: [polyroute()],
    build: {
      outDir,
      emptyOutDir: true,
      rolldownOptions: { input: path.join(fixturesDir, entry) },
    },
  });
}

/** Each route's core modules in a build's `polyroute/` folder, by route directory. */
export async function coreModules(serverDir: string): Promise<Map<string, Buffer[]>> {
  const root = path.join(serverDir, "polyroute");
  const routes = new Map<string, Buffer[]>();
  for (const key of await readdir(root)) {
    const files = (await readdir(path.join(root, key))).filter((name) => name.endsWith(".wasm"));
    routes.set(key, await Promise.all(files.map((name) => readFile(path.join(root, key, name)))));
  }
  return routes;
}

// componentize-go builds a WASIp1 module and adapts it with the
// `wasi_snapshot_preview1` adapter, so its core modules name it. TinyGo
// targets WASIp2 directly.
export function builtWithTinyGo(modules: Buffer[]): boolean {
  return modules.length > 0 && !modules.some((module) => module.includes("wasi_snapshot_preview1"));
}
