import { describe, expect, it } from "vitest";
import { copyFieldEntriesInOnePass } from "./field-entries.js";

// The lowering of `fields.entries`' result, copied from a Rust route's bindings.
const jcoLowering = [
  "\t\tvar vec6 = ret;",
  "\t\tvar len6 = vec6.length;",
  "\t\tvar result6 = realloc0(0, 0, 4, len6 * 16);",
  "\t\tresult6 >>>= 0;",
  '\t\tif (result6 % 4 != 0) throw new WebAssemblyRuntimeError("realloc return: result not aligned");',
  "\t\t{",
  "\t\t\tlet remaining = memory0.buffer.byteLength - result6;",
  '\t\t\tif (remaining < 0 || len6 > Math.floor(remaining / 16)) throw new WebAssemblyRuntimeError("realloc return: beyond end of memory");',
  "\t\t}",
  '\t\tif (result6 < 0 || len6 < 0 || len6 > 16777215 || result6 > memory0.buffer.byteLength || len6 > Math.floor((memory0.buffer.byteLength - result6) / 16)) throw new WebAssemblyRuntimeError("wasm trap: out of bounds memory access");',
  "\t\tfor (let i = 0; i < len6; i++) {",
  "\t\t\tlet e = vec6[i];",
  "\t\t\tlet base = result6 + i * 16;",
  "\t\t\tvar [tuple3_0, tuple3_1] = e;",
  "\t\t\tvar encodeRes = _utf8AllocateAndEncode(TEXT_ENCODER_UTF8, tuple3_0, realloc0, memory0);",
  "\t\t\tvar ptr4 = encodeRes.ptr;",
  "\t\t\tvar len4 = encodeRes.len;",
  "\t\t\tdataView(_jcoDataViewCacheContext, memory0).setUint32(base + 4, len4, !0);",
  "\t\t\tdataView(_jcoDataViewCacheContext, memory0).setUint32(base + 0, ptr4, !0);",
  "\t\t\tvar val5 = tuple3_1;",
  "\t\t\tvar len5 = Array.isArray(val5) ? val5.length : val5.byteLength;",
  "\t\t\tvar ptr5 = realloc0(0, 0, 1, len5 * 1);",
  "\t\t\tptr5 >>>= 0;",
  "\t\t\t{",
  "\t\t\t\tlet remaining = memory0.buffer.byteLength - ptr5;",
  '\t\t\t\tif (remaining < 0 || len5 > remaining) throw new WebAssemblyRuntimeError("realloc return: beyond end of memory");',
  "\t\t\t}",
  "\t\t\tlet valData5;",
  "\t\t\tlet valLenBytes5 = len5 * 1;",
  "\t\t\tif (Array.isArray(val5)) {",
  "\t\t\t\tlet offset = 0;",
  "\t\t\t\tlet dv5 = new DataView(memory0.buffer);",
  "\t\t\t\tfor (let v of val5) {",
  '\t\t\t\t\t_requireValidNumericPrimitive("u8", v);',
  "\t\t\t\t\tdv5.setUint8(ptr5 + offset, v, !0);",
  "\t\t\t\t\toffset += 1;",
  "\t\t\t\t}",
  "\t\t\t} else {",
  "\t\t\t\tvalData5 = new Uint8Array(val5.buffer || val5, val5.byteOffset, valLenBytes5);",
  "\t\t\t\tnew Uint8Array(memory0.buffer, ptr5, valLenBytes5).set(valData5);",
  "\t\t\t}",
  "\t\t\tdataView(_jcoDataViewCacheContext, memory0).setUint32(base + 12, len5, !0);",
  "\t\t\tdataView(_jcoDataViewCacheContext, memory0).setUint32(base + 8, ptr5, !0);",
  "\t\t}",
  "\t\tdataView(_jcoDataViewCacheContext, memory0).setUint32((arg1 >>> 0) + 4, len6, !0);",
  "\t\tdataView(_jcoDataViewCacheContext, memory0).setUint32((arg1 >>> 0) + 0, result6, !0);",
  "",
].join("\n");

const REALLOC =
  "\trealloc0 = guardCannotLeave(_jcoThreadLookupContext, 0, (oldPtr, oldSize, align, newSize) => exports1.cabi_realloc(oldPtr, oldSize, align, newSize) >>> 0, !0);";

