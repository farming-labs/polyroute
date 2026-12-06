// A route reads its request headers through `fields.entries`, which returns a
// list of name and value pairs. jco copies that list into the guest one header
// at a time: each name goes through its general UTF-8 encoder and a new view on
// the guest's memory, each value through two more views, and each pointer and
// length through jco's cached `DataView`, which it looks up again for every
// write. A browser request has about fifteen headers.
//
// This rewrite copies the whole list in one pass instead. Header names are
// ASCII, so it writes their bytes directly, it copies each value with one
// `set`, and it writes pointers and lengths through one view of the memory. It
// calls the guest's realloc through jco's own wrapper, as jco does, in the same
// order and with the same sizes, so the guest's heap ends up the same.
//
// It only takes lists it knows how to copy exactly: an array of
// `[string, Uint8Array]` pairs with ASCII names, in a memory that isn't shared.
// Anything else falls back to jco's code, which stays in place after the call.
//
// The patterns match jco 0.25's output exactly. Code that doesn't match keeps
// jco's loop, and the build test asserts that every `fields.entries` call in
// the fixture bundle goes through the rewrite, so a jco release that changes
// its output fails CI.

// jco's lowering of a `list<tuple<string, list<u8>>>` result into the return
// area. The placeholders stand for the names jco numbers per function.
const TEMPLATE = [
  "{i}var vec{n} = {source};",
  "{i}var len{n} = vec{n}.length;",
  "{i}var result{n} = {realloc}(0, 0, 4, len{n} * 16);",
  "{i}result{n} >>>= 0;",
  '{i}if (result{n} % 4 != 0) throw new WebAssemblyRuntimeError("realloc return: result not aligned");',
  "{i}{",
  "{i}\tlet remaining = {memory}.buffer.byteLength - result{n};",
  '{i}\tif (remaining < 0 || len{n} > Math.floor(remaining / 16)) throw new WebAssemblyRuntimeError("realloc return: beyond end of memory");',
  "{i}}",
  '{i}if (result{n} < 0 || len{n} < 0 || len{n} > 16777215 || result{n} > {memory}.buffer.byteLength || len{n} > Math.floor(({memory}.buffer.byteLength - result{n}) / 16)) throw new WebAssemblyRuntimeError("wasm trap: out of bounds memory access");',
  "{i}for (let i = 0; i < len{n}; i++) {",
  "{i}\tlet e = vec{n}[i];",
  "{i}\tlet base = result{n} + i * 16;",
  "{i}\tvar [tuple{t}_0, tuple{t}_1] = e;",
  "{i}\tvar encodeRes = _utf8AllocateAndEncode(TEXT_ENCODER_UTF8, tuple{t}_0, {realloc}, {memory});",
  "{i}\tvar ptr{a} = encodeRes.ptr;",
  "{i}\tvar len{a} = encodeRes.len;",
  "{i}\tdataView(_jcoDataViewCacheContext, {memory}).setUint32(base + 4, len{a}, !0);",
  "{i}\tdataView(_jcoDataViewCacheContext, {memory}).setUint32(base + 0, ptr{a}, !0);",
  "{i}\tvar val{b} = tuple{t}_1;",
  "{i}\tvar len{b} = Array.isArray(val{b}) ? val{b}.length : val{b}.byteLength;",
  "{i}\tvar ptr{b} = {realloc}(0, 0, 1, len{b} * 1);",
  "{i}\tptr{b} >>>= 0;",
  "{i}\t{",
  "{i}\t\tlet remaining = {memory}.buffer.byteLength - ptr{b};",
  '{i}\t\tif (remaining < 0 || len{b} > remaining) throw new WebAssemblyRuntimeError("realloc return: beyond end of memory");',
  "{i}\t}",
  "{i}\tlet valData{b};",
  "{i}\tlet valLenBytes{b} = len{b} * 1;",
  "{i}\tif (Array.isArray(val{b})) {",
  "{i}\t\tlet offset = 0;",
  "{i}\t\tlet dv{b} = new DataView({memory}.buffer);",
  "{i}\t\tfor (let v of val{b}) {",
  '{i}\t\t\t_requireValidNumericPrimitive("u8", v);',
  "{i}\t\t\tdv{b}.setUint8(ptr{b} + offset, v, !0);",
  "{i}\t\t\toffset += 1;",
  "{i}\t\t}",
  "{i}\t} else {",
  "{i}\t\tvalData{b} = new Uint8Array(val{b}.buffer || val{b}, val{b}.byteOffset, valLenBytes{b});",
  "{i}\t\tnew Uint8Array({memory}.buffer, ptr{b}, valLenBytes{b}).set(valData{b});",
  "{i}\t}",
  "{i}\tdataView(_jcoDataViewCacheContext, {memory}).setUint32(base + 12, len{b}, !0);",
  "{i}\tdataView(_jcoDataViewCacheContext, {memory}).setUint32(base + 8, ptr{b}, !0);",
  "{i}}",
  "{i}dataView(_jcoDataViewCacheContext, {memory}).setUint32(({retptr} >>> 0) + 4, len{n}, !0);",
  "{i}dataView(_jcoDataViewCacheContext, {memory}).setUint32(({retptr} >>> 0) + 0, result{n}, !0);",
  "",
].join("\n");

