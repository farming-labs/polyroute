// When a guest passes the host a `list<u8>`, such as a body chunk it writes or
// a header value it sets, jco 0.24 copies the bytes out of the guest's memory
// with `new Uint8Array(memory.buffer.slice(ptr, ptr + len))`.
// `ArrayBuffer.prototype.slice` gives every copy a new backing store outside
// V8's heap, which the garbage collector has to track, even for a few bytes.
// Slicing a view of the same bytes makes the same copy, and V8 keeps a small
// one on its own heap.
//
// This rewrite makes the copy through a view. jco checks the pointer and length
// against the memory first, on the line before, so the view can't fail, and
// the result is a new `Uint8Array` that owns exactly those bytes, as before.
// A shared memory keeps jco's copy, because a view's `slice` would give an
// unshared buffer where jco gives a shared one.
//
// The pattern matches jco 0.24's output exactly. A lift that doesn't match
// keeps jco's code, and the build test asserts that every byte list lifted in
// the fixture bundle goes through the rewrite, so a jco release that changes
// its output fails CI.

const LIFT =
  /^(\t*)if \((ptr\d+) < 0 \|\| (len\d+) < 0 \|\| \3 > 268435455 \|\| \2 > (memory\d+)\.buffer\.byteLength \|\| \3 > Math\.floor\(\(\4\.buffer\.byteLength - \2\) \/ 1\)\) throw new WebAssemblyRuntimeError\("wasm trap: out of bounds memory access"\);\n\1if \(\2 % 1 != 0\) throw TypeError\(`list pointer \[\$\{\2\}\] is not aligned to 1`\);\n\1var (result\d+) = new Uint8Array\(\4\.buffer\.slice\(\2, \2 \+ \3 \* 1\)\);$/gm;

// Any byte list jco copies out of a guest's memory, matched or not.
const ANY_LIFT = /\bnew Uint8Array\(memory\d+\.buffer\.slice\(/g;

const COPY_BYTES = `function __polyrouteCopyBytes(buffer, ptr, len) {
\treturn buffer instanceof ArrayBuffer ? new Uint8Array(buffer, ptr, len).slice() : new Uint8Array(buffer.slice(ptr, ptr + len));
}`;

export interface ByteListRewrite {
  bindings: string;
  /** Lifts that now copy through a view. */
  rewritten: number;
  /** Byte lists jco copies out of a guest's memory. */
  lifted: number;
}

export function copyByteListsThroughViews(bindings: string): ByteListRewrite {
  const lifted = [...bindings.matchAll(ANY_LIFT)].length;
  let rewritten = 0;
  const out = bindings.replace(
    LIFT,
    (block, indent: string, ptr: string, len: string, memory: string, result: string) => {
      rewritten++;
      const checks = block.slice(0, block.lastIndexOf("\n") + 1);
      return `${checks}${indent}var ${result} = __polyrouteCopyBytes(${memory}.buffer, ${ptr}, ${len});`;
    },
  );
  if (rewritten === 0) return { bindings, rewritten, lifted };
  return { bindings: `${out}\n${COPY_BYTES}\n`, rewritten, lifted };
}