// The parts of jco 0.25's runtime the lowering uses, as jco emits them, except
// that the async state is the test's and a numeric check is shortened.
const runtime = [
  "function $cm$loadSlots(globals, next) {",
  "\tlet previous = globals.storage;",
  "\tif (previous === next) return;",
  "\tfor (let slot = 0; slot < 2; slot++) {",
  "\t\tprevious !== void 0 && (previous[slot] = globals.slots[slot].value);",
  "\t\tnext !== void 0 && (globals.slots[slot].value = next[slot]);",
  "\t}",
  "\tglobals.storage = next;",
  "\tglobals.loaded.value = next === void 0 ? 0 : 1;",
  "}",
  "function $cm$guardCannotLeave(context, componentIdx, fn, freshContextSlots = !1) {",
  "\tlet { registers } = context;",
  "\treturn (...args) => {",
  "\t\tlet state = $cm$getOrCreateAsyncState(context.lookup, componentIdx);",
  "\t\tlet previousMayLeave = state.mayLeave;",
  "\t\tstate.mayLeave = !1;",
  "\t\tif (freshContextSlots) {",
  "\t\t\tlet slots = [0, 0];",
  "\t\t\tregisters.freshContextSlots = slots;",
  "\t\t\tlet globals = registers.contextSlots?.components.find((other) => other.componentIdx === componentIdx);",
  "\t\t\tglobals !== void 0 && $cm$loadSlots(globals, slots);",
  "\t\t}",
  "\t\ttry {",
  "\t\t\treturn fn(...args);",
  "\t\t} finally {",
  "\t\t\tfreshContextSlots && (registers.freshContextSlots = void 0);",
  "\t\t\tstate.mayLeave = previousMayLeave;",
  "\t\t}",
  "\t};",
  "}",
  "function $cm$getOrCreateAsyncState(context, componentIdx) {",
  "\treturn context.asyncState.get(componentIdx);",
  "}",
  "function $cm$requireString(value) {",
  '\tif (typeof value != "string") throw TypeError("expected a string, received [" + typeof value + "]");',
  "\treturn value;",
  "}",
  "const $cm$nonAscii = /[^\\x00-\\x7f]/;",
  "function $cm$utf8Size(s) {",
  "\tif (s.length >= 256 && !$cm$nonAscii.test(s)) return s.length;",
  "\tlet len = 0;",
  "\tfor (let i = 0; i < s.length; i++) {",
  "\t\tlet ch = s.charCodeAt(i);",
  "\t\tif (ch < 128) len += 1;",
  "\t\telse if (ch < 2048) len += 2;",
  "\t\telse if (ch >= 55296 && ch <= 56319 && i + 1 < s.length && (s.charCodeAt(i + 1) & 64512) == 56320) {",
  "\t\t\tlen += 4;",
  "\t\t\ti++;",
  "\t\t} else len += 3;",
  "\t}",
  "\treturn len;",
  "}",
  "function $cm$writeUtf8(encoder, s, ptr, len, memory, shortAscii = !1) {",
  "\tlet out = new Uint8Array(memory.buffer, ptr, len);",
  "\tlet { read, written } = encoder.encodeInto(s, out);",
  '\tif (read !== s.length || written !== len) throw Error("failed to encode whole string");',
  "\treturn { ptr, len };",
  "}",
  "const $cm$utf8Encode = (encoder, value, realloc, memory, shortAscii = !1) => {",
  "\tlet s = $cm$requireString(value);",
  "\tif (s.length === 0) return { ptr: 1, len: 0 };",
  "\tlet len = $cm$utf8Size(s);",
  "\treturn $cm$writeUtf8(encoder, s, realloc(0, 0, 1, len), len, memory, shortAscii);",
  "};",
  "const $cm$dataView = (context, memory) => context.view.buffer === memory.buffer ? context.view : context.view = new DataView(memory.buffer);",
  "const $cm$requireValidNumericPrimitive = (type, value) => {",
  "\tif (!Number.isInteger(value) || value < 0 || value > 255) throw new TypeError(`invalid ${type} value [${value}]`);",
  "\treturn !0;",
  "};",
  "const guardCannotLeave = $cm$guardCannotLeave;",
  "const _requireValidNumericPrimitive = $cm$requireValidNumericPrimitive;",
  "const dataView = $cm$dataView;",
  "const _utf8AllocateAndEncode = $cm$utf8Encode;",
].join("\n");

