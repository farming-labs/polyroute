import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { polyroute } from "../src/index.js";
import { buildGoRoute, tinyGoFailure } from "../src/languages/go.js";
import { runTool } from "../src/languages/process.js";
import { cacheDir, fixturesDir } from "./helpers.js";

// Checks that don't need a TinyGo build. The builds are in `tinygo.test.ts`
// and `tinygo-none.test.ts`.

describe("experimental.tinygo without TinyGo", () => {
  it("throws TOOLCHAIN_MISSING when TinyGo isn't on PATH", async () => {
    const goRoot = await runTool("go", ["env", "GOROOT"], { cwd: fixturesDir, missing: "go" });
    // Only Go's own tools, so `go mod download` runs and `tinygo` doesn't.
    vi.stubEnv("PATH", path.join(goRoot.stdout.trim(), "bin"));
    try {
      await expect(
        buildGoRoute({
          routeFile: path.join(fixturesDir, "go", "echo", "route.go"),
          label: "go/echo/route.go",
          cacheDir,
          tinygo: { scheduler: "asyncify" },
        }),
      ).rejects.toMatchObject({
        code: "TOOLCHAIN_MISSING",
        message: expect.stringContaining(
          "`experimental.tinygo` builds `go/echo/route.go` with TinyGo, but `tinygo` isn't on PATH.",
        ),
      });
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

describe("tinyGoFailure", () => {
  it.each([
    "error: could not find wasm-opt, set the WASMOPT environment variable to override",
    '`wasm-tools component embed` failed: exec: "wasm-tools": executable file not found in $PATH',
  ])("names both tools TinyGo runs when one is missing: %s", (diagnostics) => {
    expect(
      tinyGoFailure("app/api/go/route.go", diagnostics, { scheduler: "asyncify" }),
    ).toMatchObject({
      code: "TOOLCHAIN_MISSING",
      message: expect.stringContaining(
        "its `wasip2` target runs `wasm-tools` and binaryen's `wasm-opt`, and one of them isn't on PATH.",
      ),
    });
  });

  it("passes other diagnostics through as BUILD_FAILED", () => {
    expect(
      tinyGoFailure("app/api/go/route.go", "route.go:3:2: undefined: foo", { scheduler: "none" }),
    ).toMatchObject({
      code: "BUILD_FAILED",
      message: "TinyGo couldn't build `app/api/go/route.go`:\n\nroute.go:3:2: undefined: foo",
    });
  });
});

describe("experimental.tinygo options", () => {
  it.each([
    [[], "`experimental.tinygo` must be `true` or an object, but it's []."],
    [
      { scheduler: null },
      '`experimental.tinygo.scheduler` must be "asyncify" or "none", but it\'s null.',
    ],
    ["yes", '`experimental.tinygo` must be `true` or an object, but it\'s "yes".'],
    [
      { scheduler: "tasks" },
      '`experimental.tinygo.scheduler` must be "asyncify" or "none", but it\'s "tasks".',
    ],
  ])("rejects %j", (tinygo, message) => {
    expect(() => polyroute({ experimental: { tinygo: tinygo as never } })).toThrow(
      expect.objectContaining({ code: "INVALID_OPTIONS", message }),
    );
  });

  it("can't be combined with the wasmtime runtime yet", () => {
    expect(() => polyroute({ experimental: { tinygo: true, runtime: "wasmtime" } })).toThrow(
      expect.objectContaining({ code: "INVALID_OPTIONS" }),
    );
  });

  it("accepts false, true, and each scheduler", () => {
    for (const tinygo of [false, true, { scheduler: "asyncify" }, { scheduler: "none" }] as const) {
      expect(() => polyroute({ experimental: { tinygo } })).not.toThrow();
    }
  });
});
