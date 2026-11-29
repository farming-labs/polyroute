// A route reads its request headers through `fields.entries`, which returns a
// list of name and value pairs. jco 0.24 copies that list into the guest one
// header at a time: each name goes through its general UTF-8 encoder, each
// value through a pair of new views on the guest's memory, and every call to
// the guest's `cabi_realloc` sets and restores `mayLeave` and the thread's
// storage on its own. A browser request has about fifteen headers, so that is
// thirty such calls before the route runs.
//
// This rewrite gives each instance a function that copies the whole list in
// one pass. It sets `mayLeave` and the thread's storage once for the list, as
// the realloc wrapper does for one call, and gives the guest fresh storage
// before each realloc. Header names are ASCII, so it writes their bytes
// directly, and it copies each value with one `set`. It asks for memory in the
// same order and with the same sizes as jco, so the guest's heap ends up the
// same.
//
// It only takes lists it knows how to copy exactly: an array of
// `[string, Uint8Array]` pairs with ASCII names, in a memory that isn't shared.
// Anything else falls back to jco's code, which stays in place after the call.
//
// The patterns match jco 0.24's output after `cacheReallocThreadLookup` has
// run. Code that doesn't match keeps jco's loop, and the build test asserts
// that every `fields.entries` call in the fixture bundle goes through the
// rewrite, so a jco release that changes its output fails CI.

// jco's lowering of a `list<tuple<string, list<u8>>>` result into the return
// area. The placeholders stand for the names jco numbers per function.
const TEMPLATE = [
  "{i}var vec{n} = {source};",
  "{i}var len{n} = vec{n}.length;",
  "{i}var result{n} = {wrapper}(0, 0, 4, len{n} * 16);",
  "{i}result{n} >>>= 0;",
  '{i}if (result{n} % 4 != 0) throw new WebAssemblyRuntimeError("realloc return: result not aligned");',
  '{i}if (result{n} > {memory}.buffer.byteLength || len{n} > Math.floor(({memory}.buffer.byteLength - result{n}) / 16)) throw new WebAssemblyRuntimeError("realloc return: beyond end of memory");',
  '{i}if (result{n} < 0 || len{n} < 0 || len{n} > 16777215 || result{n} > {memory}.buffer.byteLength || len{n} > Math.floor(({memory}.buffer.byteLength - result{n}) / 16)) throw new WebAssemblyRuntimeError("wasm trap: out of bounds memory access");',
  "{i}for (let i = 0; i < vec{n}.length; i++) {",
  "{i}\tlet e = vec{n}[i];",
  "{i}\tlet base = result{n} + i * 16;",
  "{i}\tvar [tuple{t}_0, tuple{t}_1] = e;",
  "{i}\tvar encodeRes = _utf8AllocateAndEncode(TEXT_ENCODER_UTF8, tuple{t}_0, {wrapper}, {memory});",
  "{i}\tvar ptr{a} = encodeRes.ptr;",
  "{i}\tvar len{a} = encodeRes.len;",
  "{i}\tdataView(_jcoDataViewCacheContext, {memory}).setUint32(base + 4, len{a}, !0);",
  "{i}\tdataView(_jcoDataViewCacheContext, {memory}).setUint32(base + 0, ptr{a}, !0);",
  "{i}\tvar val{b} = tuple{t}_1;",
  "{i}\tvar len{b} = Array.isArray(val{b}) ? val{b}.length : val{b}.byteLength;",
  "{i}\tvar ptr{b} = {wrapper}(0, 0, 1, len{b} * 1);",
  "{i}\tptr{b} >>>= 0;",
  '{i}\tif (ptr{b} % 1 != 0) throw new WebAssemblyRuntimeError("realloc return: result not aligned");',
  '{i}\tif (ptr{b} > {memory}.buffer.byteLength || len{b} > Math.floor(({memory}.buffer.byteLength - ptr{b}) / 1)) throw new WebAssemblyRuntimeError("realloc return: beyond end of memory");',
  "{i}\tlet valData{b};",
  "{i}\tlet valLenBytes{b} = len{b} * 1;",
  "{i}\tif (Array.isArray(val{b})) {",
  "{i}\t\tlet offset = 0;",
  "{i}\t\tlet dv{b} = new DataView({memory}.buffer);",
  "{i}\t\tfor (let v of val{b}) {",
  '{i}\t\t\t_requireValidNumericPrimitive.bind(null, "u8")(v);',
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
  wrapper: "__polyrouteRealloc\\d+_\\d+_\\d+",
  memory: "memory\\d+",
};