function bindings(): string {
  return [
    runtime,
    "function instantiate(exports1, memoryInit, _jcoThreadLookupContext) {",
    "\tlet TEXT_ENCODER_UTF8 = new TextEncoder();",
    "\tlet WebAssemblyRuntimeError = WebAssembly.RuntimeError;",
    "\tlet _jcoDataViewCacheContext = { view: new DataView(new ArrayBuffer(0)) };",
    "\tconst lower = (ret, arg1) => {",
    jcoLowering,
    "\t};",
    "\tlet memory0;",
    "\tlet realloc0;",
    "\tmemory0 = memoryInit;",
    REALLOC,
    "\treturn lower;",
    "}",
    "return instantiate;",
  ].join("\n");
}

const RETPTR = 16;
const PAGE = 65536;

interface Options {
  /** Grow the memory by a page during this realloc call (1-based). */
  growAt?: number;
  /** Return this pointer from this realloc call instead of allocating. */
  returnAt?: [call: number, ptr: number];
  /** Where the guest wants the list's pointer and length. */
  retptr?: number;
}

// Lowers `entries` into a fresh memory through `source`, recording each realloc
// the guest sees, every write to `mayLeave`, and the memory afterwards.
function run(source: string, entries: unknown, options: Options = {}) {
  const memory = new WebAssembly.Memory({ initial: 1, maximum: 4 });
  let mayLeave = true;
  let writes = 0;
  const state = {
    get mayLeave() {
      return mayLeave;
    },
    set mayLeave(value: boolean) {
      writes++;
      mayLeave = value;
    },
  };
  const globals = {
    componentIdx: 0,
    storage: undefined as unknown,
    slots: [{ value: "outer0" as unknown }, { value: "outer1" as unknown }],
    loaded: { value: 0 },
  };
  const registers = {
    freshContextSlots: undefined as unknown,
    contextSlots: { components: [globals] },
  };
  const calls: unknown[] = [];
  let next = 1024;
  const exports1 = {
    cabi_realloc(_old: number, _oldSize: number, align: number, size: number) {
      calls.push({
        align,
        size,
        mayLeave,
        slots: globals.slots.map((slot) => slot.value),
        fresh: structuredClone(registers.freshContextSlots),
      });
      // A guest's realloc that stored something would see it gone on the next call.
      globals.slots[0]!.value = "used";
      if (options.growAt === calls.length) memory.grow(1);
      if (options.returnAt?.[0] === calls.length) return options.returnAt[1];
      const ptr = Math.ceil(next / align) * align;
      next = ptr + size;
      return ptr;
    },
  };
  const instantiate = new Function(source)() as (
    ...args: unknown[]
  ) => (ret: unknown, arg1: number) => void;
  const lower = instantiate(exports1, memory, {
    registers,
    lookup: { asyncState: new Map([[0, state]]) },
  });
  let error: unknown;
  try {
    lower(entries, options.retptr ?? RETPTR);
  } catch (caught) {
    error = caught instanceof Error ? `${caught.constructor.name}: ${caught.message}` : caught;
  }
  return {
    calls,
    error,
    writes,
    after: { mayLeave, fresh: registers.freshContextSlots, globals: structuredClone(globals) },
    memory: Buffer.from(memory.buffer),
  };
}

const latin1 = (text: string) => Uint8Array.from(text, (char) => char.charCodeAt(0));

const browserHeaders = [
  ["host", latin1("localhost:3000")],
  ["user-agent", latin1("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)")],
  ["accept", latin1("text/html,application/xhtml+xml")],
  ["accept-language", latin1("fr-CH, fr;q=0.9, en;q=0.8")],
  ["x-name", latin1("José")],
  ["x-empty", new Uint8Array(0)],
  ["", latin1("no name")],
  ["cookie", latin1("a=1")],
  ["cookie", latin1("b=2")],
  ["x-offset", latin1("..offset value..").subarray(2, 14)],
];

function expectSame(entries: unknown, options?: Options) {
  const jco = run(bindings(), entries, options);
  const rewritten = run(copyFieldEntriesInOnePass(bindings()).bindings, entries, options);
  expect(rewritten.calls).toEqual(jco.calls);
  expect(rewritten.error).toEqual(jco.error);
  expect(rewritten.writes).toBe(jco.writes);
  expect(rewritten.after).toEqual(jco.after);
  expect(rewritten.memory.equals(jco.memory)).toBe(true);
  return { jco, rewritten };
}

