import { createHash, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { chmod, copyFile, mkdir, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { runTool } from "./process.js";

/** The Go SDK whose generated bindings polyroute patches while it builds a route. */
export const GO_SDK_MODULE = "go.bytecodealliance.org/wasi";

const CLEANUP_CALL = "runtime.AddCleanup(";

// The shape wit-bindgen 0.62 generates for every owned resource in
// `go.bytecodealliance.org/wasi`. Each owned wrapper registers a cleanup that
// drops its handle once the wrapper is collected, and nothing ever cancels it,
// not even an explicit `Drop`. Go keeps a cleanup as a record on the
// wrapper's memory span, and each new record walks the span's list, so a
// request that creates and drops a few dozen resources pays for every record
// left behind by the requests before it.
const RESOURCE = new RegExp(
  [
    String.raw`type (?<type>\w+) struct \{`,
    String.raw`	handle \*witRuntime\.Handle`,
    String.raw`\}`,
    ``,
    String.raw`func \(self \*\k<type>\) TakeHandle\(\) int32 \{`,
    String.raw`	return self\.handle\.Take\(\)`,
    String.raw`\}`,
    ``,
    String.raw`func \(self \*\k<type>\) SetHandle\(handle int32\) \{`,
    String.raw`	self\.handle\.Set\(handle\)`,
    String.raw`\}`,
    ``,
    String.raw`func \(self \*\k<type>\) Handle\(\) int32 \{`,
    String.raw`	return self\.handle\.Use\(\)`,
    String.raw`\}`,
    ``,
    String.raw`func \(self \*\k<type>\) Drop\(\) \{`,
    String.raw`	handle := self\.handle\.TakeOrNil\(\)`,
    String.raw`	if handle != 0 \{`,
    String.raw`		(?<drop>\w+)\(handle\)`,
    String.raw`	\}`,
    String.raw`\}`,
    ``,
    String.raw`func \k<type>FromOwnHandle\(handleValue int32\) \*\k<type> \{`,
    String.raw`	handle := witRuntime\.MakeHandle\(handleValue\)`,
    String.raw`	value := &\k<type>\{handle\}`,
    String.raw`	runtime\.AddCleanup\(value, func\(_ int\) \{`,
    String.raw`		handleValue := handle\.TakeOrNil\(\)`,
    String.raw`		if handleValue != 0 \{`,
    String.raw`			\k<drop>\(handleValue\)`,
    String.raw`		\}`,
    String.raw`	\}, 0\)`,
    String.raw`	return value`,
    String.raw`\}`,
    ``,
    String.raw`func \k<type>FromBorrowHandle\(handleValue int32\) \*\k<type> \{`,
    String.raw`	handle := witRuntime\.MakeHandle\(handleValue\)`,
    String.raw`	return &\k<type>\{handle\}`,
    String.raw`\}`,
    ``,
  ].join("\n"),
  "g",
);

// The replacement keeps every method's behavior and adds two things:
//
// - A wrapper stops its cleanup when `Drop` or `TakeHandle` gives up its
//   handle, and `SetHandle` registers a new one for an owned wrapper that gets
//   a handle back. So a wrapper that owns a handle always has exactly one
//   cleanup, and one that doesn't has none.
// - The cleanup is a plain function that receives the handle, instead of a
//   closure that captures it.
function cancellableResource(type: string, drop: string): string {
  const cleanup = `cleanup${type}`;
  return `type ${type} struct {
	handle  *witRuntime.Handle
	cleanup runtime.Cleanup
	owned   bool
}

func (self *${type}) TakeHandle() int32 {
	value := self.handle.Take()
	self.cleanup.Stop()
	self.cleanup = runtime.Cleanup{}
	runtime.KeepAlive(self)
	return value
}

func (self *${type}) SetHandle(handle int32) {
	self.handle.Set(handle)
	if self.owned {
		self.cleanup = runtime.AddCleanup(self, ${cleanup}, self.handle)
	}
}

func (self *${type}) Handle() int32 {
	return self.handle.Use()
}

func (self *${type}) Drop() {
	handle := self.handle.TakeOrNil()
	self.cleanup.Stop()
	self.cleanup = runtime.Cleanup{}
	runtime.KeepAlive(self)
	if handle != 0 {
		${drop}(handle)
	}
}

func ${cleanup}(handle *witRuntime.Handle) {
	handleValue := handle.TakeOrNil()
	if handleValue != 0 {
		${drop}(handleValue)
	}
}

func ${type}FromOwnHandle(handleValue int32) *${type} {
	handle := witRuntime.MakeHandle(handleValue)
	value := &${type}{handle: handle, owned: true}
	value.cleanup = runtime.AddCleanup(value, ${cleanup}, handle)
	return value
}

func ${type}FromBorrowHandle(handleValue int32) *${type} {
	handle := witRuntime.MakeHandle(handleValue)
	return &${type}{handle: handle}
}
`;
}

export interface CleanupRewrite {
  source: string;
  /** Cleanup registrations in the original source. */
  registrations: number;
  /** Resources rewritten. Equal to `registrations` when every one matched. */
  rewritten: number;
}

/** Rewrites the owned resources in one generated bindings file. */
export function cancelResourceCleanups(source: string): CleanupRewrite {
  const registrations = source.split(CLEANUP_CALL).length - 1;
  let rewritten = 0;
  const patched = source.replace(RESOURCE, (...match) => {
    const { type, drop } = match.at(-1) as { type: string; drop: string };
    rewritten++;
    return cancellableResource(type, drop);
  });
  return { source: patched, registrations, rewritten };
}

/**
 * SHA-256 over the files of `go.bytecodealliance.org/wasi` at
 * `GO_WASI_VERSION` that register cleanups, before and after the rewrite.
 * Both are taken over each file's slash-separated path in the module and its
 * contents, in path order. A module that doesn't hash to the first isn't
 * patched, and a rewrite that doesn't hash to the second isn't used.
 */
export const GO_SDK_BINDINGS_DIGEST =
  "c4ab377f765029a7826eb967065c13e8c998ef49195f2dc4044b7a2182a67542";
export const GO_SDK_PATCHED_DIGEST =
  "d1f441b4c3a4b13a3d49f1c721aef5a1775de66c33a1e07173fe79dd0cefbfac";

export function digestFiles(files: ReadonlyMap<string, string>): string {
  const hash = createHash("sha256");
  for (const name of [...files.keys()].sort()) {
    hash.update(name).update("\0").update(files.get(name)!).update("\0");
  }
  return hash.digest("hex");
}

async function listFiles(dir: string, prefix = ""): Promise<string[]> {
  const files: string[] = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const name = prefix === "" ? entry.name : `${prefix}/${entry.name}`;
    if (entry.isDirectory()) files.push(...(await listFiles(path.join(dir, entry.name), name)));
    else if (entry.isFile()) files.push(name);
  }
  return files;
}

/** Reads the module's bindings files that register cleanups and rewrites them. */
export async function rewriteGoSdk(
  moduleDir: string,
): Promise<{ files: Map<string, string>; reason?: string }> {
  const original = new Map<string, string>();
  const patched = new Map<string, string>();
  for (const name of await listFiles(moduleDir)) {
    if (!name.endsWith(".go")) continue;
    const source = await readFile(path.join(moduleDir, ...name.split("/")), "utf8");
    if (!source.includes(CLEANUP_CALL)) continue;
    original.set(name, source);
    const rewrite = cancelResourceCleanups(source);
    if (rewrite.rewritten !== rewrite.registrations) {
      return { files: patched, reason: `\`${name}\` has a cleanup the rewrite doesn't match` };
    }
    patched.set(name, rewrite.source);
  }
  if (digestFiles(original) !== GO_SDK_BINDINGS_DIGEST) {
    return { files: patched, reason: "the module's bindings aren't the ones polyroute knows" };
  }
  if (digestFiles(patched) !== GO_SDK_PATCHED_DIGEST) {
    return { files: patched, reason: "the rewrite didn't produce the expected bindings" };
  }
  return { files: patched };
}

const COMPLETE = ".polyroute-complete";

async function copyModule(from: string, to: string): Promise<void> {
  for (const name of await listFiles(from)) {
    const target = path.join(to, ...name.split("/"));
    await mkdir(path.dirname(target), { recursive: true });
    await copyFile(path.join(from, ...name.split("/")), target);
    // The module cache is read-only, and the copy must stay removable.
    await chmod(target, 0o644);
  }
}

/**
 * Returns a patched copy of the SDK in `cacheDir`, writing it first if it
 * isn't there yet, or the reason it can't patch this module.
 */
export async function preparePatchedGoSdk(
  moduleDir: string,
  cacheDir: string,
): Promise<{ dir: string } | { reason: string }> {
  const dir = path.join(cacheDir, "go", "sdk", GO_SDK_PATCHED_DIGEST.slice(0, 16));
  if (existsSync(path.join(dir, COMPLETE))) return { dir };
  const { files, reason } = await rewriteGoSdk(moduleDir);
  if (reason !== undefined) return { reason };
  // Another build may write the same copy at once, so each writes its own
  // directory and moves it into place.
  const staging = `${dir}.${randomUUID()}`;
  try {
    await copyModule(moduleDir, staging);
    for (const [name, source] of files) {
      await writeFile(path.join(staging, ...name.split("/")), source);
    }
    await writeFile(path.join(staging, COMPLETE), "");
    await mkdir(path.dirname(dir), { recursive: true });
    await rename(staging, dir).catch((error: NodeJS.ErrnoException) => {
      if (!existsSync(path.join(dir, COMPLETE))) throw error;
    });
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
  return { dir };
}

/** Whether `GOFLAGS` already chooses a go.mod, which the patch would override. */
export function goflagsSetModfile(goflags: string | undefined): boolean {
  return goflags !== undefined && /(?:^|\s)['"]?--?modfile(?:=|\s|['"]?$)/.test(goflags);
}

// Go splits GOFLAGS on spaces but honors single and double quotes.
export function appendGoflag(goflags: string | undefined, flag: string): string | undefined {
  let entry = flag;
  if (/[\s'"]/.test(flag)) {
    if (!flag.includes("'")) entry = `'${flag}'`;
    else if (!flag.includes('"')) entry = `"${flag}"`;
    else return undefined;
  }
  return goflags === undefined || goflags.trim() === "" ? entry : `${goflags} ${entry}`;
}

export type GoSdkPatch =
  | { patched: true; env: { GOFLAGS: string }; dispose(): Promise<void> }
  | { patched: false; reason: string };

export interface GoSdkPatchInput {
  /** The route's module root. */
  routeDir: string;
  /** Where the temporary go.mod goes. */
  workDir: string;
  /** polyroute's cache directory, which keeps the patched SDK. */
  cacheDir: string;
  /** The SDK version the patch is for. */
  version: string;
  /** The `TOOLCHAIN_MISSING` message for when `go` isn't on PATH. */
  missing: string;
  /** Defaults to the process's `GOFLAGS`. */
  goflags?: string | undefined;
}

interface GoModule {
  Version?: string;
  Dir?: string;
  Replace?: unknown;
}

/**
 * Builds the route against the patched SDK through a copy of its go.mod that
 * replaces the module, passed with `-modfile`. The route's own files aren't
 * changed. Anything other than the pinned SDK version, used straight from the
 * module cache, builds as is.
 */
export async function prepareGoSdkPatch({
  routeDir,
  workDir,
  cacheDir,
  version,
  missing,
  goflags = process.env.GOFLAGS,
}: GoSdkPatchInput): Promise<GoSdkPatch> {
  if (goflagsSetModfile(goflags)) return { patched: false, reason: "GOFLAGS sets -modfile" };
  if (existsSync(path.join(routeDir, "vendor"))) {
    return { patched: false, reason: "the route vendors its modules" };
  }
  const listed = await runTool("go", ["list", "-m", "-json", GO_SDK_MODULE], {
    cwd: routeDir,
    missing,
  });
  if (listed.exitCode !== 0)
    return { patched: false, reason: `the route doesn't use ${GO_SDK_MODULE}` };
  const module = JSON.parse(listed.stdout) as GoModule;
  if (module.Replace != null) return { patched: false, reason: `go.mod replaces ${GO_SDK_MODULE}` };
  if (module.Version !== version || module.Dir === undefined) {
    return { patched: false, reason: `the route uses ${GO_SDK_MODULE} ${module.Version}` };
  }

  const sdk = await preparePatchedGoSdk(module.Dir, cacheDir);
  if ("reason" in sdk) return { patched: false, reason: sdk.reason };

  const modfile = path.join(workDir, `route-${randomUUID()}.mod`);
  const sumfile = `${modfile.slice(0, -".mod".length)}.sum`;
  const GOFLAGS = appendGoflag(goflags, `-modfile=${modfile}`);
  if (GOFLAGS === undefined)
    return { patched: false, reason: "the cache path has both quote marks" };
  const goMod = await readFile(path.join(routeDir, "go.mod"), "utf8");
  // A quoted path is valid go.mod syntax on every platform, Windows included.
  await writeFile(
    modfile,
    `${goMod.trimEnd()}\n\nreplace ${GO_SDK_MODULE} => ${JSON.stringify(sdk.dir)}\n`,
  );
  const goSum = path.join(routeDir, "go.sum");
  if (existsSync(goSum)) await copyFile(goSum, sumfile);
  return {
    patched: true,
    env: { GOFLAGS },
    dispose: async () => {
      await rm(modfile, { force: true });
      await rm(sumfile, { force: true });
    },
  };
}
