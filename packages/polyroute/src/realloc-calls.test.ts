import { describe, expect, it, vi } from "vitest";
import { cacheReallocThreadLookup } from "./realloc-calls.js";

// jco 0.24's wrapper around a call to the guest's realloc, as it appears in a
// route's bindings when lowering a list result.
const jcoWrapper = [
  "((...args) => {",
  "\t\tlet state = getOrCreateAsyncState(_jcoComponentStateLookupContext, 0);",
  "\t\tlet previousMayLeave = state.mayLeave;",
  "\t\tlet meta = _getGlobalCurrentThreadMeta(CURRENT_TASK_META, 0);",
  "\t\tlet thread = meta && getCurrentThread(_jcoThreadLookupContext, meta.componentIdx, meta.threadID, meta.taskID)?.thread;",
  "\t\tlet previousStorage = thread?.storage;",
  "\t\tthread && (thread.storage = [0, 0]);",
  "\t\tstate.mayLeave = !1;",
  "\t\tlet restore = () => {",
  "\t\t\tstate.mayLeave = previousMayLeave;",
  "\t\t\tthread && (thread.storage = previousStorage);",
  "\t\t};",
  "\t\tlet result;",
  "\t\ttry {",
  "\t\t\tresult = realloc0(...args);",
  "\t\t} catch (err) {",
  "\t\t\trestore();",
  "\t\t\tthrow err;",
  "\t\t}",
  '\t\tif (result && typeof result.then == "function") return Promise.resolve(result).finally(restore);',
  "\t\trestore();",
  "\t\treturn result;",
  "\t})",
].join("\n");

// The parts of jco's runtime the wrapper depends on, and one instance with a
// call site. The `instantiate` stand-in takes what the real one keeps in scope.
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
].join("\n");

function bindings(options: { realloc?: string; runtime?: string } = {}): string {
  const realloc =
    options.realloc ??
    "realloc0 = (oldPtr, oldSize, align, newSize) => exports1.cabi_realloc(oldPtr, oldSize, align, newSize) >>> 0;";
  return [
    options.runtime ?? runtime,
    "function instantiate(exports1, CURRENT_TASK_META, getCurrentThread, _jcoComponentStateLookupContext, _jcoThreadLookupContext) {",
    "\tlet realloc0;",
    `\t${realloc}`,
    `\treturn (size) => ${jcoWrapper}(0, 0, 4, size);`,
    "}",
    "return instantiate;",
  ].join("\n");
}

interface Thread {
  storage: unknown;
}

// Runs `steps` against one instance of `source`, recording what the guest's
// realloc sees and what's left after each call.
function run(source: string, steps: Array<{ register?: object | null; throws?: boolean }>) {
  const thread: Thread = { storage: ["outer"] };
  const registers: Record<number, object | null> = {};
  const asyncState = new Map<number, { mayLeave: boolean }>();
  const seen: unknown[] = [];
  let throws = false;
  const exports1 = {
    cabi_realloc(_ptr: number, _size: number, _align: number, size: number) {
      seen.push({ mayLeave: asyncState.get(0)!.mayLeave, storage: thread.storage, size });
      if (throws) throw new Error("realloc failed");
      return 64;
    },
  };
  const getCurrentThread = vi.fn((_context: unknown, _component: number, threadID: number) =>
    threadID === 1 ? { thread } : undefined,
  );
  const instantiate = new Function(source)() as (...args: unknown[]) => (size: number) => number;
  const realloc = instantiate(exports1, registers, getCurrentThread, { asyncState }, {});
  for (const [index, step] of steps.entries()) {
    if (step.register !== undefined) registers[0] = step.register;
    throws = step.throws === true;
    let result: unknown;
    try {
      result = realloc(index + 1);
    } catch (error) {
      result = (error as Error).message;
    }
    seen.push({ result, mayLeave: asyncState.get(0)!.mayLeave, storage: thread.storage });
  }
  return { seen, lookups: getCurrentThread.mock.calls.length };
}

describe("cacheReallocThreadLookup", () => {
  it("gives each realloc one wrapper per instance", () => {
    const { bindings: out, rewritten, wrapped } = cacheReallocThreadLookup(bindings());
    expect({ rewritten, wrapped }).toEqual({ rewritten: 1, wrapped: 1 });
    expect(out).not.toContain("((...args) => {");
    expect(out).toContain("\tlet realloc0;\n\tconst __polyrouteRealloc0_0_0 = (() => {");
    expect(out).toContain("return (size) => __polyrouteRealloc0_0_0(0, 0, 4, size);");
  });

  it("does what jco's wrapper does, looking the thread up once per task", () => {
    const task = { componentIdx: 0, threadID: 1, taskID: 7 };
    const next = { componentIdx: 0, threadID: 1, taskID: 8 };
    const steps = [
      { register: task },
      {},
      { throws: true },
      {},
      { register: next },
      {},
      { register: null },
      { register: { componentIdx: 0, threadID: 2, taskID: 9 } },
      {},
      { register: task },
    ];
    const jco = run(bindings(), steps);
    const cached = run(cacheReallocThreadLookup(bindings()).bindings, steps);
    expect(cached.seen).toEqual(jco.seen);
    expect(jco.seen[0]).toEqual({ mayLeave: false, storage: [0, 0], size: 1 });
    expect(jco.seen[1]).toEqual({ result: 64, mayLeave: true, storage: ["outer"] });
    expect(jco.seen[5]).toEqual({ result: "realloc failed", mayLeave: true, storage: ["outer"] });
    expect(jco.lookups).toBe(9);
    // One per register object, and again on each call that found no thread.
    expect(cached.lookups).toBe(5);
  });

  it("leaves the bindings alone when jco's runtime isn't the one it knows", () => {
    const changedRead = runtime.replace("{ ...value }", "value");
    const deletesState = `${runtime}\nfunction forget(asyncState) { asyncState.delete(0); }`;
    const mayReturnPromise =
      "realloc0 = (oldPtr, oldSize, align, newSize) => exports1.cabi_realloc(oldPtr, oldSize, align, newSize);";
    for (const source of [
      bindings({ runtime: changedRead }),
      bindings({ runtime: deletesState }),
      bindings({ realloc: mayReturnPromise }),
    ]) {
      expect(cacheReallocThreadLookup(source)).toEqual({
        bindings: source,
        rewritten: 0,
        wrapped: 1,
      });
    }
  });

  it("leaves a wrapper it doesn't recognize", () => {
    const changed = bindings().replace("\t\tstate.mayLeave = !1;\n", "");
    expect(cacheReallocThreadLookup(changed)).toEqual({
      bindings: changed,
      rewritten: 0,
      wrapped: 1,
    });
  });
});
