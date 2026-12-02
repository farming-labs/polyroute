import { existsSync } from "node:fs";
import { appendFile, chmod, cp, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  GO_SDK_MODULE,
  GO_SDK_RUNTIME_MODULE,
  GO_SDK_RUNTIME_VERSION,
  appendGoflag,
  batchResponseWrites,
  cancelResourceCleanups,
  failRefusedResponses,
  fillRequestFields,
  goflagsSetModfile,
  holdHostBuffers,
  holdReallocations,
  ignoreLateHeaders,
  openRequestBodiesOnRead,
  prepareGoSdkPatch,
  preparePatchedGoRuntime,
  preparePatchedGoSdk,
  respondOnReturn,
  rewriteGoRuntime,
  rewriteGoRuntimeForTinyGo,
  rewriteGoSdk,
  skipInformational,
  sniffContentType,
} from "./go-sdk.js";
import { GO_WASI_VERSION } from "./go.js";
import { runTool } from "./process.js";

const missing = "Go isn't on PATH.";

// Copies keep the module cache's read-only modes, which would stop the test
// from changing or removing them.
async function makeWritable(dir: string): Promise<void> {
  await chmod(dir, 0o755);
  for (const entry of await readdir(dir, { recursive: true, withFileTypes: true })) {
    await chmod(path.join(entry.parentPath, entry.name), entry.isDirectory() ? 0o755 : 0o644);
  }
}
const echoDir = fileURLToPath(new URL("../../test/fixtures/go/echo/", import.meta.url));

// wit-bindgen's output for one owned resource, as the pinned SDK has it.
const generated = `type Pollable struct {
	handle *witRuntime.Handle
}

func (self *Pollable) TakeHandle() int32 {
	return self.handle.Take()
}

func (self *Pollable) SetHandle(handle int32) {
	self.handle.Set(handle)
}

func (self *Pollable) Handle() int32 {
	return self.handle.Use()
}

func (self *Pollable) Drop() {
	handle := self.handle.TakeOrNil()
	if handle != 0 {
		resourceDropPollable(handle)
	}
}

func PollableFromOwnHandle(handleValue int32) *Pollable {
	handle := witRuntime.MakeHandle(handleValue)
	value := &Pollable{handle}
	runtime.AddCleanup(value, func(_ int) {
		handleValue := handle.TakeOrNil()
		if handleValue != 0 {
			resourceDropPollable(handleValue)
		}
	}, 0)
	return value
}

func PollableFromBorrowHandle(handleValue int32) *Pollable {
	handle := witRuntime.MakeHandle(handleValue)
	return &Pollable{handle}
}
`;

describe("cancelResourceCleanups", () => {
  it("stops a resource's cleanup when it gives up its handle", () => {
    const { source, registrations, rewritten } = cancelResourceCleanups(generated);
    expect({ registrations, rewritten }).toEqual({ registrations: 1, rewritten: 1 });
    expect(source).toContain(
      "func (self *Pollable) Drop() {\n\thandle := self.handle.TakeOrNil()\n\tself.cleanup.Stop()",
    );
    expect(source).toContain("value := self.handle.Take()\n\tself.cleanup.Stop()");
    expect(source).toContain(
      "\tif self.owned {\n\t\tself.cleanup = runtime.AddCleanup(self, cleanupPollable, self.handle)",
    );
    expect(source).toContain("value := &Pollable{handle: handle, owned: true}");
    expect(source).toContain("return &Pollable{handle: handle}");
    expect(source).toContain("func cleanupPollable(handle *witRuntime.Handle) {");
  });

  it("leaves a resource it doesn't recognize, and reports it", () => {
    const changed = generated.replace(
      "\tvalue := &Pollable{handle}",
      "\tvalue := newPollable(handle)",
    );
    expect(cancelResourceCleanups(changed)).toEqual({
      source: changed,
      registrations: 1,
      rewritten: 0,
    });
  });
});

