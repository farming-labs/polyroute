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

/** The module with the SDK's `cabi_realloc`, which polyroute patches along with the SDK. */
export const GO_SDK_RUNTIME_MODULE = "go.bytecodealliance.org/pkg";
/** The version `go.bytecodealliance.org/wasi` at `GO_WASI_VERSION` requires. */
export const GO_SDK_RUNTIME_VERSION = "v0.4.1";

// The bindings for synchronous WASIp2 imports. Each call finishes before it
// returns, so the host never keeps a pointer into the guest past the call.
// WASIp3's streams and futures keep buffers across calls, so they keep pins.
const SYNC_IMPORT_BINDINGS = /^imports\/\w+_0_2_8_\w+\/wit_bindings\.go$/;
const CALL_PINNER = "\tpinner := &runtime.Pinner{}\n\tdefer pinner.Unpin()\n";

export interface HoldRewrite {
  source: string;
  /** Bindings that now hold their buffers instead of pinning them. */
  calls: number;
  /** Uses of `pinner` the rewrite doesn't recognize. Zero when every one matched. */
  unmatched: number;
}

/**
 * Makes each binding in one file of synchronous imports hold the memory it
 * shares with the host instead of pinning it. Pinning a Go object adds a
 * record to its memory span, and unpinning removes it. Go's collector doesn't
 * move heap objects, so keeping a buffer reachable is enough to keep it where
 * the host reads or writes it. See ADR 0029.
 */
export function holdHostBuffers(source: string): HoldRewrite {
  const calls = source.split(CALL_PINNER).length - 1;
  let patched = source
    .replaceAll(CALL_PINNER, "\twitRuntime.EnterImport()\n\tdefer witRuntime.LeaveImport()\n")
    .replaceAll("witRuntime.Allocate(pinner, ", "witRuntime.AllocateHeld(")
    .replace(/\bpinner\.Pin\((\w+)\)/g, "witRuntime.Hold(unsafe.Pointer($1))");
  const unmatched = patched.match(/\bpinner\b/g)?.length ?? 0;
  if (!/\bruntime\./.test(patched)) patched = patched.replace('\t"runtime"\n', "");
  return { source: patched, calls, unmatched };
}

const RUNTIME_FILE = "wit/runtime/runtime.go";
const ALLOCATE_RAW = "func allocateRaw(size, align uintptr) unsafe.Pointer {";
const REALLOC_ALLOCATE = "\t\tpointer := Allocate(&pinner, newSize, align)\n";

const HELD_ALLOCATIONS = `// polyroute: the WASIp2 bindings hold the memory they share with the host
// while any binding is in progress, instead of pinning each buffer. A binding
// that has returned refers to its buffers through the strings and slices it
// lifted, which keep them alive like any Go value. A binding that's still
// lifting may be parked by the collector while another one runs, so nothing is
// let go until none is in progress.
var importsInFlight int
var held []unsafe.Pointer

func EnterImport() {
	importsInFlight++
}

func LeaveImport() {
	importsInFlight--
	if importsInFlight == 0 {
		clear(held)
		held = held[:0]
	}
}

func AllocateHeld(size, align uintptr) unsafe.Pointer {
	pointer := allocateRaw(size, align)
	if pointer != nil {
		held = append(held, pointer)
	}
	return pointer
}

func Hold(pointer unsafe.Pointer) {
	held = append(held, pointer)
}

`;

// The host only calls `cabi_realloc` while a binding is in progress, except
// to pass arguments to an export. No WASIp2 export polyroute uses takes any
// that need memory, but one that did would keep the stock pin.
const HELD_REALLOC = `		var pointer unsafe.Pointer
		if importsInFlight > 0 {
			pointer = AllocateHeld(newSize, align)
		} else {
			pointer = Allocate(&pinner, newSize, align)
		}
`;

