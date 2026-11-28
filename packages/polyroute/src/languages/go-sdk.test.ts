import { existsSync } from "node:fs";
import { appendFile, chmod, cp, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  GO_SDK_MODULE,
  appendGoflag,
  cancelResourceCleanups,
  goflagsSetModfile,
  prepareGoSdkPatch,
  preparePatchedGoSdk,
  rewriteGoSdk,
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
  });

  afterAll(async () => {
    if (workDir !== undefined) await rm(workDir, { recursive: true, force: true });
  });

  it("rewrites every resource in the bindings that register cleanups", async () => {
    const { files, reason } = await rewriteGoSdk(moduleDir);
    expect(reason).toBeUndefined();
    expect(files.size).toBe(12);
    const http = files.get("imports/wasi_http_0_2_8_types/wit_bindings.go")!;
    expect(http.split("self.cleanup.Stop()").length - 1).toBe(22);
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

  it("builds through a temporary go.mod that replaces the SDK, then removes it", async () => {
    const patch = await prepareGoSdkPatch({
      routeDir: echoDir,
      workDir,
      cacheDir: path.join(workDir, "cache"),
      version: GO_WASI_VERSION,
      missing,
      goflags: "-modcacherw",
    });
    expect(patch.patched).toBe(true);
    if (!patch.patched) return;
    const match = /^-modcacherw -modfile=(\S+\.mod)$/.exec(patch.env.GOFLAGS);
    expect(match).not.toBeNull();
    const modfile = match![1]!;
    const goMod = await readFile(modfile, "utf8");
    expect(goMod.startsWith((await readFile(path.join(echoDir, "go.mod"), "utf8")).trimEnd())).toBe(
      true,
    );
    expect(goMod).toMatch(/\nreplace go\.bytecodealliance\.org\/wasi => ".+"\n$/);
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
});