const PLACEHOLDERS: Record<string, string> = {
  i: "\\t*",
  n: "\\d+",
  t: "\\d+",
  a: "\\d+",
  b: "\\d+",
  source: "\\w+",
  retptr: "\\w+",
  realloc: "realloc\\d+",
  memory: "memory\\d+",
};

const LOWERING = templateToRegExp(TEMPLATE);

// jco's realloc: the guest's `cabi_realloc` behind jco's guard, which bars the
// guest from calling imports and gives it fresh context slots for the call.
// The result is always an unsigned 32-bit number.
const REALLOC_ASSIGNMENT =
  /^\t*(realloc\d+) = guardCannotLeave\(_jcoThreadLookupContext, \d+, \(oldPtr, oldSize, align, newSize\) => exports\d+\.\w+\(oldPtr, oldSize, align, newSize\) >>> 0, !0\);$/gm;

const COPY = "__polyrouteCopyFieldEntries";

// Copies one list, writing what jco writes in the order it writes it, or
// returns false, before any realloc, for a list it can't copy byte for byte.
const COPY_SOURCE = `function ${COPY}(entries, retptr, memory, realloc, RuntimeError) {
\tif (!Array.isArray(entries) || !(memory.buffer instanceof ArrayBuffer)) return false;
\tconst count = entries.length;
\tfor (let i = 0; i < count; i++) {
\t\tconst entry = entries[i];
\t\tif (!Array.isArray(entry) || typeof entry[0] !== "string" || !(entry[1] instanceof Uint8Array)) return false;
\t\tconst name = entry[0];
\t\tfor (let j = 0; j < name.length; j++) if (name.charCodeAt(j) > 127) return false;
\t}
\tconst list = realloc(0, 0, 4, count * 16) >>> 0;
\tif (list % 4 != 0) throw new RuntimeError("realloc return: result not aligned");
\tlet heap = new Uint8Array(memory.buffer);
\tif (count > Math.floor((heap.length - list) / 16)) throw new RuntimeError("realloc return: beyond end of memory");
\tif (count > 16777215) throw new RuntimeError("wasm trap: out of bounds memory access");
\tfor (let i = 0; i < count; i++) {
\t\tconst base = list + i * 16;
\t\tconst name = entries[i][0];
\t\tconst value = entries[i][1];
\t\tconst nameLength = name.length;
\t\tlet namePtr = 1;
\t\tif (nameLength !== 0) {
\t\t\tnamePtr = realloc(0, 0, 1, nameLength);
\t\t\t// Growing the memory detaches the old buffer, which leaves a view on it empty.
\t\t\tif (heap.length === 0) heap = new Uint8Array(memory.buffer);
\t\t\t// jco writes a name through a view of exactly its bytes, so a bad pointer gets that view's error.
\t\t\tif (namePtr > heap.length || nameLength > heap.length - namePtr) new Uint8Array(memory.buffer, namePtr, nameLength);
\t\t\tfor (let j = 0; j < nameLength; j++) heap[namePtr + j] = name.charCodeAt(j);
\t\t}
\t\t__polyroutePutUint32(heap, base + 4, nameLength);
\t\t__polyroutePutUint32(heap, base, namePtr);
\t\tconst valueLength = value.byteLength;
\t\tconst valuePtr = realloc(0, 0, 1, valueLength) >>> 0;
\t\tif (heap.length === 0) heap = new Uint8Array(memory.buffer);
\t\tif (valueLength > heap.length - valuePtr) throw new RuntimeError("realloc return: beyond end of memory");
\t\theap.set(value, valuePtr);
\t\t__polyroutePutUint32(heap, base + 12, valueLength);
\t\t__polyroutePutUint32(heap, base + 8, valuePtr);
\t}
\tif (retptr > heap.length - 8) throw new RangeError("Offset is outside the bounds of the DataView");
\t__polyroutePutUint32(heap, retptr + 4, count);
\t__polyroutePutUint32(heap, retptr, list);
\treturn true;
}`;