/** Makes the runtime's `cabi_realloc` hold what it allocates during a binding. */
export function holdReallocations(source: string): string | undefined {
  if (source.split(ALLOCATE_RAW).length !== 2 || source.split(REALLOC_ALLOCATE).length !== 2) {
    return undefined;
  }
  return source
    .replace(ALLOCATE_RAW, `${HELD_ALLOCATIONS}${ALLOCATE_RAW}`)
    .replace(REALLOC_ALLOCATE, HELD_REALLOC);
}

/**
 * SHA-256 over the files of `go.bytecodealliance.org/wasi` at
 * `GO_WASI_VERSION` that the rewrites change, before and after them. Both are
 * taken over each file's slash-separated path in the module and its contents,
 * in path order. A module that doesn't hash to the first isn't patched, and a
 * rewrite that doesn't hash to the second isn't used.
 */
export const GO_SDK_BINDINGS_DIGEST =
  "6bd9c47fdc2294a07434265b3ec4c3146976dd157f6a4df4d3c29620b18df218";
export const GO_SDK_PATCHED_DIGEST =
  "f21f6233f3a77b5a5687a5ac964755a0d94f5ff1487f29ee9636e7ec4f5fdb0f";

/** The same pair for `wit/runtime/runtime.go` in `GO_SDK_RUNTIME_MODULE`. */
export const GO_SDK_RUNTIME_DIGEST =
  "64a5b9596b3dce88068e3b525808a455f993d9533fb33531dc4009521947dd37";
export const GO_SDK_RUNTIME_PATCHED_DIGEST =
  "13781ab34e099c5434eba1b9dc9c6a2824008dbea3106d111650a929e4da188a";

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

/**
 * Reads the module's bindings files that register cleanups or pin memory for
 * synchronous imports, and rewrites them.
 */
export async function rewriteGoSdk(
  moduleDir: string,
): Promise<{ files: Map<string, string>; reason?: string }> {
  const original = new Map<string, string>();
  const patched = new Map<string, string>();
  for (const name of await listFiles(moduleDir)) {
    if (!name.endsWith(".go")) continue;
    const source = await readFile(path.join(moduleDir, ...name.split("/")), "utf8");
    const cleans = source.includes(CLEANUP_CALL);
    const pins = SYNC_IMPORT_BINDINGS.test(name) && /\bpinner\b/.test(source);
    if (!cleans && !pins) continue;
    original.set(name, source);
    let rewritten = source;
    if (cleans) {
      const rewrite = cancelResourceCleanups(rewritten);
      if (rewrite.rewritten !== rewrite.registrations) {
        return { files: patched, reason: `\`${name}\` has a cleanup the rewrite doesn't match` };
      }
      rewritten = rewrite.source;
    }
    if (pins) {
      const rewrite = holdHostBuffers(rewritten);
      if (rewrite.unmatched !== 0) {
        return {
          files: patched,
          reason: `\`${name}\` pins memory in a way the rewrite doesn't match`,
        };
      }
      rewritten = rewrite.source;
    }
    patched.set(name, rewritten);
  }
  if (digestFiles(original) !== GO_SDK_BINDINGS_DIGEST) {
    return { files: patched, reason: "the module's bindings aren't the ones polyroute knows" };
  }
  if (digestFiles(patched) !== GO_SDK_PATCHED_DIGEST) {
    return { files: patched, reason: "the rewrite didn't produce the expected bindings" };
  }
  return { files: patched };
}

