import { parse } from "@bytecodealliance/jco-transpile/wasm-tools";
import { describe, expect, it } from "vitest";
import { linkBloodModule } from "./blood-component.js";

describe("linkBloodModule", () => {
  it("gives imports and exports their WASI names and drops the other exports", async () => {
    const module = await parse(`(module
      (import "env" "polyroute_request_drop" (func (param i32)))
      (import "env" "polyroute_get_stdout" (func (result i32)))
      (memory (export "memory") 1)
      (func (export "__wasm_call_ctors"))
      (func (export "polyroute_handle") (param i32 i32) (call 0 (local.get 0)))
      (func (export "blood_alloc") (param i32 i32) (result i32) (i32.const 0))
      (func (export "polyroute_realloc") (param i32 i32 i32 i32) (result i32) (i32.const 8)))`);
    const linked = new WebAssembly.Module(new Uint8Array(linkBloodModule(module)));
    expect(WebAssembly.Module.imports(linked)).toEqual([
      {
        module: "wasi:http/types@0.2.12",
        name: "[resource-drop]incoming-request",
        kind: "function",
      },
      { module: "wasi:cli/stdout@0.2.12", name: "get-stdout", kind: "function" },
    ]);
    expect(WebAssembly.Module.exports(linked).map(({ name }) => name)).toEqual([
      "memory",
      "_initialize",
      "wasi:http/incoming-handler@0.2.12#handle",
      "cabi_realloc",
    ]);
  });

  it("names the imports nothing provides", async () => {
    const module = await parse(`(module
      (import "env" "getpid" (func (result i32)))
      (import "env" "polyroute_fields_new" (func (result i32)))
      (import "env" "toString" (func (param i32))))`);
    expect(() => linkBloodModule(module)).toThrow("It imports `getpid`, `toString`, which nothing");
  });

  it("refuses bytes that aren't a core module", async () => {
    expect(() => linkBloodModule(new Uint8Array([1, 2, 3]))).toThrow("isn't a core WebAssembly");
    const component = await parse("(component)");
    expect(() => linkBloodModule(component)).toThrow("isn't a core WebAssembly");
  });
});
