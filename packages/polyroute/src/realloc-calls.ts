// When jco lowers a string or list into a guest, it calls the guest's
// `cabi_realloc` through a wrapper that bars the guest from calling imports and
// gives it fresh thread storage for the duration of the call. Each call looks up
// the component's async state, copies the current-task register, and looks the
// guest's thread up in that state's table. A request header costs two calls, so
// a browser request makes over thirty of these lookups before the route runs.
//
// This rewrite gives each realloc one wrapper per instance that does the same
// thing but looks the thread up again only when the register changes. jco never
// edits a register in place: it installs a new object for each task and puts the
// previous one back afterwards, so the same object means the same task and
// thread. A wrapper that found no thread looks again on the next call.
//
// The patterns match jco 0.24's output exactly. A route whose code doesn't match
// keeps jco's wrappers, and the test suite asserts no wrapper is left in the
// fixture bundle, so a jco release that changes its output fails CI.

const WRAPPER =
  /\(\(\.\.\.args\) => \{\n(\t*)let state = getOrCreateAsyncState\(_jcoComponentStateLookupContext, (\d+)\);\n\1let previousMayLeave = state\.mayLeave;\n\1let meta = _getGlobalCurrentThreadMeta\(CURRENT_TASK_META, (\d+)\);\n\1let thread = meta && getCurrentThread\(_jcoThreadLookupContext, meta\.componentIdx, meta\.threadID, meta\.taskID\)\?\.thread;\n\1let previousStorage = thread\?\.storage;\n\1thread && \(thread\.storage = \[0, 0\]\);\n\1state\.mayLeave = !1;\n\1let restore = \(\) => \{\n\1\tstate\.mayLeave = previousMayLeave;\n\1\tthread && \(thread\.storage = previousStorage\);\n\1\};\n\1let result;\n\1try \{\n\1\tresult = (realloc\d+)\(\.\.\.args\);\n\1\} catch \(err\) \{\n\1\trestore\(\);\n\1\tthrow err;\n\1\}\n\1if \(result && typeof result\.then == "function"\) return Promise\.resolve\(result\)\.finally\(restore\);\n\1restore\(\);\n\1return result;\n\t*\}\)/g;

// Any wrapper at all, matched or not.
const ANY_WRAPPER = /\(\(\.\.\.args\) => \{\n\t*let state = getOrCreateAsyncState\(/g;

// The register read the wrappers make. The rewrite reads the register itself.
const TASK_META_READ = [
  "const __jcoEmbeddedRuntime$getCurrentTaskMeta = (registers, componentIdx) => {",
  "\tlet value = componentIdx == null ? registers.current : registers[componentIdx];",
  "\treturn value == null ? void 0 : { ...value };",
  "};",
].join("\n");
const TASK_META_ALIAS =
  "const _getGlobalCurrentThreadMeta = __jcoEmbeddedRuntime$getCurrentTaskMeta;";

// A component's async state is created once and never replaced.
const ASYNC_STATE_WRITE = /\basyncState\.(?:set|delete|clear)\(/g;
const ASYNC_STATE_CREATE = "asyncState.set(componentIdx, newState);";

// A realloc that returns a number, never a promise.
const REALLOC_ASSIGNMENT =
  /^\t*(realloc\d+) = \(oldPtr, oldSize, align, newSize\) => exports\d+\.\w+\(oldPtr, oldSize, align, newSize\) >>> 0;$/gm;
const REALLOC_DECLARATION = /^(\t*)let (realloc\d+);$/gm;

export interface ReallocCallRewrite {
  bindings: string;
  /** Calls that now share a per-instance wrapper. */
  rewritten: number;
  /** Wrapped realloc calls in jco's bindings. */
  wrapped: number;
}

export function cacheReallocThreadLookup(bindings: string): ReallocCallRewrite {
  const wrapped = count(bindings, ANY_WRAPPER);
  const unchanged = { bindings, rewritten: 0, wrapped };
  if (
    wrapped === 0 ||
    !bindings.includes(TASK_META_READ) ||
    !bindings.includes(TASK_META_ALIAS) ||
    count(bindings, ASYNC_STATE_WRITE) !== 1 ||
    !bindings.includes(ASYNC_STATE_CREATE)
  ) {
    return unchanged;
  }

  const numeric = new Set([...bindings.matchAll(REALLOC_ASSIGNMENT)].map(([, name]) => name!));
  const declarations = new Map<string, string | null>();
  for (const [, indent, name] of bindings.matchAll(REALLOC_DECLARATION)) {
    // Each realloc has to be declared once, in the scope its wrappers run in.
    declarations.set(name!, declarations.has(name!) ? null : indent!);
  }

  const helpers = new Map<string, Map<string, string>>();
  let rewritten = 0;
  let out = bindings.replace(
    WRAPPER,
    (whole, _indent: string, stateIdx: string, metaIdx: string, realloc: string) => {
      const indent = declarations.get(realloc);
      if (!numeric.has(realloc) || indent == null) return whole;
      const name = `__polyroute${realloc[0]!.toUpperCase()}${realloc.slice(1)}_${stateIdx}_${metaIdx}`;
      let forRealloc = helpers.get(realloc);
      if (forRealloc === undefined) helpers.set(realloc, (forRealloc = new Map()));
      forRealloc.set(name, wrapperSource(name, indent, realloc, stateIdx, metaIdx));
      rewritten++;
      return name;
    },
  );
  if (rewritten === 0) return unchanged;

  out = out.replace(REALLOC_DECLARATION, (whole, _indent: string, name: string) => {
    const forRealloc = helpers.get(name);
    return forRealloc === undefined ? whole : `${whole}\n${[...forRealloc.values()].join("\n")}`;
  });
  return { bindings: out, rewritten, wrapped };
}

function wrapperSource(
  name: string,
  indent: string,
  realloc: string,
  stateIdx: string,
  metaIdx: string,
): string {
  return [
    `const ${name} = (() => {`,
    "\tlet state;",
    "\tlet register;",
    "\tlet thread;",
    "\treturn (oldPtr, oldSize, align, newSize) => {",
    `\t\tstate ??= getOrCreateAsyncState(_jcoComponentStateLookupContext, ${stateIdx});`,
    `\t\tconst current = CURRENT_TASK_META[${metaIdx}];`,
    "\t\tif (current !== register || thread === undefined) {",
    "\t\t\tregister = current;",
    "\t\t\tthread = current == null ? undefined : getCurrentThread(_jcoThreadLookupContext, current.componentIdx, current.threadID, current.taskID)?.thread;",
    "\t\t}",
    "\t\tconst previousMayLeave = state.mayLeave;",
    "\t\tconst previousStorage = thread?.storage;",
    "\t\tif (thread !== undefined) thread.storage = [0, 0];",
    "\t\tstate.mayLeave = false;",
    "\t\ttry {",
    `\t\t\treturn ${realloc}(oldPtr, oldSize, align, newSize);`,
    "\t\t} finally {",
    "\t\t\tstate.mayLeave = previousMayLeave;",
    "\t\t\tif (thread !== undefined) thread.storage = previousStorage;",
    "\t\t}",
    "\t};",
    "})();",
  ]
    .map((line) => indent + line)
    .join("\n");
}

function count(source: string, pattern: RegExp): number {
  return [...source.matchAll(pattern)].length;
}
