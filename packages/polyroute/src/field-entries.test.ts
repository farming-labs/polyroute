import { describe, expect, it } from "vitest";
import { copyFieldEntriesInOnePass } from "./field-entries.js";
import { cacheReallocThreadLookup } from "./realloc-calls.js";

// jco 0.24's wrapper around a call to the guest's realloc. `cacheReallocThreadLookup`
// replaces it before the field-entries rewrite runs, as `transpileRoute` does.
const jcoWrapper = [
  "((...args) => {",
  "\t\t\tlet state = getOrCreateAsyncState(_jcoComponentStateLookupContext, 0);",
  "\t\t\tlet previousMayLeave = state.mayLeave;",
  "\t\t\tlet meta = _getGlobalCurrentThreadMeta(CURRENT_TASK_META, 0);",
  "\t\t\tlet thread = meta && getCurrentThread(_jcoThreadLookupContext, meta.componentIdx, meta.threadID, meta.taskID)?.thread;",
  "\t\t\tlet previousStorage = thread?.storage;",
  "\t\t\tthread && (thread.storage = [0, 0]);",
  "\t\t\tstate.mayLeave = !1;",
  "\t\t\tlet restore = () => {",
  "\t\t\t\tstate.mayLeave = previousMayLeave;",
  "\t\t\t\tthread && (thread.storage = previousStorage);",
  "\t\t\t};",
  "\t\t\tlet result;",
  "\t\t\ttry {",
  "\t\t\t\tresult = realloc0(...args);",
  "\t\t\t} catch (err) {",
  "\t\t\t\trestore();",
  "\t\t\t\tthrow err;",
  "\t\t\t}",
  '\t\t\tif (result && typeof result.then == "function") return Promise.resolve(result).finally(restore);',
  "\t\t\trestore();",
  "\t\t\treturn result;",
  "\t\t})",
].join("\n");