const LOWERING = templateToRegExp(TEMPLATE);

// The realloc wrapper `cacheReallocThreadLookup` names after its realloc and the
// indices it reads the async state and the task register with.
const WRAPPER_NAME = /^__polyrouteRealloc(\d+)_(\d+)_(\d+)$/;
const DECLARATION = /^(\t*)let (realloc\d+|memory\d+);$/gm;

// Copies one list, writing what jco writes in the order it writes it. The
// per-instance function below calls it with the guest's realloc, and has
// already set `mayLeave` to false.
const WRITE_ENTRIES = `function __polyrouteWriteFieldEntries(entries, retptr, memory, realloc, thread, RuntimeError) {
\tconst count = entries.length;
\tif (thread !== undefined) thread.storage = [0, 0];
\tconst list = realloc(0, 0, 4, count * 16);
\tif (list % 4 != 0) throw new RuntimeError("realloc return: result not aligned");
\tlet heap = new Uint8Array(memory.buffer);
\tif (list > heap.length || count > Math.floor((heap.length - list) / 16)) throw new RuntimeError("realloc return: beyond end of memory");
\tif (count > 16777215) throw new RuntimeError("wasm trap: out of bounds memory access");
\tfor (let i = 0; i < count; i++) {
\t\tconst base = list + i * 16;
\t\tconst name = entries[i][0];
\t\tconst value = entries[i][1];
\t\tconst nameLength = name.length;
\t\tlet namePtr = 1;
\t\tif (nameLength !== 0) {
\t\t\tif (thread !== undefined) thread.storage = [0, 0];
\t\t\tnamePtr = realloc(0, 0, 1, nameLength);
\t\t\t// Growing the memory detaches the old buffer, which leaves a view on it empty.
\t\t\tif (heap.length === 0) heap = new Uint8Array(memory.buffer);
\t\t\t// jco writes a name through a view of exactly its bytes, so a bad pointer gets that view's error.
\t\t\tif (namePtr > heap.length || nameLength > heap.length - namePtr) {
\t\t\t\tnew Uint8Array(memory.buffer, namePtr, nameLength);
\t\t\t\tthrow new RuntimeError("realloc return: beyond end of memory");
\t\t\t}
\t\t\tfor (let j = 0; j < nameLength; j++) heap[namePtr + j] = name.charCodeAt(j);
\t\t}
\t\t__polyroutePutUint32(heap, base + 4, nameLength);
\t\t__polyroutePutUint32(heap, base, namePtr);
\t\tconst valueLength = value.length;
\t\tif (thread !== undefined) thread.storage = [0, 0];
\t\tconst valuePtr = realloc(0, 0, 1, valueLength);
\t\tif (heap.length === 0) heap = new Uint8Array(memory.buffer);
\t\tif (valuePtr > heap.length || valueLength > heap.length - valuePtr) throw new RuntimeError("realloc return: beyond end of memory");
\t\theap.set(value, valuePtr);
\t\t__polyroutePutUint32(heap, base + 12, valueLength);
\t\t__polyroutePutUint32(heap, base + 8, valuePtr);
\t}
\tif (retptr > heap.length - 8) throw new RangeError("Offset is outside the bounds of the DataView");
\t__polyroutePutUint32(heap, retptr + 4, count);
\t__polyroutePutUint32(heap, retptr, list);
}`;

// Writes a little-endian u32, as jco's `setUint32(offset, value, true)` does.
const PUT_UINT32 = `function __polyroutePutUint32(heap, offset, value) {
\theap[offset] = value;
\theap[offset + 1] = value >>> 8;
\theap[offset + 2] = value >>> 16;
\theap[offset + 3] = value >>> 24;
}`;