// wit-bindgen's output for one synchronous import that passes memory both ways.
const binding = `import (
	"runtime"
	"unsafe"

	witRuntime "go.bytecodealliance.org/pkg/wit/runtime"
)

func (self *Fields) Append(name string, value []uint8) bool {
	pinner := &runtime.Pinner{}
	defer pinner.Unpin()

	returnArea := uintptr(witRuntime.Allocate(pinner, 2, 1))
	utf8 := unsafe.Pointer(unsafe.StringData(name))
	pinner.Pin(utf8)
	data := unsafe.Pointer(unsafe.SliceData(value))
	pinner.Pin(data)
	wasm_import_method_fields_append((self).Handle(), uintptr(utf8), uint32(len(name)), uintptr(data), uint32(len(value)), returnArea)
	return *(*uint8)(unsafe.Pointer(returnArea)) == 0
}
`;

describe("holdHostBuffers", () => {
  it("holds a binding's buffers until it returns instead of pinning them", () => {
    const { source, calls, unmatched } = holdHostBuffers(binding);
    expect({ calls, unmatched }).toEqual({ calls: 1, unmatched: 0 });
    expect(source).toContain(
      "\twitRuntime.EnterImport()\n\tdefer witRuntime.LeaveImport()\n\n\treturnArea := uintptr(witRuntime.AllocateHeld(2, 1))",
    );
    expect(source).toContain("witRuntime.Hold(unsafe.Pointer(utf8))");
    expect(source).toContain("witRuntime.Hold(unsafe.Pointer(data))");
    // Nothing uses the runtime package anymore, and Go rejects an unused import.
    expect(source).not.toContain('"runtime"');
    expect(source).toContain('\t"unsafe"\n');
  });

  it("reports a use of the pinner it doesn't recognize", () => {
    const changed = binding.replace("\tpinner.Pin(data)\n", "\tpin(pinner, data)\n");
    expect(holdHostBuffers(changed).unmatched).toBe(1);
  });
});

describe("GOFLAGS", () => {
  it("finds a -modfile the caller already set", () => {
    expect(goflagsSetModfile("-modfile=/tmp/a.mod")).toBe(true);
    expect(goflagsSetModfile("-modcacherw --modfile=/tmp/a.mod")).toBe(true);
    expect(goflagsSetModfile("'-modfile=/tmp/a b.mod'")).toBe(true);
    expect(goflagsSetModfile("-modcacherw -mod=mod")).toBe(false);
    expect(goflagsSetModfile(undefined)).toBe(false);
  });

  it("appends a flag, quoting it the way Go splits GOFLAGS", () => {
    expect(appendGoflag(undefined, "-modfile=/c/r.mod")).toBe("-modfile=/c/r.mod");
    expect(appendGoflag("-modcacherw", "-modfile=/c/r.mod")).toBe("-modcacherw -modfile=/c/r.mod");
    expect(appendGoflag("", "-modfile=/a b/r.mod")).toBe("'-modfile=/a b/r.mod'");
    expect(appendGoflag("", "-modfile=/a'b/r.mod")).toBe(`"-modfile=/a'b/r.mod"`);
    expect(appendGoflag("", `-modfile=/a'"b/r.mod`)).toBeUndefined();
  });
});

