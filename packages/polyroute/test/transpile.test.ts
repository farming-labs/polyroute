import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { transpileBytes } from "@bytecodealliance/jco-transpile";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { componentImports } from "../src/component-imports.js";
import { transpileRoute } from "../src/transpile.js";
import { buildRoute } from "./helpers.js";

vi.mock("@bytecodealliance/jco-transpile", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@bytecodealliance/jco-transpile")>();
  return { ...actual, transpileBytes: vi.fn(actual.transpileBytes) };
});

vi.mock("../src/component-imports.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/component-imports.js")>();
  return { ...actual, componentImports: vi.fn(actual.componentImports) };
});

// Routes that send requests, and one that doesn't.
const ROUTES = {
  "echo/route.rs": false,
  "outbound/route.rs": true,
  "go/outbound/route.go": true,
  "python/outbound/route.py": true,
} as const;
type Label = keyof typeof ROUTES;

const components = new Map<Label, { wasm: Uint8Array; handlerHint: string }>();
let cacheDir: string;

beforeAll(async () => {
  const labels = Object.keys(ROUTES) as Label[];
  const built = await Promise.all(labels.map((label) => buildRoute(label)));
  labels.forEach((label, index) => components.set(label, built[index]!));
});

beforeEach(async () => {
  vi.mocked(transpileBytes).mockClear();
  // An empty cache, so every call transpiles.
  cacheDir = await mkdtemp(path.join(tmpdir(), "polyroute-transpile-"));
  return () => rm(cacheDir, { recursive: true, force: true });
});

async function transpile(label: Label) {
  const { wasm, handlerHint } = components.get(label)!;
  return transpileRoute(wasm, label, cacheDir, handlerHint);
}

/** Whether each call to jco transpiled with JSPI. */
function transpiledWithJspi(): boolean[] {
  return vi.mocked(transpileBytes).mock.calls.map(([, options]) => options?.asyncMode === "jspi");
}

describe("transpileRoute", () => {
  it.each(Object.entries(ROUTES) as Array<[Label, boolean]>)(
    "transpiles %s once, with JSPI if it sends requests",
    async (label, outbound) => {
      const route = await transpile(label);
      expect(route.outbound).toBe(outbound);
      expect(transpiledWithJspi()).toEqual([outbound]);
    },
  );

  it("transpiles again with JSPI when it can't read a route's imports", async () => {
    const expected = await transpile("outbound/route.rs");
    vi.mocked(transpileBytes).mockClear();
    await rm(cacheDir, { recursive: true });

    vi.mocked(componentImports).mockReturnValueOnce(undefined);
    const route = await transpile("outbound/route.rs");
    expect(transpiledWithJspi()).toEqual([false, true]);
    expect(route).toEqual(expected);
  });

  it("transpiles again without JSPI when jco doesn't list the outgoing handler", async () => {
    const expected = await transpile("echo/route.rs");
    vi.mocked(transpileBytes).mockClear();
    await rm(cacheDir, { recursive: true });

    vi.mocked(componentImports).mockReturnValueOnce(["wasi:http/outgoing-handler@0.2.0"]);
    const route = await transpile("echo/route.rs");
    expect(transpiledWithJspi()).toEqual([true, false]);
    expect(route).toEqual(expected);
  });
});