// Whether WRITE_ENTRIES copies this list exactly as jco would.
const FITS = `function __polyrouteFieldEntriesFit(entries, memory) {
\tif (!Array.isArray(entries) || !(memory.buffer instanceof ArrayBuffer)) return false;
\tfor (let i = 0; i < entries.length; i++) {
\t\tconst entry = entries[i];
\t\tif (!Array.isArray(entry) || typeof entry[0] !== "string" || !(entry[1] instanceof Uint8Array)) return false;
\t\tconst name = entry[0];
\t\tfor (let j = 0; j < name.length; j++) if (name.charCodeAt(j) > 127) return false;
\t}
\treturn true;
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
  if (lowered === 0) return unchanged;

  const declared = new Map<string, string | null>();
  for (const [, indent, name] of bindings.matchAll(DECLARATION)) {
    declared.set(name!, declared.has(name!) ? null : indent!);
  }

  const helpers = new Map<string, Map<string, string>>();
  let rewritten = 0;
  let out = bindings.replace(LOWERING, (block, ...args: unknown[]) => {
    const groups = args.at(-1) as Record<string, string>;
    const { i: indent, source, retptr, wrapper, memory } = groups;
    const [, reallocIdx, stateIdx, metaIdx] = WRAPPER_NAME.exec(wrapper!)!;
    const realloc = `realloc${reallocIdx}`;
    const scope = declared.get(realloc);
    // The function is declared next to the realloc, so the memory must be
    // declared in that same scope.
    if (scope == null || declared.get(memory!) !== scope) return block;
    const name = `__polyrouteCopyFieldEntries${reallocIdx}_${stateIdx}_${metaIdx}`;
    let forRealloc = helpers.get(realloc);
    if (forRealloc === undefined) helpers.set(realloc, (forRealloc = new Map()));
    forRealloc.set(name, instanceSource(name, scope, stateIdx!, metaIdx!));
    rewritten++;
    return `${indent}if (!${name}(${source}, ${retptr} >>> 0, ${memory}, ${realloc}, WebAssemblyRuntimeError)) {\n${block}${indent}}\n`;
  });
  if (rewritten === 0) return unchanged;

  out = out.replace(DECLARATION, (whole, _indent: string, name: string) => {
    const forRealloc = helpers.get(name);
    return forRealloc === undefined ? whole : `${whole}\n${[...forRealloc.values()].join("\n")}`;
  });
  return { bindings: `${out}\n${FITS}\n${WRITE_ENTRIES}\n${PUT_UINT32}\n`, rewritten, lowered };
}

function instanceSource(name: string, indent: string, stateIdx: string, metaIdx: string): string {
  return [
    `const ${name} = (() => {`,
    "\tlet state;",
    "\tlet register;",
    "\tlet thread;",
    "\treturn (entries, retptr, memory, realloc, RuntimeError) => {",
    "\t\tif (!__polyrouteFieldEntriesFit(entries, memory)) return false;",
    `\t\tstate ??= getOrCreateAsyncState(_jcoComponentStateLookupContext, ${stateIdx});`,
    `\t\tconst current = CURRENT_TASK_META[${metaIdx}];`,
    "\t\tif (current !== register || thread === undefined) {",
    "\t\t\tregister = current;",
    "\t\t\tthread = current == null ? undefined : getCurrentThread(_jcoThreadLookupContext, current.componentIdx, current.threadID, current.taskID)?.thread;",
    "\t\t}",
    "\t\tconst previousMayLeave = state.mayLeave;",
    "\t\tconst previousStorage = thread?.storage;",
    "\t\tstate.mayLeave = false;",
    "\t\ttry {",
    "\t\t\t__polyrouteWriteFieldEntries(entries, retptr, memory, realloc, thread, RuntimeError);",
    "\t\t} finally {",
    "\t\t\tstate.mayLeave = previousMayLeave;",
    "\t\t\tif (thread !== undefined) thread.storage = previousStorage;",
    "\t\t}",
    "\t\treturn true;",
    "\t};",
    "})();",
  ]
    .map((line) => indent + line)
    .join("\n");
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
