import { describe, expect, it } from "vitest";
import { minifyBindings } from "./minify.js";

describe("minifyBindings", () => {
  it("renames locals and keeps function and class names and exports", async () => {
    const bindings = [
      "class ComponentError extends Error {}",
      "export function instantiate(getCoreModule) {",
      "\tlet _jcoTaskCompatImportContext = { mayLeave: true };",
      "\tlet _trampoline0 = function(arg0) {",
      "\t\tif (!_jcoTaskCompatImportContext.mayLeave) throw new ComponentError('may not leave');",
      "\t\treturn getCoreModule(arg0);",
      "\t};",
      "\treturn { _trampoline0, name: _trampoline0.name, error: ComponentError.name };",
      "}",
      "",
    ].join("\n");
    const minified = await minifyBindings(bindings, "app/api/route.rs");
    expect(minified.length).toBeLessThan(bindings.length);
    expect(minified).not.toContain("_jcoTaskCompatImportContext");

    const url = `data:text/javascript,${encodeURIComponent(minified)}`;
    const { instantiate } = (await import(url)) as {
      instantiate(getCoreModule: (name: string) => string): {
        _trampoline0(name: string): string;
        name: string;
        error: string;
      };
    };
    const instance = instantiate((name) => `core:${name}`);
    expect(instance._trampoline0("route.core.wasm")).toBe("core:route.core.wasm");
    expect(instance.name).toBe("_trampoline0");
    expect(instance.error).toBe("ComponentError");
  });

  it("fails the build with BUILD_FAILED, naming the route, when the bindings don't parse", async () => {
    await expect(minifyBindings("export function {", "app/api/route.rs")).rejects.toMatchObject({
      code: "BUILD_FAILED",
      message: expect.stringContaining("`app/api/route.rs`"),
    });
  });
});
