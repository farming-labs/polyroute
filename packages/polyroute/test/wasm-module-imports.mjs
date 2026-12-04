// Preloaded into a route process to stand in for Cloudflare Workers: a
// `<file>.wasm?module` import is a precompiled `WebAssembly.Module`, as Wrangler
// and Pages load it, and compiling WebAssembly from bytes throws, as it does in
// workerd.
import { registerHooks } from "node:module";
import { fileURLToPath } from "node:url";

// The loader below compiles with the real constructor, as Cloudflare does on
// upload; everything else gets the refusing one.
const NativeModule = WebAssembly.Module;
const NATIVE_MODULE = Symbol.for("polyroute.test.nativeWebAssemblyModule");
globalThis[NATIVE_MODULE] = NativeModule;

registerHooks({
  load(url, context, nextLoad) {
    if (!url.startsWith("file:") || !url.endsWith(".wasm?module")) return nextLoad(url, context);
    const file = fileURLToPath(url.slice(0, -"?module".length));
    return {
      format: "module",
      shortCircuit: true,
      source: `import { readFileSync } from "node:fs";\nexport default new globalThis[Symbol.for("polyroute.test.nativeWebAssemblyModule")](readFileSync(${JSON.stringify(file)}));\n`,
    };
  },
});

// Node itself compiles WebAssembly, such as Node 22's `fetch` compiling its
// HTTP parser the first time it's needed, so only calls from code outside Node
// are refused: the stack's third line is the frame that called the stub.
function calledByNode() {
  const caller = new Error().stack?.split("\n")[3] ?? "";
  return /\(node:|at node:/.test(caller);
}

const disallowed = () =>
  new WebAssembly.CompileError("Wasm code generation disallowed by embedder");
const refuse = () => Promise.reject(disallowed());

// `new WebAssembly.Module(bytes)` compiles synchronously, and workerd refuses
// it too. A proxy keeps `instanceof WebAssembly.Module` working for modules the
// loader made.
WebAssembly.Module = new Proxy(NativeModule, {
  construct(target, args, newTarget) {
    if (!calledByNode()) throw disallowed();
    return Reflect.construct(target, args, newTarget);
  },
});
for (const name of ["compile", "compileStreaming"]) {
  const original = WebAssembly[name];
  WebAssembly[name] = function (...args) {
    return calledByNode() ? original.apply(this, args) : refuse();
  };
}
// `WebAssembly.instantiate` compiles bytes too; a module it is handed is fine.
const instantiate = WebAssembly.instantiate;
WebAssembly.instantiate = function (source, imports) {
  return source instanceof WebAssembly.Module || calledByNode()
    ? instantiate.call(this, source, imports)
    : refuse();
};