/** Reads the runtime module's `cabi_realloc` file and rewrites it. */
export async function rewriteGoRuntime(
  moduleDir: string,
): Promise<{ files: Map<string, string>; reason?: string }> {
  const files = new Map<string, string>();
  const file = path.join(moduleDir, ...RUNTIME_FILE.split("/"));
  if (!existsSync(file)) return { files, reason: `the runtime module has no \`${RUNTIME_FILE}\`` };
  const source = await readFile(file, "utf8");
  if (digestFiles(new Map([[RUNTIME_FILE, source]])) !== GO_SDK_RUNTIME_DIGEST) {
    return { files, reason: "the runtime module isn't the one polyroute knows" };
  }
  const rewritten = holdReallocations(source);
  if (rewritten === undefined) return { files, reason: "the runtime rewrite doesn't match" };
  files.set(RUNTIME_FILE, rewritten);
  if (digestFiles(files) !== GO_SDK_RUNTIME_PATCHED_DIGEST) {
    return { files, reason: "the runtime rewrite didn't produce the expected file" };
  }
  return { files };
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
export function preparePatchedGoSdk(
  moduleDir: string,
  cacheDir: string,
): Promise<{ dir: string } | { reason: string }> {
  const dir = path.join(cacheDir, "go", "sdk", GO_SDK_PATCHED_DIGEST.slice(0, 16));
  return preparePatchedModule(moduleDir, dir, rewriteGoSdk);
}

/** The same for the runtime module the SDK depends on. */
export function preparePatchedGoRuntime(
  moduleDir: string,
  cacheDir: string,
): Promise<{ dir: string } | { reason: string }> {
  const dir = path.join(cacheDir, "go", "runtime", GO_SDK_RUNTIME_PATCHED_DIGEST.slice(0, 16));
  return preparePatchedModule(moduleDir, dir, rewriteGoRuntime);
}

async function preparePatchedModule(
  moduleDir: string,
  dir: string,
  rewrite: (moduleDir: string) => Promise<{ files: Map<string, string>; reason?: string }>,
): Promise<{ dir: string } | { reason: string }> {
  if (existsSync(path.join(dir, COMPLETE))) return { dir };
  const { files, reason } = await rewrite(moduleDir);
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

async function findModule(
  routeDir: string,
  name: string,
  version: string,
  missing: string,
): Promise<{ dir: string } | { reason: string }> {
  const listed = await runTool("go", ["list", "-m", "-json", name], { cwd: routeDir, missing });
  if (listed.exitCode !== 0) return { reason: `the route doesn't use ${name}` };
  const module = JSON.parse(listed.stdout) as GoModule;
  if (module.Replace != null) return { reason: `go.mod replaces ${name}` };
  if (module.Version !== version || module.Dir === undefined) {
    return { reason: `the route uses ${name} ${module.Version}` };
  }
  return { dir: module.Dir };
}

/**
 * Builds the route against the patched SDK and its patched runtime module
 * through a copy of its go.mod that replaces both, passed with `-modfile`. The
 * route's own files aren't changed. The SDK's bindings call the patched
 * runtime, so both are patched or neither is. Anything other than the pinned
 * versions, used straight from the module cache, builds as is.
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
  const sdkModule = await findModule(routeDir, GO_SDK_MODULE, version, missing);
  if ("reason" in sdkModule) return { patched: false, reason: sdkModule.reason };
  const runtimeModule = await findModule(
    routeDir,
    GO_SDK_RUNTIME_MODULE,
    GO_SDK_RUNTIME_VERSION,
    missing,
  );
  if ("reason" in runtimeModule) return { patched: false, reason: runtimeModule.reason };

  const sdk = await preparePatchedGoSdk(sdkModule.dir, cacheDir);
  if ("reason" in sdk) return { patched: false, reason: sdk.reason };
  const runtime = await preparePatchedGoRuntime(runtimeModule.dir, cacheDir);
  if ("reason" in runtime) return { patched: false, reason: runtime.reason };

  const modfile = path.join(workDir, `route-${randomUUID()}.mod`);
  const sumfile = `${modfile.slice(0, -".mod".length)}.sum`;
  const GOFLAGS = appendGoflag(goflags, `-modfile=${modfile}`);
  if (GOFLAGS === undefined)
    return { patched: false, reason: "the cache path has both quote marks" };
  const goMod = await readFile(path.join(routeDir, "go.mod"), "utf8");
  // A quoted path is valid go.mod syntax on every platform, Windows included.
  await writeFile(
    modfile,
    `${goMod.trimEnd()}\n\nreplace ${GO_SDK_MODULE} => ${JSON.stringify(sdk.dir)}\n\nreplace ${GO_SDK_RUNTIME_MODULE} => ${JSON.stringify(runtime.dir)}\n`,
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