describe("copyFieldEntriesInOnePass", () => {
  it("copies the list in one pass and keeps jco's loop as the fallback", () => {
    const { bindings: out, rewritten, lowered } = copyFieldEntriesInOnePass(bindings());
    expect({ rewritten, lowered }).toEqual({ rewritten: 1, lowered: 1 });
    expect(out).toContain(
      "\t\tif (!__polyrouteCopyFieldEntries(ret, arg1 >>> 0, memory0, realloc0, WebAssemblyRuntimeError)) {\n\t\tvar vec6 = ret;",
    );
    expect(out).toMatch(/\nfunction __polyrouteCopyFieldEntries\(/);
  });

  it("leaves the guest's memory and its realloc calls as jco does", () => {
    const { jco } = expectSame(browserHeaders);
    expect(jco.error).toBeUndefined();
    // The list, then each name but the empty one, then each value, each with
    // fresh context slots and mayLeave off.
    expect(jco.calls).toHaveLength(1 + 2 * browserHeaders.length - 1);
    for (const call of jco.calls as Array<{ mayLeave: boolean; fresh: unknown; slots: unknown }>) {
      expect(call).toMatchObject({ mayLeave: false, fresh: [0, 0], slots: [0, 0] });
    }
    // The return area holds the list's pointer and length.
    const view = new DataView(jco.memory.buffer, jco.memory.byteOffset);
    expect(view.getUint32(RETPTR + 4, true)).toBe(browserHeaders.length);
    expect(view.getUint32(RETPTR, true)).toBe(1024);
  });

  it("copies an empty list", () => {
    expectSame([]);
  });

  it("copies into the new buffer when a realloc grows the memory", () => {
    for (const growAt of [1, 2, 3, 6]) expectSame(browserHeaders, { growAt });
  });

  it("falls back to jco's code for a list it can't copy byte for byte", () => {
    for (const entries of [
      [["x-naïve", latin1("non-ASCII name")]],
      [["x-array", [104, 105]]],
      [["x-view", new Uint16Array([0x6968])]],
      [["x-bad", [256]]],
      [[7, latin1("number name")]],
    ]) {
      expectSame([...browserHeaders, ...entries]);
    }
    expectSame(new Set(browserHeaders));
  });

  it("throws jco's errors where jco throws them, after the same writes", () => {
    const misaligned = expectSame(browserHeaders, { returnAt: [1, 1026] });
    expect(misaligned.jco.error).toBe("RuntimeError: realloc return: result not aligned");
    const listBeyond = expectSame(browserHeaders, { returnAt: [1, PAGE - 4] });
    expect(listBeyond.jco.error).toBe("RuntimeError: realloc return: beyond end of memory");
    // The second call allocates the first name, and the third its value.
    const nameBeyond = expectSame(browserHeaders, { returnAt: [2, PAGE - 2] });
    expect(nameBeyond.jco.error).toMatch(/^RangeError: /);
    const valueBeyond = expectSame(browserHeaders, { returnAt: [3, PAGE - 2] });
    expect(valueBeyond.jco.error).toBe("RuntimeError: realloc return: beyond end of memory");
    const retptrBeyond = expectSame(browserHeaders, { retptr: PAGE - 6 });
    expect(retptrBeyond.jco.error).toMatch(/^RangeError: /);
  });

  it("leaves a lowering it doesn't recognize", () => {
    const changed = bindings().replace("\t\tresult6 >>>= 0;\n", "");
    expect(copyFieldEntriesInOnePass(changed)).toEqual({
      bindings: changed,
      rewritten: 0,
      lowered: 0,
    });
  });

  it("leaves the lowering when the realloc isn't jco's guarded one", () => {
    const unguarded = bindings().replace(
      REALLOC,
      "\trealloc0 = (oldPtr, oldSize, align, newSize) => exports1.cabi_realloc(oldPtr, oldSize, align, newSize);",
    );
    expect(copyFieldEntriesInOnePass(unguarded)).toEqual({
      bindings: unguarded,
      rewritten: 0,
      lowered: 1,
    });
    const reassigned = bindings().replace(REALLOC, `${REALLOC}\n\trealloc0 = exports1.other;`);
    expect(copyFieldEntriesInOnePass(reassigned)).toEqual({
      bindings: reassigned,
      rewritten: 0,
      lowered: 1,
    });
  });
});
