import { createHash, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { PolyrouteError } from "../errors.js";
import { GO_SDK_MODULE, copyModule, prepareGoSdkPatch, writeCacheDirectory } from "./go-sdk.js";
import { createQueue, runTool } from "./process.js";
import type { Language, RouteBuildInput, RouteBuildResult, TinyGoBuild } from "./types.js";

export const COMPONENTIZE_GO_VERSION = "v0.5.3";
export const GO_WASI_VERSION = "v0.1.3-0.20261119173204-d97e27847973";

/**
 * Requests one reused Go instance serves before the runtime replaces it.
 *
 * `cabi_realloc` in `go.bytecodealliance.org/pkg` v0.4.1 pins every buffer the
 * host allocates in the guest, such as the strings and lists an import returns,
 * and the generated bindings never unpin them. So an instance's memory grows
 * with every request, and each new pin costs more than the last. The patched
 * runtime holds those buffers only while a binding is in progress (ADR 0029),
 * but a route that builds against the stock SDK still pins them.
 */
export const GO_REQUESTS_PER_INSTANCE = 1000;

const SETUP = [
  `go get go.bytecodealliance.org/wasi@${GO_WASI_VERSION}`,
  `go get -tool github.com/bytecodealliance/componentize-go@${COMPONENTIZE_GO_VERSION}`,
]
  .map((command) => `\`${command}\``)
  .join(" and ");

const enqueue = createQueue();

export const go: Language = {
  name: "Go",
  extensions: [".go"],
  handlerHint:
    "Register a handler in `init()` with `wasihttp.HandleFunc` from `go.bytecodealliance.org/wasi/wasihttp`.",
  requestsPerInstance: GO_REQUESTS_PER_INSTANCE,
  build: (input) => enqueue(() => buildGoRoute(input)),
};

export async function buildGoRoute({
  routeFile,
  label,
  cacheDir,
  tinygo,
}: RouteBuildInput): Promise<RouteBuildResult> {
  const routeDir = path.dirname(routeFile);
  // componentize-go only finds its WIT when it runs from the module root, so
  // each Go route is a module of its own, the way a Rust route can be a crate.
  if (!existsSync(path.join(routeDir, "go.mod"))) {
    const outer = findModuleRoot(path.dirname(routeDir));
    const context =
      outer === undefined
        ? "isn't inside a Go module"
        : `is inside the Go module at \`${outer}\`, but a Go route needs a module of its own`;
    throw new PolyrouteError(
      "BUILD_FAILED",
      `\`${label}\` ${context}. Run \`go mod init <name>\` in the route's directory, then ${SETUP}.`,
    );
  }

  const id = createHash("sha256").update(routeFile).digest("hex").slice(0, 12);
  const outDir = path.join(cacheDir, "go", id);
  await mkdir(outDir, { recursive: true });
  // Builds queue within a process, but another process, such as a second
  // `vite build`, can build the same route at once. Each build writes its own
  // file, so neither reads the other's half-written output.
  const output = path.join(outDir, `route-${randomUUID()}.wasm`);

  const missing = `Building \`${label}\` needs Go 1.27.1 or later, but \`go\` isn't on PATH. Install it from https://go.dev/dl.`;

  // componentize-go finds the WASI WIT files through `go list -m`, which only
  // sees modules that are already in the module cache, so fetch them first.
  const download = await runTool("go", ["mod", "download"], { cwd: routeDir, missing });
  if (download.exitCode !== 0) {
    throw new PolyrouteError(
      "BUILD_FAILED",
      `\`go mod download\` couldn't fetch the modules \`${label}\` needs:\n\n${`${download.stdout}${download.stderr}`.trimEnd()}`,
    );
  }

  // The pinned SDK's bindings never cancel a resource's cleanup, and its
  // runtime pins every buffer the host writes, so each request is slower than
  // the last until the instance is replaced. Its `net/http` adapter also opens
  // every request body before the handler runs. The build uses patched copies;
  // see `go-sdk.ts`.
  const sdk = await prepareGoSdkPatch({
    routeDir,
    workDir: outDir,
    cacheDir,
    version: GO_WASI_VERSION,
    missing,
    compiler: tinygo === undefined ? "go" : "tinygo",
  });
  try {
    if (tinygo !== undefined) {
      // TinyGo links its own `cabi_realloc`, which the stock SDK runtime
      // exports too, so only the patched copy builds.
      if (!sdk.patched) {
        throw new PolyrouteError(
          "BUILD_FAILED",
          `\`experimental.tinygo\` builds \`${label}\` with polyroute's patched copy of ${GO_SDK_MODULE} ${GO_WASI_VERSION}, which it can't use here: ${sdk.reason}. Require that version, or remove \`experimental.tinygo\`.`,
        );
      }
      await buildWithTinyGo({ routeDir, label, cacheDir, output, tinygo, sdk });
    } else {
      const result = await runTool("go", ["tool", "componentize-go", "build", "-o", output], {
        cwd: routeDir,
        missing,
        ...(sdk.patched ? { env: sdk.env } : {}),
      });
      if (result.exitCode !== 0) {
        const diagnostics = `${result.stdout}${result.stderr}`.trimEnd();
        throw new PolyrouteError(
          "BUILD_FAILED",
          `componentize-go couldn't build \`${label}\`:\n\n${diagnostics}${componentizeGoHint(diagnostics)}`,
        );
      }
    }
    return { wasm: await readFile(output), sources: await listGoSources(routeDir) };
  } finally {
    await rm(output, { force: true });
    if (sdk.patched) await sdk.dispose();
  }
}

// The world a TinyGo build targets: the SDK's handler world plus the WASI
// imports TinyGo's own runtime links, which are a newer 0.2 release.
const TINYGO_WORLD = "polyroute-tinygo";

interface TinyGoInput {
  routeDir: string;
  label: string;
  cacheDir: string;
  output: string;
  tinygo: TinyGoBuild;
  sdk: { env: { GOFLAGS: string }; sdkDir: string };
}

async function buildWithTinyGo({
  routeDir,
  label,
  cacheDir,
  output,
  tinygo,
  sdk,
}: TinyGoInput): Promise<void> {
  const missing = `\`experimental.tinygo\` builds \`${label}\` with TinyGo, but \`tinygo\` isn't on PATH. Install TinyGo 0.45 or later from https://tinygo.org/getting-started/install/, or remove \`experimental.tinygo\`.`;
  const env = await runTool("tinygo", ["env", "TINYGOROOT", "GOCACHE"], { cwd: routeDir, missing });
  const [root = "", tinygoCache = ""] = env.stdout.split(/\r?\n/).map((line) => line.trim());
  if (env.exitCode !== 0 || root === "" || tinygoCache === "") {
    throw new PolyrouteError(
      "BUILD_FAILED",
      `\`tinygo env TINYGOROOT GOCACHE\` failed, so polyroute can't find TinyGo's WASI files and cache:\n\n${`${env.stdout}${env.stderr}`.trimEnd()}`,
    );
  }
  // TinyGo 0.45 takes the lock on its wasi-libc build before anything creates
  // its cache directory, and builds without the lock when it can't open the
  // lock file. On a machine's first TinyGo build, a build in another process
  // then builds wasi-libc too, and on Windows replacing lib.a fails with
  // "Access is denied" while the other build has it open.
  await mkdir(tinygoCache, { recursive: true });
  const witDir = await prepareTinyGoWit(root, sdk.sdkDir, cacheDir);
  const result = await runTool(
    "tinygo",
    [
      "build",
      "-target=wasip2",
      "-opt=2",
      "-no-debug",
      `-scheduler=${tinygo.scheduler}`,
      "-wit-package",
      witDir,
      "-wit-world",
      TINYGO_WORLD,
      "-o",
      output,
      ".",
    ],
    { cwd: routeDir, missing, env: sdk.env },
  );
  if (result.exitCode !== 0) {
    throw tinyGoFailure(label, `${result.stdout}${result.stderr}`.trimEnd(), tinygo);
  }
}

/** The error for a failed TinyGo build, with the next step when its output doesn't say. */
export function tinyGoFailure(
  label: string,
  diagnostics: string,
  tinygo: TinyGoBuild,
): PolyrouteError {
  if (/could not find wasm-opt|"wasm-tools": executable file not found/.test(diagnostics)) {
    return new PolyrouteError(
      "TOOLCHAIN_MISSING",
      `TinyGo couldn't build \`${label}\`: its \`wasip2\` target runs \`wasm-tools\` and binaryen's \`wasm-opt\`, and one of them isn't on PATH. Install both, or remove \`experimental.tinygo\`.\n\n${diagnostics}`,
    );
  }
  const hint =
    tinygo.scheduler === "none" && diagnostics.includes("scheduler")
      ? '\n\nThe route or a package it uses starts a goroutine, which `scheduler: "none"` doesn\'t allow. Remove `scheduler: "none"` from `experimental.tinygo`.'
      : "";
  return new PolyrouteError(
    "BUILD_FAILED",
    `TinyGo couldn't build \`${label}\`:\n\n${diagnostics}${hint}`,
  );
}

/**
 * Writes a WIT package with the SDK's worlds, the WASI packages TinyGo's
 * runtime imports, and a world with both, once per SDK and TinyGo release.
 */
async function prepareTinyGoWit(root: string, sdkDir: string, cacheDir: string): Promise<string> {
  const target = JSON.parse(await readFile(path.join(root, "targets", "wasip2.json"), "utf8")) as {
    "wit-package"?: unknown;
    "wit-world"?: unknown;
  };
  const world = target["wit-world"];
  const version =
    typeof world === "string" ? /^wasi:cli\/command@(0\.2\.\d+)$/.exec(world)?.[1] : undefined;
  if (version === undefined || typeof target["wit-package"] !== "string") {
    throw new PolyrouteError(
      "BUILD_FAILED",
      `TinyGo's \`wasip2\` target in \`${root}\` targets \`${String(world)}\`, and polyroute only knows TinyGo releases whose target is \`wasi:cli/command@0.2.x\`. Use TinyGo 0.45, or remove \`experimental.tinygo\`.`,
    );
  }
  const tinygoWit = target["wit-package"].replace("{root}", root);
  const key = createHash("sha256").update(`${sdkDir}\0${tinygoWit}\0${version}`).digest("hex");
  const dir = path.join(cacheDir, "go", "tinygo-wit", key.slice(0, 16));
  await writeCacheDirectory(dir, async (staging) => {
    await copyModule(path.join(sdkDir, "wit"), staging);
    const deps = path.join(staging, "deps");
    for (const name of await readdir(path.join(tinygoWit, "deps"))) {
      if (!existsSync(path.join(deps, name))) {
        await copyModule(path.join(tinygoWit, "deps", name), path.join(deps, name));
      }
    }
    const sdkWorld = await readFile(path.join(staging, "world.wit"), "utf8");
    const pkg = /^package\s+([^;]+);/m.exec(sdkWorld)?.[1];
    if (pkg === undefined) {
      throw new PolyrouteError(
        "BUILD_FAILED",
        `polyroute couldn't read the WIT package name in \`${path.join(sdkDir, "wit", "world.wit")}\`.`,
      );
    }
    await writeFile(
      path.join(staging, `${TINYGO_WORLD}.wit`),
      [
        `package ${pkg};`,
        "",
        `world ${TINYGO_WORLD} {`,
        "  include wasip2;",
        `  include wasi:cli/imports@${version};`,
        `  import wasi:cli/exit@${version};`,
        "}",
        "",
      ].join("\n"),
    );
  });
  return dir;
}

/** The next step for componentize-go failures whose own output doesn't say how to fix them. */
export function componentizeGoHint(diagnostics: string): string {
  if (diagnostics.includes('no such tool "componentize-go"')) {
    return `\n\nAdd componentize-go to the module: ${SETUP}.`;
  }
  // The wrapper asks for a Windows `.tar.gz`, but releases only ship a `.zip`.
  if (diagnostics.includes("componentize-go-windows-amd64.tar.gz")) {
    return `\n\ncomponentize-go ${COMPONENTIZE_GO_VERSION} can't download its own Windows binary. Put it in place by hand as described in "Go on Windows" in polyroute's README, then build again.`;
  }
  return "";
}

function findModuleRoot(dir: string): string | undefined {
  let current = dir;
  while (true) {
    if (existsSync(path.join(current, "go.mod"))) return current;
    const parent = path.dirname(current);
    if (parent === current) return undefined;
    current = parent;
  }
}

/** The route's package files plus its go.mod and go.sum, for the dev server to watch. */
async function listGoSources(routeDir: string): Promise<string[]> {
  const entries = await readdir(routeDir);
  const sources = entries
    .filter((entry) => entry.endsWith(".go") && !entry.endsWith("_test.go"))
    .map((entry) => path.join(routeDir, entry));
  for (const file of ["go.mod", "go.sum"]) {
    const candidate = path.join(routeDir, file);
    if (existsSync(candidate)) sources.push(candidate);
  }
  return sources;
}
