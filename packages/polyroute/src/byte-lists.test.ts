import { describe, expect, it } from "vitest";
import { copyByteListsThroughViews } from "./byte-lists.js";

// jco 0.24's lift of a `list<u8>` argument, as it appears in a trampoline for
// `output-stream.write`, `fields.append`, and the other imports that take one.
function jcoLift(n: number, indent = "\t\t\t"): string {
  return [
    `var ptr${n} = arg1 >>> 0 >>> 0;`,
    `var len${n} = arg2;`,
    `if (ptr${n} < 0 || len${n} < 0 || len${n} > 268435455 || ptr${n} > memory0.buffer.byteLength || len${n} > Math.floor((memory0.buffer.byteLength - ptr${n}) / 1)) throw new WebAssemblyRuntimeError("wasm trap: out of bounds memory access");`,
    `if (ptr${n} % 1 != 0) throw TypeError(\`list pointer [\${ptr${n}}] is not aligned to 1\`);`,
    `var result${n} = new Uint8Array(memory0.buffer.slice(ptr${n}, ptr${n} + len${n} * 1));`,
    `return result${n};`,
  ]
    .map((line) => indent + line)
    .join("\n");
}

class WebAssemblyRuntimeError extends Error {}

// Wraps a lift in a function of the guest's pointer and length.
function bindings(body: string): string {
  return `return (memory0) => (arg1, arg2) => {\n${body}\n};`;
}

function compile(source: string, memory: WebAssembly.Memory) {
  const factory = new Function("WebAssemblyRuntimeError", source) as (
    error: typeof WebAssemblyRuntimeError,
  ) => (memory: WebAssembly.Memory) => (ptr: number, len: number) => Uint8Array;
  return factory(WebAssemblyRuntimeError)(memory);
}

function filled(memory: WebAssembly.Memory): WebAssembly.Memory {
  const view = new Uint8Array(memory.buffer);
  for (let index = 0; index < 256; index++) view[index] = index;
  return memory;
}

function thrown(fn: () => unknown): unknown {
  try {
    fn();
  } catch (error) {
    return error;
  }
  throw new Error("Expected the call to throw.");
}

describe("copyByteListsThroughViews", () => {
  it("rewrites jco's lift and copies the same bytes into a buffer of their own", () => {
    const source = bindings(jcoLift(3));
    const result = copyByteListsThroughViews(source);
    expect(result).toMatchObject({ rewritten: 1, lifted: 1 });
    expect(result.bindings).toContain(
      "var result3 = __polyrouteCopyBytes(memory0.buffer, ptr3, len3);",
    );
    expect(result.bindings).not.toContain(".buffer.slice(ptr3");

    const memory = filled(new WebAssembly.Memory({ initial: 1 }));
    const before = compile(source, memory);
    const after = compile(result.bindings, memory);
    for (const [ptr, len] of [
      [0, 0],
      [16, 1],
      [10, 40],
      [65536 - 8, 8],
      [65536, 0],
    ] as const) {
      const expected = before(ptr, len);
      const actual = after(ptr, len);
      expect(actual).toEqual(expected);
      expect(actual.buffer).toBeInstanceOf(ArrayBuffer);
      expect(actual.buffer).not.toBe(memory.buffer);
      expect([actual.byteOffset, actual.buffer.byteLength]).toEqual([0, len]);
    }

    // The copy doesn't change when the guest reuses its memory.
    const copy = after(16, 4);
    new Uint8Array(memory.buffer).fill(0, 0, 64);
    expect([...copy]).toEqual([16, 17, 18, 19]);
  });

  it("keeps jco's errors for a pointer or length outside the memory", () => {
    const source = bindings(jcoLift(3));
    const memory = new WebAssembly.Memory({ initial: 1 });
    const before = compile(source, memory);
    const after = compile(copyByteListsThroughViews(source).bindings, memory);
    for (const [ptr, len] of [
      [65536, 1],
      [65530, 7],
      [0, 268435456],
      [0, -1],
    ] as const) {
      const expected = thrown(() => before(ptr, len));
      expect(expected).toBeInstanceOf(WebAssemblyRuntimeError);
      expect(thrown(() => after(ptr, len))).toEqual(expected);
    }
  });

  it("gives a shared memory's bytes a shared buffer, as jco does", () => {
    const source = bindings(jcoLift(3));
    const memory = filled(new WebAssembly.Memory({ initial: 1, maximum: 1, shared: true }));
    const expected = compile(source, memory)(8, 4);
    const actual = compile(copyByteListsThroughViews(source).bindings, memory)(8, 4);
    expect(expected.buffer).toBeInstanceOf(SharedArrayBuffer);
    expect(actual.buffer).toBeInstanceOf(SharedArrayBuffer);
    expect(actual.buffer).not.toBe(memory.buffer);
    expect([...actual]).toEqual([...expected]);
  });

  it("rewrites every lift and adds the helper once", () => {
    const source = bindings(`${jcoLift(3)}\n${jcoLift(4, "\t\t\t\t")}`);
    const result = copyByteListsThroughViews(source);
    expect(result).toMatchObject({ rewritten: 2, lifted: 2 });
    expect(result.bindings.match(/function __polyrouteCopyBytes\(/g)).toHaveLength(1);
  });

  it("leaves a lift alone unless jco checked its pointer and length first", () => {
    const unchecked = jcoLift(3)
      .split("\n")
      .filter((line) => !line.includes("out of bounds"))
      .join("\n");
    const wider = jcoLift(3).replaceAll("/ 1)", "/ 2)").replace("len3 * 1", "len3 * 2");
    const otherNames = jcoLift(3).replace("ptr3 + len3", "ptr3 + len4");
    for (const body of [unchecked, wider, otherNames]) {
      const source = bindings(body);
      expect(copyByteListsThroughViews(source)).toEqual({
        bindings: source,
        rewritten: 0,
        lifted: 1,
      });
    }
  });
});