// Writes a little-endian u32, as jco's `setUint32(offset, value, true)` does.
const PUT_UINT32 = `function __polyroutePutUint32(heap, offset, value) {
\theap[offset] = value;
\theap[offset + 1] = value >>> 8;
\theap[offset + 2] = value >>> 16;
\theap[offset + 3] = value >>> 24;
}`;

export interface FieldEntriesRewrite {
  bindings: string;
  /** Lowerings that now copy the list in one pass. */
  rewritten: number;
  /** Lowerings of jco's shape in the bindings. */
  lowered: number;
}

export function copyFieldEntriesInOnePass(bindings: string): FieldEntriesRewrite {
  const lowered = [...bindings.matchAll(LOWERING)].length;
  const unchanged = { bindings, rewritten: 0, lowered };
  if (lowered === 0 || bindings.includes(COPY)) return unchanged;

  // The copy relies on the realloc returning an unsigned number, so every
  // assignment to it must be jco's.
  const guarded = new Map<string, number>();
  for (const [, name] of bindings.matchAll(REALLOC_ASSIGNMENT)) {
    guarded.set(name!, (guarded.get(name!) ?? 0) + 1);
  }
  const isGuarded = (realloc: string) =>
    guarded.has(realloc) &&
    count(bindings, new RegExp(`\\b${realloc} =(?!=)`, "g")) === guarded.get(realloc);

  let rewritten = 0;
  const out = bindings.replace(LOWERING, (block, ...args: unknown[]) => {
    const { i: indent, source, retptr, realloc, memory } = args.at(-1) as Record<string, string>;
    if (!isGuarded(realloc!)) return block;
    rewritten++;
    return `${indent}if (!${COPY}(${source}, ${retptr} >>> 0, ${memory}, ${realloc}, WebAssemblyRuntimeError)) {\n${block}${indent}}\n`;
  });
  if (rewritten === 0) return unchanged;
  return { bindings: `${out}\n${COPY_SOURCE}\n${PUT_UINT32}\n`, rewritten, lowered };
}

function count(source: string, pattern: RegExp): number {
  return [...source.matchAll(pattern)].length;
}

// Escapes the template and turns each placeholder into a named group the first
// time it appears and a backreference after that.
function templateToRegExp(template: string): RegExp {
  const seen = new Set<string>();
  let pattern = "";
  let last = 0;
  for (const match of template.matchAll(/\{(\w+)\}/g)) {
    pattern += escape(template.slice(last, match.index));
    const key = match[1]!;
    if (seen.has(key)) pattern += `\\k<${key}>`;
    else {
      seen.add(key);
      pattern += `(?<${key}>${PLACEHOLDERS[key]})`;
    }
    last = match.index + match[0].length;
  }
  pattern += escape(template.slice(last));
  return new RegExp(`^${pattern}`, "gm");
}

function escape(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
