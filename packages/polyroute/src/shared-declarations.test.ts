import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { shareDeclarations } from "./shared-declarations.js";

const moduleId = (key: string) => `./${key}.mjs`;

let dir: string;
let written = 0;

beforeAll(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "polyroute-shared-"));
});

afterAll(async () => {
  await rm(dir, { recursive: true, force: true });
});

/** Writes split bindings next to their modules and imports the route's. */
async function load(bindings: string): Promise<{ instantiate(): unknown }> {
  const { code, modules } = shareDeclarations(bindings, "app/api/route.rs", moduleId);
  for (const [key, module] of modules) await writeFile(path.join(dir, `${key}.mjs`), module);
  const file = path.join(dir, `route${written++}.mjs`);
  await writeFile(file, code);
  return (await import(pathToFileURL(file).href)) as { instantiate(): unknown };
}

const RUNTIME = [
  'const TICK = "done";',
  "function helper(value) {",
  "\treturn format(value) + TICK;",
  "}",
  "const format = (value) => `<${value}>`;",
  "const alias = helper;",
].join("\n");

describe("shareDeclarations", () => {
  it("moves what two routes' bindings have in common into the same modules", async () => {
    const first = `${RUNTIME}\nexport function instantiate() {\n\treturn alias(1);\n}\n`;
    const second = `${RUNTIME}\nexport function instantiate() {\n\treturn helper(2);\n}\n`;
    const a = shareDeclarations(first, "app/api/route.rs", moduleId);
    const b = shareDeclarations(second, "app/api/route.rs", moduleId);

    expect([...a.modules.keys()].sort()).toEqual([...b.modules.keys()].sort());
    expect(a.code).not.toContain("function helper");
    expect(a.code).not.toContain("const format");
    expect(a.code).toContain("export function instantiate()");
    expect((await load(first)).instantiate()).toBe("<1>done");
    expect((await load(second)).instantiate()).toBe("<2>done");
  });

  it("copies constants and aliases into the modules that use them", () => {
    const { code, modules } = shareDeclarations(
      `${RUNTIME}\nexport function instantiate() {\n\treturn alias(1);\n}\n`,
      "app/api/route.rs",
      moduleId,
    );
    const helper = [...modules.values()].find((module) => module.includes("function helper"));
    expect(helper).toContain('const TICK = "done";');
    expect([...modules.values()].filter((module) => module.includes("const TICK"))).toHaveLength(1);
    expect(code).toContain("const alias = helper;");
  });

  it("keeps state, and every declaration that reaches it, in the route", async () => {
    const bindings = [
      "let count = 0;",
      "function bump() {",
      "\treturn ++count;",
      "}",
      "const cache = new Map();",
      "function remember(key) {",
      "\treturn cache.get(key);",
      "}",
      "function reassigned() {",
      "\treturn 1;",
      "}",
      "function tagged() {}",
      "function located() {",
      "\treturn import.meta.url;",
      "}",
      "function pure(value) {",
      "\treturn value * 2;",
      "}",
      "export const _util = {};",
      "function exported() {",
      "\treturn _util;",
      "}",
      "export function instantiate() {",
      "\treassigned = () => 2;",
      "\ttagged.flag = true;",
      "\treturn [bump(), bump(), remember(1), reassigned(), tagged.flag, typeof located(), exported() === _util, pure(4)];",
      "}",
      "",
    ].join("\n");
    const { code, modules } = shareDeclarations(bindings, "app/api/route.rs", moduleId);

    const moved = [...modules.values()].join("\n");
    expect(moved).toContain("function pure(value)");
    for (const kept of [
      "let count",
      "function bump",
      "const cache",
      "function remember",
      "function reassigned",
      "function tagged",
      "function located",
      "function exported",
    ]) {
      expect(moved).not.toContain(kept);
      expect(code).toContain(kept);
    }
    expect((await load(bindings)).instantiate()).toEqual([
      1,
      2,
      undefined,
      2,
      true,
      "string",
      true,
      8,
    ]);
  });

  it("shares a declaration only between routes whose declarations it reaches are the same", async () => {
    const outer =
      "function outer() {\n\treturn inner();\n}\nexport function instantiate() {\n\treturn outer();\n}\n";
    const first = `function inner() {\n\treturn 1;\n}\n${outer}`;
    const second = `function inner() {\n\treturn 2;\n}\n${outer}`;
    const a = shareDeclarations(first, "app/api/route.rs", moduleId);
    const b = shareDeclarations(second, "app/api/route.rs", moduleId);

    expect([...a.modules.keys()].filter((key) => b.modules.has(key))).toEqual([]);
    expect((await load(first)).instantiate()).toBe(1);
    expect((await load(second)).instantiate()).toBe(2);
  });

  it("fails the build with BUILD_FAILED, naming the route, when the bindings don't parse", () => {
    expect(() => shareDeclarations("export function {", "app/api/route.rs", moduleId)).toThrow(
      expect.objectContaining({
        code: "BUILD_FAILED",
        message: expect.stringContaining("`app/api/route.rs`"),
      }),
    );
  });

  it("puts declarations that refer to each other in one module", async () => {
    const bindings = [
      "function even(n) {",
      "\treturn n === 0 || odd(n - 1);",
      "}",
      "const odd = (n) => n !== 0 && even(n - 1);",
      "export function instantiate() {",
      "\treturn [even(4), odd(4)];",
      "}",
      "",
    ].join("\n");
    const { modules } = shareDeclarations(bindings, "app/api/route.rs", moduleId);

    expect(modules.size).toBe(1);
    expect([...modules.values()][0]).toContain("export { even, odd };");
    expect((await load(bindings)).instantiate()).toEqual([true, false]);
  });
});