describe("the pinned SDK", () => {
  let workDir: string;
  let moduleDir: string;

  beforeAll(async () => {
    workDir = await mkdtemp(path.join(tmpdir(), "polyroute-go-sdk-"));
    const download = await runTool(
      "go",
      ["mod", "download", "-json", `${GO_SDK_MODULE}@${GO_WASI_VERSION}`],
      { cwd: echoDir, missing },
    );
    expect(download.exitCode, download.stderr).toBe(0);
    moduleDir = (JSON.parse(download.stdout) as { Dir: string }).Dir;
    // The patch replaces the runtime module too, and `go list -m` reports no
    // directory for a module that isn't in the module cache yet.
    const runtime = await runTool(
      "go",
      ["mod", "download", `${GO_SDK_RUNTIME_MODULE}@${GO_SDK_RUNTIME_VERSION}`],
      { cwd: echoDir, missing },
    );
    expect(runtime.exitCode, runtime.stderr).toBe(0);
  });

  afterAll(async () => {
    if (workDir !== undefined) await rm(workDir, { recursive: true, force: true });
  });

  it("rewrites every resource cleanup and every pinned WASIp2 binding", async () => {
    const { files, reason } = await rewriteGoSdk(moduleDir);
    expect(reason).toBeUndefined();
    expect(files.size).toBe(27);
    const http = files.get("imports/wasi_http_0_2_8_types/wit_bindings.go")!;
    expect(http.split("self.cleanup.Stop()").length - 1).toBe(22);
    expect(http).toContain("witRuntime.AllocateHeld(");
    let held = 0;
    for (const [name, source] of files) {
      if (!/^imports\/\w+_0_2_8_\w+\//.test(name)) continue;
      expect(source, name).not.toMatch(/\bpinner\b/);
      held += source.split("witRuntime.EnterImport()").length - 1;
    }
    expect(held).toBe(132);
  });

  it("opens the body of a GET-like request only when the handler reads it", async () => {
    const { files } = await rewriteGoSdk(moduleDir);
    const adapter = files.get("wasihttp/adapter_p2.go")!;
    expect(adapter).toContain(
      "body = &inputStreamReader{consumer: ir, trailers: trailers, unopened: true}",
    );
    // Other methods open the body before the handler runs, as before.
    expect(adapter).toContain("body, trailers, err = newIncomingBodyTrailer(ir)");
    const streams = files.get("wasihttp/streams_p2.go")!;
    expect(streams).toContain("func (r *inputStreamReader) open() bool {");
    expect(streams).toContain("\tif r.unopened && !r.open() {\n\t\treturn 0, io.EOF\n\t}\n");
    // Responses from outgoing requests keep opening their body at once.
    expect(files.has("wasihttp/roundtripper_p2.go")).toBe(false);
  });

  it("doesn't rewrite an adapter file that reads bodies differently", async () => {
    const source = await readFile(path.join(moduleDir, "wasihttp/streams_p2.go"), "utf8");
    expect(openRequestBodiesOnRead("wasihttp/streams_p2.go", source)).toContain("unopened");
    const changed = source.replace(
      "r.trailerOnce.Do(r.parseTrailers)\n\n\tif r.stream",
      "r.stream",
    );
    expect(changed).not.toBe(source);
    expect(openRequestBodiesOnRead("wasihttp/streams_p2.go", changed)).toBeUndefined();
    expect(openRequestBodiesOnRead("wasihttp/server_p2.go", source)).toBeUndefined();
  });

  it("sends a response's writes in batches", async () => {
    const { files } = await rewriteGoSdk(moduleDir);
    const adapter = files.get("wasihttp/adapter_p2.go")!;
    expect(adapter).toContain("const responseWriteBatch = 64 << 10");
    expect(adapter).toContain("\trow.pending = append(row.pending, buf...)\n");
    expect(adapter).toContain("\t_, err := row.sendPending()\n\trow.stream.BlockingFlush()\n");
    expect(adapter).not.toContain("body := outgoingBody{stream: row.stream}");
    // Outgoing request bodies keep writing as they did.
    expect(files.get("wasihttp/streams_p2.go")).toContain("func (r *outgoingBody) Write(");
    expect(files.has("wasihttp/roundtripper_p2.go")).toBe(false);
  });

  it("doesn't rewrite a response writer it doesn't recognize", async () => {
    const source = await readFile(path.join(moduleDir, "wasihttp/adapter_p2.go"), "utf8");
    const opened = openRequestBodiesOnRead("wasihttp/adapter_p2.go", source)!;
    expect(batchResponseWrites("wasihttp/adapter_p2.go", opened)).toContain("responseWriteBatch");
    const changed = opened.replace(
      "\trow.stream.BlockingFlush()\n",
      "\t_ = row.stream.BlockingFlush()\n",
    );
    expect(changed).not.toBe(opened);
    expect(batchResponseWrites("wasihttp/adapter_p2.go", changed)).toBeUndefined();
    expect(batchResponseWrites("wasihttp/server_p2.go", opened)).toBeUndefined();
  });

  it("sends a response when the handler writes nothing", async () => {
    const { files } = await rewriteGoSdk(moduleDir);
    expect(files.get("wasihttp/server_p2.go")).toContain(
      "\thandlerFn(httpRes, httpReq)\n\t// polyroute: sends the status and headers if the writer hasn't yet, with\n\t// the bytes it holds.\n\thttpRes.start(httpRes.pending)\n}\n",
    );
  });

  it("doesn't rewrite a server it doesn't recognize", async () => {
    const source = await readFile(path.join(moduleDir, "wasihttp/server_p2.go"), "utf8");
    expect(respondOnReturn("wasihttp/server_p2.go", source)).toContain("httpRes.reconcile");
    const changed = source.replace(
      "\thandlerFn(httpRes, httpReq)\n",
      "\thandlerFn(httpRes, httpReq)\n\n",
    );
    expect(changed).not.toBe(source);
    expect(respondOnReturn("wasihttp/server_p2.go", changed)).toBeUndefined();
    expect(respondOnReturn("wasihttp/adapter_p2.go", source)).toBeUndefined();
  });

  it("keeps the handler's headers and sends only declared trailers", async () => {
    const { files } = await rewriteGoSdk(moduleDir);
    const adapter = files.get("wasihttp/adapter_p2.go")!;
    expect(adapter).not.toContain("row.httpHeaders = http.Header{}");
    expect(adapter).toContain(
      "\tif trailers := row.finalTrailers(); len(trailers) > 0 {\n\t\twasiTrailers := types.MakeFields()\n",
    );
    expect(adapter).toContain("if strings.HasPrefix(key, http.TrailerPrefix) {");
    expect(adapter).toContain('\t"strings"\n\t"sync"\n');
  });

  it("doesn't rewrite headers and trailers it doesn't recognize", async () => {
    const source = await readFile(path.join(moduleDir, "wasihttp/adapter_p2.go"), "utf8");
    expect(ignoreLateHeaders("wasihttp/adapter_p2.go", source)).toContain("finalTrailers");
    const changed = source.replace(
      "\twasiTrailers := types.MakeFields()\n",
      "\twasiTrailers := types.MakeFields() \n",
    );
    expect(changed).not.toBe(source);
    expect(ignoreLateHeaders("wasihttp/adapter_p2.go", changed)).toBeUndefined();
    expect(ignoreLateHeaders("wasihttp/server_p2.go", source)).toBeUndefined();
  });

  it("sends the status and headers with the first bytes of the body", async () => {
    const { files } = await rewriteGoSdk(moduleDir);
    const adapter = files.get("wasihttp/adapter_p2.go")!;
    expect(adapter).toContain("\trow.sentHeader = row.httpHeaders.Clone()\n");
    expect(adapter).toContain('row.sentHeader.Set("Content-Type", http.DetectContentType(p))');
    expect(adapter).toContain("\tfor key, vals := range row.sentHeader {\n");
    expect(adapter).not.toContain("NOTE(lxf): If this is the first write");
  });

  it("doesn't rewrite a writer it doesn't recognize for sniffing", async () => {
    const name = "wasihttp/adapter_p2.go";
    const source = await readFile(path.join(moduleDir, name), "utf8");
    // The edits apply to the file as the earlier rewrites leave it.
    const before = ignoreLateHeaders(
      name,
      batchResponseWrites(name, openRequestBodiesOnRead(name, source)!)!,
    )!;
    expect(sniffContentType(name, before)).toContain(
      "func (row *responseOutparamWriter) start(p []byte) error {",
    );
    const changed = before.replace(
      "\trow.headerOnce.Do(row.reconcile)\n",
      "\trow.headerOnce.Do(row.reconcile) \n",
    );
    expect(changed).not.toBe(before);
    expect(sniffContentType(name, changed)).toBeUndefined();
    expect(sniffContentType(name, source)).toBeUndefined();
    expect(sniffContentType("wasihttp/streams_p2.go", before)).toBeUndefined();
  });

  it("skips an informational status, and only when it recognizes the writer", async () => {
    const { files } = await rewriteGoSdk(moduleDir);
    const adapter = files.get("wasihttp/adapter_p2.go")!;
    expect(adapter).toContain(
      "\tif statusCode >= 100 && statusCode <= 199 && statusCode != http.StatusSwitchingProtocols {\n\t\treturn\n\t}\n\tif row.wroteHeader {\n",
    );
    const source = await readFile(path.join(moduleDir, "wasihttp/adapter_p2.go"), "utf8");
    expect(skipInformational("wasihttp/adapter_p2.go", source)).toBeUndefined();
    expect(skipInformational("wasihttp/server_p2.go", adapter)).toBeUndefined();
  });

  it("fails a response the host refuses instead of sending another", async () => {
    const { files } = await rewriteGoSdk(moduleDir);
    const adapter = files.get("wasihttp/adapter_p2.go")!;
    expect(adapter).toContain('panic(fmt.Sprintf("invalid WriteHeader code %v", statusCode))');
    expect(adapter).toContain("types.MakeErrorCodeInternalError(message)");
    expect(adapter).toContain(`"can't send the header %s: %s"`);
    expect(adapter).not.toContain('"failed to set header %s: %v", key, result.Err()');
    expect(failRefusedResponses("wasihttp/server_p2.go", adapter)).toBeUndefined();
    // Each edit matches once, so the rewrite doesn't apply twice.
    expect(failRefusedResponses("wasihttp/adapter_p2.go", adapter)).toBeUndefined();
  });

  it("fills in a request's URL and ContentLength like net/http", async () => {
    const { files } = await rewriteGoSdk(moduleDir);
    const adapter = files.get("wasihttp/adapter_p2.go")!;
    expect(adapter).not.toContain("req.URL.Host = authority");
    expect(adapter).toContain('\treq.URL.Scheme = ""\n\treq.URL.Host = ""\n');
    expect(adapter).toContain('strconv.ParseInt(req.Header.Get("Content-Length"), 10, 64)');
    expect(adapter).toContain("\tcase types.Method_Other:\n");
    expect(adapter).not.toContain("unknown http method");
    const source = await readFile(path.join(moduleDir, "wasihttp/adapter_p2.go"), "utf8");
    // The import edit needs the `strings` import an earlier rewrite adds.
    expect(fillRequestFields("wasihttp/adapter_p2.go", source)).toBeUndefined();
    expect(fillRequestFields("wasihttp/server_p2.go", adapter)).toBeUndefined();
  });

  it("writes one patched copy and reuses it", async () => {
    const cacheDir = path.join(workDir, "cache");
    const first = await preparePatchedGoSdk(moduleDir, cacheDir);
    expect(first).toHaveProperty("dir");
    const { dir } = first as { dir: string };
    expect(await readFile(path.join(dir, "go.mod"), "utf8")).toBe(
      await readFile(path.join(moduleDir, "go.mod"), "utf8"),
    );
    expect(
      await readFile(path.join(dir, "imports/wasi_io_0_2_8_poll/wit_bindings.go"), "utf8"),
    ).toContain("func cleanupPollable(handle *witRuntime.Handle) {");
    expect(await preparePatchedGoSdk(moduleDir, cacheDir)).toEqual({ dir });
  });

  it("doesn't patch bindings that differ from the pinned ones", async () => {
    const copy = path.join(workDir, "changed");
    await cp(moduleDir, copy, { recursive: true });
    await makeWritable(copy);
    const file = path.join(copy, "imports/wasi_io_0_2_8_poll/wit_bindings.go");
    await rm(file, { force: true });
    await writeFile(file, `${generated}\n// changed\n`);
    expect(await preparePatchedGoSdk(copy, path.join(workDir, "changed-cache"))).toEqual({
      reason: "the module's bindings aren't the ones polyroute knows",
    });
  });

  it("leaves WASIp3 bindings pinned, since the host keeps their buffers across calls", async () => {
    const { files } = await rewriteGoSdk(moduleDir);
    const http = files.get("imports/wasi_http_0_3_0_types/wit_bindings.go")!;
    expect(http).toContain("self.cleanup.Stop()");
    expect(http).toContain("pinner := &runtime.Pinner{}");
    expect(http).not.toContain("witRuntime.EnterImport()");
  });

  it("builds through a temporary go.mod that replaces the SDK, then removes it", async () => {
    const patch = await prepareGoSdkPatch({
      routeDir: echoDir,
      workDir,
      cacheDir: path.join(workDir, "cache"),
      version: GO_WASI_VERSION,
      missing,
      goflags: "-modcacherw",
    });
    // Compared as an object so a failure prints the reason.
    expect(patch).toMatchObject({ patched: true });
    if (!patch.patched) return;
    const match = /^-modcacherw -modfile=(\S+\.mod)$/.exec(patch.env.GOFLAGS);
    expect(match).not.toBeNull();
    const modfile = match![1]!;
    const goMod = await readFile(modfile, "utf8");
    expect(goMod.startsWith((await readFile(path.join(echoDir, "go.mod"), "utf8")).trimEnd())).toBe(
      true,
    );
    expect(goMod).toMatch(
      /\nreplace go\.bytecodealliance\.org\/wasi => ".+"\n\nreplace go\.bytecodealliance\.org\/pkg => ".+"\n$/,
    );
    expect(existsSync(modfile.replace(/\.mod$/, ".sum"))).toBe(true);
    await patch.dispose();
    expect(existsSync(modfile)).toBe(false);
    expect(existsSync(modfile.replace(/\.mod$/, ".sum"))).toBe(false);
  });

  it("leaves the build alone when the caller chose the SDK or the go.mod", async () => {
    const input = {
      routeDir: echoDir,
      workDir,
      cacheDir: path.join(workDir, "cache"),
      missing,
    };
    expect(
      await prepareGoSdkPatch({
        ...input,
        version: GO_WASI_VERSION,
        goflags: "-modfile=/tmp/x.mod",
      }),
    ).toEqual({ patched: false, reason: "GOFLAGS sets -modfile" });
    expect(await prepareGoSdkPatch({ ...input, version: "v0.1.2" })).toEqual({
      patched: false,
      reason: `the route uses ${GO_SDK_MODULE} ${GO_WASI_VERSION}`,
    });

    const replaced = path.join(workDir, "replaced");
    await cp(echoDir, replaced, { recursive: true });
    await appendFile(
      path.join(replaced, "go.mod"),
      `\nreplace ${GO_SDK_MODULE} => ${JSON.stringify(moduleDir)}\n`,
    );
    expect(
      await prepareGoSdkPatch({ ...input, routeDir: replaced, version: GO_WASI_VERSION }),
    ).toEqual({ patched: false, reason: `go.mod replaces ${GO_SDK_MODULE}` });
  });

  it("leaves the build alone when the caller chose the runtime module", async () => {
    const input = {
      workDir,
      cacheDir: path.join(workDir, "cache"),
      version: GO_WASI_VERSION,
      missing,
    };
    const download = await runTool(
      "go",
      ["mod", "download", "-json", `${GO_SDK_RUNTIME_MODULE}@${GO_SDK_RUNTIME_VERSION}`],
      { cwd: echoDir, missing },
    );
    expect(download.exitCode, download.stderr).toBe(0);
    const runtimeDir = (JSON.parse(download.stdout) as { Dir: string }).Dir;
    const replaced = path.join(workDir, "replaced-runtime");
    await cp(echoDir, replaced, { recursive: true });
    await appendFile(
      path.join(replaced, "go.mod"),
      `\nreplace ${GO_SDK_RUNTIME_MODULE} => ${JSON.stringify(runtimeDir)}\n`,
    );
    expect(await prepareGoSdkPatch({ ...input, routeDir: replaced })).toEqual({
      patched: false,
      reason: `go.mod replaces ${GO_SDK_RUNTIME_MODULE}`,
    });
  });
});

describe("the pinned runtime module", () => {
  let workDir: string;
  let moduleDir: string;

  beforeAll(async () => {
    workDir = await mkdtemp(path.join(tmpdir(), "polyroute-go-runtime-"));
    const download = await runTool(
      "go",
      ["mod", "download", "-json", `${GO_SDK_RUNTIME_MODULE}@${GO_SDK_RUNTIME_VERSION}`],
      { cwd: echoDir, missing },
    );
    expect(download.exitCode, download.stderr).toBe(0);
    moduleDir = (JSON.parse(download.stdout) as { Dir: string }).Dir;
  });

  afterAll(async () => {
    if (workDir !== undefined) await rm(workDir, { recursive: true, force: true });
  });

  it("holds what cabi_realloc allocates while a binding is in progress", async () => {
    const { files, reason } = await rewriteGoRuntime(moduleDir);
    expect(reason).toBeUndefined();
    const source = files.get("wit/runtime/runtime.go")!;
    expect(source).toContain("func AllocateHeld(size, align uintptr) unsafe.Pointer {");
    expect(source).toContain(
      "\t\tif importsInFlight > 0 {\n\t\t\tpointer = AllocateHeld(newSize, align)\n\t\t} else {\n\t\t\tpointer = Allocate(&pinner, newSize, align)\n\t\t}\n",
    );
  });

  it("doesn't patch a runtime it doesn't recognize", async () => {
    expect(holdReallocations("package runtime\n")).toBeUndefined();
    const copy = path.join(workDir, "changed");
    await cp(moduleDir, copy, { recursive: true });
    await makeWritable(copy);
    await appendFile(path.join(copy, "wit/runtime/runtime.go"), "\n// changed\n");
    expect(await preparePatchedGoRuntime(copy, path.join(workDir, "changed-cache"))).toEqual({
      reason: "the runtime module isn't the one polyroute knows",
    });
  });

  it("leaves cabi_realloc to TinyGo's runtime in a TinyGo build, and keeps the held buffers", async () => {
    const { files, reason } = await rewriteGoRuntimeForTinyGo(moduleDir);
    expect(reason).toBeUndefined();
    const source = files.get("wit/runtime/runtime.go")!;
    expect(source).not.toContain("//go:wasmexport cabi_realloc");
    expect(source).not.toContain("//go:linkname");
    expect(source).toContain("func AllocateHeld(size, align uintptr) unsafe.Pointer {");
    expect(source).toContain("func LeaveImport() {");
    expect(source.endsWith("func Unpin() {}\n")).toBe(true);
  });

  it("keeps the Go and TinyGo copies apart", async () => {
    const cacheDir = path.join(workDir, "compilers");
    const go = await preparePatchedGoRuntime(moduleDir, cacheDir, "go");
    const tinygo = await preparePatchedGoRuntime(moduleDir, cacheDir, "tinygo");
    const goDir = (go as { dir: string }).dir;
    const tinygoDir = (tinygo as { dir: string }).dir;
    expect(goDir).not.toBe(tinygoDir);
    expect(await readFile(path.join(goDir, "wit/runtime/runtime.go"), "utf8")).toContain(
      "//go:wasmexport cabi_realloc",
    );
    expect(await readFile(path.join(tinygoDir, "wit/runtime/runtime.go"), "utf8")).not.toContain(
      "//go:wasmexport cabi_realloc",
    );
  });

  it("writes one patched copy and reuses it", async () => {
    const cacheDir = path.join(workDir, "cache");
    const first = await preparePatchedGoRuntime(moduleDir, cacheDir);
    expect(first).toHaveProperty("dir");
    const { dir } = first as { dir: string };
    expect(await readFile(path.join(dir, "wit/runtime/runtime.go"), "utf8")).toContain(
      "func EnterImport() {",
    );
    expect(await preparePatchedGoRuntime(moduleDir, cacheDir)).toEqual({ dir });
  });
});