// The lowering of `fields.entries`' result, copied from a Rust route's bindings.
const jcoLowering = [
  "\t\tvar vec6 = ret;",
  "\t\tvar len6 = vec6.length;",
  "\t\tvar result6 = REALLOC(0, 0, 4, len6 * 16);",
  "\t\tresult6 >>>= 0;",
  '\t\tif (result6 % 4 != 0) throw new WebAssemblyRuntimeError("realloc return: result not aligned");',
  '\t\tif (result6 > memory0.buffer.byteLength || len6 > Math.floor((memory0.buffer.byteLength - result6) / 16)) throw new WebAssemblyRuntimeError("realloc return: beyond end of memory");',
  '\t\tif (result6 < 0 || len6 < 0 || len6 > 16777215 || result6 > memory0.buffer.byteLength || len6 > Math.floor((memory0.buffer.byteLength - result6) / 16)) throw new WebAssemblyRuntimeError("wasm trap: out of bounds memory access");',
  "\t\tfor (let i = 0; i < vec6.length; i++) {",
  "\t\t\tlet e = vec6[i];",
  "\t\t\tlet base = result6 + i * 16;",
  "\t\t\tvar [tuple3_0, tuple3_1] = e;",
  "\t\t\tvar encodeRes = _utf8AllocateAndEncode(TEXT_ENCODER_UTF8, tuple3_0, REALLOC, memory0);",
  "\t\t\tvar ptr4 = encodeRes.ptr;",
  "\t\t\tvar len4 = encodeRes.len;",
  "\t\t\tdataView(_jcoDataViewCacheContext, memory0).setUint32(base + 4, len4, !0);",
  "\t\t\tdataView(_jcoDataViewCacheContext, memory0).setUint32(base + 0, ptr4, !0);",
  "\t\t\tvar val5 = tuple3_1;",
  "\t\t\tvar len5 = Array.isArray(val5) ? val5.length : val5.byteLength;",
  "\t\t\tvar ptr5 = REALLOC(0, 0, 1, len5 * 1);",
  "\t\t\tptr5 >>>= 0;",
  '\t\t\tif (ptr5 % 1 != 0) throw new WebAssemblyRuntimeError("realloc return: result not aligned");',
  '\t\t\tif (ptr5 > memory0.buffer.byteLength || len5 > Math.floor((memory0.buffer.byteLength - ptr5) / 1)) throw new WebAssemblyRuntimeError("realloc return: beyond end of memory");',
  "\t\t\tlet valData5;",
  "\t\t\tlet valLenBytes5 = len5 * 1;",
  "\t\t\tif (Array.isArray(val5)) {",
  "\t\t\t\tlet offset = 0;",
  "\t\t\t\tlet dv5 = new DataView(memory0.buffer);",
  "\t\t\t\tfor (let v of val5) {",
  '\t\t\t\t\t_requireValidNumericPrimitive.bind(null, "u8")(v);',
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

// The parts of jco's runtime the lowering and the realloc wrapper use.
const runtime = [
  "const __jcoEmbeddedRuntime$getCurrentTaskMeta = (registers, componentIdx) => {",
  "\tlet value = componentIdx == null ? registers.current : registers[componentIdx];",
  "\treturn value == null ? void 0 : { ...value };",
  "};",
  "const _getGlobalCurrentThreadMeta = __jcoEmbeddedRuntime$getCurrentTaskMeta;",
  "function getOrCreateAsyncState(context, componentIdx) {",
  "\tlet { asyncState } = context;",
  "\tif (!asyncState.has(componentIdx)) {",
  "\t\tlet newState = { mayLeave: true };",
  "\t\tasyncState.set(componentIdx, newState);",
  "\t}",
  "\treturn asyncState.get(componentIdx);",
  "}",
  "function requireString(value) {",
  '\tif (typeof value != "string") throw TypeError("expected a string, received [" + typeof value + "]");',
  "\treturn value;",
  "}",
  "function utf8Size(s) {",
  "\tlet len = 0;",
  "\tlet codepoints = 0;",
  "\tfor (let i = 0; i < s.length; i++) {",
  "\t\tlet ch = s.charCodeAt(i);",
  "\t\tcodepoints++;",
  "\t\tif (ch < 128) len += 1;",
  "\t\telse if (ch < 2048) len += 2;",
  "\t\telse if (ch >= 55296 && ch <= 56319 && i + 1 < s.length && (s.charCodeAt(i + 1) & 64512) == 56320) {",
  "\t\t\tlen += 4;",
  "\t\t\ti++;",
  "\t\t} else len += 3;",
  "\t}",
  "\treturn { len, codepoints };",
  "}",
  "function writeUtf8(encoder, s, ptr, len, codepoints, memory) {",
  "\tlet { read, written } = encoder.encodeInto(s, new Uint8Array(memory.buffer, ptr, len));",
  '\tif (read !== s.length || written !== len) throw Error("failed to encode whole string");',
  "\treturn { ptr, len, codepoints };",
  "}",
  "const _utf8AllocateAndEncode = (encoder, value, realloc, memory) => {",
  "\tlet s = requireString(value);",
  "\tif (s.length === 0) return { ptr: 1, len: 0 };",
  "\tlet { len, codepoints } = utf8Size(s);",
  "\treturn writeUtf8(encoder, s, realloc(0, 0, 1, len), len, codepoints, memory);",
  "};",
  "const dataView = (context, memory) => context.view.buffer === memory.buffer ? context.view : context.view = new DataView(memory.buffer);",
  "const _requireValidNumericPrimitive = (type, value) => {",
  "\tif (!Number.isInteger(value) || value < 0 || value > 255) throw new TypeError(`invalid ${type} value [${value}]`);",
  "\treturn !0;",
  "};",
].join("\n");

function bindings(): string {
  return [
    runtime,
    "function instantiate(exports1, memoryInit, CURRENT_TASK_META, getCurrentThread, _jcoComponentStateLookupContext, _jcoThreadLookupContext) {",
    "\tlet TEXT_ENCODER_UTF8 = new TextEncoder();",
    "\tlet WebAssemblyRuntimeError = WebAssembly.RuntimeError;",
    "\tlet _jcoDataViewCacheContext = { view: new DataView(new ArrayBuffer(0)) };",
    "\tconst lower = (ret, arg1) => {",
    jcoLowering.replaceAll("REALLOC", jcoWrapper),
    "\t};",
    "\tlet memory0;",
    "\tlet realloc0;",
    "\tmemory0 = memoryInit;",
    "\trealloc0 = (oldPtr, oldSize, align, newSize) => exports1.cabi_realloc(oldPtr, oldSize, align, newSize) >>> 0;",
    "\treturn lower;",
    "}",
    "return instantiate;",
  ].join("\n");
}

const RETPTR = 16;

interface Options {
  /** Grow the memory by a page during this realloc call (1-based). */
  growAt?: number;
  /** Return this pointer from this realloc call instead of allocating. */
  returnAt?: [call: number, ptr: number];
}

// Lowers `entries` into a fresh memory through `source`, recording each realloc
// the guest sees, every write to `mayLeave`, and the memory afterwards.
function run(source: string, entries: unknown, options: Options = {}) {
  const memory = new WebAssembly.Memory({ initial: 1, maximum: 4 });
  const thread = { storage: ["outer"] as unknown };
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
  const calls: unknown[] = [];
  let next = 1024;
  const exports1 = {
    cabi_realloc(_old: number, _oldSize: number, align: number, size: number) {
      const storage = thread.storage;
      calls.push({
        align,
        size,
        mayLeave,
        storage,
        fresh: Array.isArray(storage) && storage[0] === 0,
      });
      // A guest's realloc that stored something would see it gone on the next call.
      if (Array.isArray(storage)) storage[0] = "used";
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
  const lower = instantiate(
    exports1,
    memory,
    { 0: { componentIdx: 0, threadID: 1, taskID: 7 } },
    (_context: unknown, _component: number, threadID: number) =>
      threadID === 1 ? { thread } : undefined,
    { asyncState: new Map([[0, state]]) },
    {},
  );
  let error: unknown;
  try {
    lower(entries, RETPTR);
  } catch (caught) {
    error = caught instanceof Error ? `${caught.constructor.name}: ${caught.message}` : caught;
  }
  return {
    calls,
    error,
    writes,
    after: { mayLeave, storage: thread.storage },
    memory: Buffer.from(memory.buffer),
  };
}

function rewrite(source: string) {
  return copyFieldEntriesInOnePass(cacheReallocThreadLookup(source).bindings);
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
];

function expectSame(entries: unknown, options?: Options) {
  const jco = run(cacheReallocThreadLookup(bindings()).bindings, entries, options);
  const rewritten = run(rewrite(bindings()).bindings, entries, options);
  expect(rewritten.calls).toEqual(jco.calls);
  expect(rewritten.error).toEqual(jco.error);
  expect(rewritten.after).toEqual(jco.after);
  expect(rewritten.memory.equals(jco.memory)).toBe(true);
  return { jco, rewritten };
}

describe("copyFieldEntriesInOnePass", () => {
  it("copies the list in a function the instance declares next to its realloc", () => {
    const { bindings: out, rewritten, lowered } = rewrite(bindings());
    expect({ rewritten, lowered }).toEqual({ rewritten: 1, lowered: 1 });
    expect(out).toContain("\tlet realloc0;\n\tconst __polyrouteCopyFieldEntries0_0_0 = (() => {");
    expect(out).toContain(
      "\t\tif (!__polyrouteCopyFieldEntries0_0_0(ret, arg1 >>> 0, memory0, realloc0, WebAssemblyRuntimeError)) {\n\t\tvar vec6 = ret;",
    );
  });

  it("leaves the guest's memory and its realloc calls as jco does, setting mayLeave once", () => {
    const { jco, rewritten } = expectSame(browserHeaders);
    expect(jco.error).toBeUndefined();
    // A name, a value, and the list itself, each with fresh storage and mayLeave off.
    expect(jco.calls).toHaveLength(1 + 8 + browserHeaders.length);
    expect(jco.calls.every((call) => (call as { fresh: boolean; mayLeave: boolean }).fresh)).toBe(
      true,
    );
    expect(jco.calls.every((call) => !(call as { mayLeave: boolean }).mayLeave)).toBe(true);
    expect(jco.writes).toBe(2 * jco.calls.length);
    expect(rewritten.writes).toBe(2);
    // The return area holds the list's pointer and length.
    const view = new DataView(rewritten.memory.buffer, rewritten.memory.byteOffset);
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
      const { jco, rewritten } = expectSame([...browserHeaders, ...entries]);
      expect(rewritten.writes).toBe(jco.writes);
    }
  });

  it("throws jco's errors for a realloc that returns a bad pointer, and restores mayLeave", () => {
    const misaligned = expectSame(browserHeaders, { returnAt: [1, 1026] });
    expect(misaligned.jco.error).toBe("RuntimeError: realloc return: result not aligned");
    const listBeyond = expectSame(browserHeaders, { returnAt: [1, 65532] });
    expect(listBeyond.jco.error).toBe("RuntimeError: realloc return: beyond end of memory");
    // The third call allocates the first value.
    const valueBeyond = expectSame(browserHeaders, { returnAt: [3, 65530] });
    expect(valueBeyond.jco.error).toBe("RuntimeError: realloc return: beyond end of memory");
    expect(valueBeyond.rewritten.after).toEqual({ mayLeave: true, storage: ["outer"] });
  });

  it("leaves a lowering it doesn't recognize", () => {
    const reallocs = cacheReallocThreadLookup(bindings()).bindings;
    const changed = reallocs.replace("\t\tresult6 >>>= 0;\n", "");
    expect(copyFieldEntriesInOnePass(changed)).toEqual({
      bindings: changed,
      rewritten: 0,
      lowered: 0,
    });
  });

  it("leaves the lowering when the memory isn't declared beside the realloc", () => {
    const reallocs = cacheReallocThreadLookup(bindings()).bindings;
    const elsewhere = reallocs
      .replace("\tlet memory0;\n", "")
      .replace("function instantiate(", "let memory0;\nfunction instantiate(");
    expect(copyFieldEntriesInOnePass(elsewhere)).toEqual({
      bindings: elsewhere,
      rewritten: 0,
      lowered: 1,
    });
  });

  it("needs the per-instance realloc wrapper", () => {
    expect(copyFieldEntriesInOnePass(bindings())).toEqual({
      bindings: bindings(),
      rewritten: 0,
      lowered: 0,
    });
  });
});
