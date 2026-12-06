import { parse } from "@bytecodealliance/jco-transpile/wasm-tools";
import { describe, expect, it } from "vitest";
import { componentImports } from "./component-imports.js";

const PREAMBLE = [0x00, 0x61, 0x73, 0x6d, 0x0d, 0x00, 0x01, 0x00];
const IMPORT_SECTION = 10;

// A component with one import section: `count`, then `entries`.
function component(count: number, entries: number[]): Uint8Array {
  const contents = [count, ...entries];
  return new Uint8Array([...PREAMBLE, IMPORT_SECTION, contents.length, ...contents]);
}

const name = (text: string) => [text.length, ...new TextEncoder().encode(text)];
const INSTANCE_TYPE_0 = [0x05, 0x00];

describe("componentImports", () => {
  it("reads every kind of import a component can declare, in order", async () => {
    const bytes = await parse(`(component
      (import "wasi:io/poll@0.2.0" (instance))
      (import "f" (func))
      (import "r" (type (sub resource)))
      (type $t (record (field "a" u32)))
      (import "t" (type (eq $t)))
      (import "m" (core module))
      (import "c" (component))
      (import "wasi:http/outgoing-handler@0.2.0" (instance)))`);
    expect(componentImports(bytes)).toEqual([
      "wasi:io/poll@0.2.0",
      "f",
      "r",
      "t",
      "m",
      "c",
      "wasi:http/outgoing-handler@0.2.0",
    ]);
  });

  it("leaves out the imports of components nested inside", async () => {
    const bytes = await parse(`(component
      (import "outer" (instance))
      (component (import "inner" (instance))))`);
    expect(componentImports(bytes)).toEqual(["outer"]);
  });

  it("reads a component without imports", async () => {
    expect(componentImports(await parse("(component)"))).toEqual([]);
  });

  it("reads the import sections by hand", () => {
    expect(componentImports(component(1, [0x00, ...name("x"), ...INSTANCE_TYPE_0]))).toEqual(["x"]);
  });

  it("can't tell for anything it doesn't read", async () => {
    const cases: Array<[string, Uint8Array]> = [
      ["a core module", await parse("(module)")],
      ["no bytes", new Uint8Array()],
      ["a name with a version suffix", component(1, [0x01, ...name("x"), ...INSTANCE_TYPE_0])],
      ["a value", component(1, [0x00, ...name("x"), 0x02, 0x01, 0x73])],
      ["an unknown kind", component(1, [0x00, ...name("x"), 0x06])],
      ["a core sort that isn't a module", component(1, [0x00, ...name("x"), 0x00, 0x10, 0])],
      ["an unknown type bound", component(1, [0x00, ...name("x"), 0x03, 0x02])],
      ["a name that isn't UTF-8", component(1, [0x00, 1, 0xff, ...INSTANCE_TYPE_0])],
      ["a name past the section", component(1, [0x00, 9, 0x78, ...INSTANCE_TYPE_0])],
      ["more entries than the section has", component(2, [0x00, ...name("x"), 0x05, 0x00])],
      ["bytes left in the section", component(1, [0x00, ...name("x"), 0x05, 0x00, 0x00])],
      [
        "a number longer than 5 bytes",
        component(1, [0x00, 0x81, 0x80, 0x80, 0x80, 0x80, 0x00, 0x78, ...INSTANCE_TYPE_0]),
      ],
      [
        "a number past 2^32 - 1",
        component(1, [0x00, ...name("x"), 0x05, 0xff, 0xff, 0xff, 0xff, 0x1f]),
      ],
    ];
    for (const [label, bytes] of cases) {
      expect(componentImports(bytes), label).toBeUndefined();
    }
  });

  it("can't tell for a section that runs past the end", () => {
    const whole = component(1, [0x00, ...name("x"), ...INSTANCE_TYPE_0]);
    for (let length = 9; length < whole.length; length++) {
      expect(componentImports(whole.subarray(0, length)), `${length} bytes`).toBeUndefined();
    }
  });

  it("skips other sections", async () => {
    const bytes = await parse(`(component
      (core module $m (func (export "f")))
      (core instance $i (instantiate $m))
      (import "a" (instance))
      (type $f (func))
      (import "b" (func (type $f))))`);
    expect(componentImports(bytes)).toEqual(["a", "b"]);
  });
});
