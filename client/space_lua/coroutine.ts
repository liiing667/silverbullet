import {
  EMPTY_CTX,
  isILuaFunction,
  LuaBuiltinFunction,
  LuaMultiRes,
  LuaRuntimeError,
  type LuaStackFrame,
  LuaTable,
  type LuaValue,
  luaCall,
  luaCloseFromMark,
  luaEnsureCloseStack,
  luaTypeOf,
} from "./runtime.ts";
import { isPromise } from "./rp.ts";
import { LuaBudgetStopped } from "./budget.ts";

/**
 * Coroutines for Space Lua.
 *
 * The interpreter is an async tree-walker: every call can return a Promise
 * and every `await` keeps the whole Lua call stack (closures, locals,
 * multi-results) alive on the JavaScript stack. A coroutine therefore does
 * not need to capture or rewrite the stack. It only needs promises that stay
 * pending until `resume` is called again:
 *
 * - `coroutine.yield` returns a pending promise. Every interpreter frame
 *   above it (Lua functions, loops, query machinery, native syscalls) simply
 *   awaits it, so the Lua stack freezes exactly where the yield happened.
 * - `resume` resolves that promise with the values handed to it and the
 *   frozen stack continues. A later yield parks on a new pending promise,
 *   which the next `resume` settles in turn.
 *
 * All runtime state (which coroutine is running, its status, the gate it is
 * parked on) is carried on the Lua stack frame's thread state, so it flows
 * through nested calls, `pcall`, metatables and native functions without
 * extra plumbing.
 */

export type LuaCoroutineStatus = "suspended" | "running" | "normal" | "dead";

type PendingStep = {
  // Resolved to resume the parked computation with values, rejected to raise
  // an error inside it. Stays pending while the coroutine is suspended.
  promise: Promise<LuaValue>;
  resolve: (value: LuaValue) => void;
  reject: (error: unknown) => void;
};

type ResumeEvent =
  | { type: "yield" }
  | { type: "finish"; value: LuaValue }
  | { type: "error"; error: unknown };

function makePendingStep(): PendingStep {
  // The executor runs synchronously, so both handles are captured before
  // anything can await the promise.
  let resolve!: (value: LuaValue) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<LuaValue>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function luaErrorMessage(e: any): string {
  return e instanceof LuaRuntimeError ? e.message : (e?.message ?? String(e));
}

function flattenResults(value: LuaValue): LuaValue[] {
  if (value === undefined) {
    // A function that returns no values at all, not even nil.
    return [];
  }
  return value instanceof LuaMultiRes ? value.flatten().values : [value];
}

// Multiple resume values must arrive at the yield as multiple results; a
// single value stays a single result.
function packResumeValues(values: LuaValue[]): LuaValue {
  if (values.length === 0) {
    return null;
  }
  if (values.length === 1) {
    return values[0];
  }
  return new LuaMultiRes(values);
}

let nextCoroutineId = 1;

/**
 * A Lua coroutine value (`thread` type). Holds the body function and the
 * suspension bookkeeping shared with the `coroutine.*` builtins.
 */
export class LuaCoroutine {
  status: LuaCoroutineStatus = "suspended";
  /** Promise the body is parked on while suspended; null while running. */
  gate: PendingStep | null = null;
  /** Settled when the body next yields, returns or raises. */
  notify: PendingStep | null = null;
  /** Arguments handed to the most recent `coroutine.yield`. */
  yieldValues: LuaValue[] = [];
  /** Mark in the shared close stack taken when the body first starts. */
  closeMark: number | null = null;
  /** Error raised while closing variables still owned by the coroutine. */
  closeError: unknown | null = null;
  readonly id: number;

  constructor(public readonly fn: LuaValue) {
    this.id = nextCoroutineId++;
  }

  asString(): string {
    return `thread: 0x${this.id.toString(16)}`;
  }

  toString(): string {
    return this.asString();
  }
}

// Carried on a Lua thread state: the coroutine currently running on it and
// the not-yet-started main thread identity for `coroutine.running()`.
export type CoroutineRuntime = {
  current: LuaCoroutine | null;
  mainThread: LuaCoroutine;
};

function runtimeOf(sf: LuaStackFrame): CoroutineRuntime {
  const state = sf.threadState;
  let rt = state.coroutine;
  if (!rt) {
    // The main thread is never driven through the builtins; it only gives
    // `coroutine.running()` a stable identity outside any coroutine.
    const mainThread = new LuaCoroutine(null);
    mainThread.status = "running";
    rt = { current: null, mainThread };
    state.coroutine = rt;
  }
  return rt;
}

/**
 * Drives one coroutine body to its final return or error. Yields do not
 * settle this function: the body parks on its gate and resumes inside the
 * same call chain when the gate is settled by a later `resume`.
 */
async function runBody(
  co: LuaCoroutine,
  sf: LuaStackFrame,
  initialArgs: LuaValue[],
): Promise<void> {
  try {
    const r = luaCall(co.fn, initialArgs, sf.astCtx ?? EMPTY_CTX, sf);
    const resolved = isPromise(r) ? await r : r;
    co.status = "dead";
    co.gate = null;
    await runCoroutineClose(co, sf, null);
    co.notify!.resolve({ type: "finish", value: resolved });
  } catch (e: any) {
    co.status = "dead";
    co.gate = null;
    if (!(e instanceof LuaBudgetStopped)) {
      await runCoroutineClose(co, sf, luaErrorMessage(e));
    }
    co.notify!.resolve({ type: "error", error: e });
  }
}

// Block-level `__close` variables unwind through the interpreter while the
// error propagates; this only closes entries still sitting on the shared
// stack at the coroutine boundary (LIFO, down to the start mark).
async function runCoroutineClose(
  co: LuaCoroutine,
  sf: LuaStackFrame,
  errObj: LuaValue | null,
): Promise<void> {
  if (co.closeMark === null) {
    return;
  }
  const mark = co.closeMark;
  co.closeMark = null;
  try {
    const r = luaCloseFromMark(sf, mark, errObj);
    if (isPromise(r)) {
      await r;
    }
  } catch (e) {
    co.closeError = e;
  }
}

/** Builtin implementation of `coroutine.yield(...)`. */
function yieldBuiltin(sf: LuaStackFrame, args: LuaValue[]): Promise<LuaValue> {
  const rt = runtimeOf(sf);
  const co = rt.current;
  if (!co) {
    throw new LuaRuntimeError("attempt to yield from outside a coroutine", sf);
  }
  const gate = makePendingStep();
  co.gate = gate;
  co.yieldValues = args.flatMap((a) => flattenResults(a));
  co.status = "suspended";
  // Wake the awaiting `resume`; the body itself stays parked on `gate`.
  co.notify!.resolve({ type: "yield" });
  return gate.promise;
}

/**
 * Core `coroutine.resume` semantics. `injectError` is used by
 * `coroutine.close` to unwind a suspended coroutine with an error.
 */
async function resumeCoroutine(
  co: LuaCoroutine,
  sf: LuaStackFrame,
  values: LuaValue[],
  injectError?: unknown,
): Promise<LuaMultiRes> {
  if (co.status === "dead") {
    return new LuaMultiRes([false, "cannot resume a dead coroutine"]);
  }
  if (co.status === "running" || co.status === "normal") {
    return new LuaMultiRes([false, `cannot resume a ${co.status} coroutine`]);
  }

  const rt = runtimeOf(sf);
  const outer = rt.current;
  if (outer) {
    outer.status = "normal";
  }

  co.status = "running";
  rt.current = co;

  const notify = makePendingStep();
  co.notify = notify;

  if (co.gate === null) {
    // First resume: take a close-stack mark and start the body.
    co.closeMark = luaEnsureCloseStack(sf).length;
    co.gate = makePendingStep();
    // `runBody` runs synchronously up to its first await or yield, so the
    // running state above must already be in place for `yield` to see it.
    void runBody(co, sf, values);
  } else {
    // Suspended at a yield: settle the gate the body is parked on.
    const gate = co.gate;
    co.gate = null;
    if (injectError !== undefined) {
      gate.reject(injectError);
    } else {
      gate.resolve(packResumeValues(values));
    }
  }

  try {
    const event = (await notify.promise) as ResumeEvent;
    if (event.type === "yield") {
      return new LuaMultiRes([true, ...co.yieldValues]);
    }
    if (event.type === "finish") {
      return new LuaMultiRes([true, ...flattenResults(event.value)]);
    }
    if (event.error instanceof LuaBudgetStopped) {
      throw event.error;
    }
    return new LuaMultiRes([false, luaErrorMessage(event.error)]);
  } finally {
    rt.current = outer;
    if (outer) {
      outer.status = "running";
    }
  }
}

export { resumeCoroutine };

async function createCoroutine(
  fn: LuaValue,
  sf: LuaStackFrame,
): Promise<LuaCoroutine> {
  if (!isILuaFunction(fn) && typeof fn !== "function") {
    throw new LuaRuntimeError(
      `bad argument #1 to 'create' (function expected, got ${await luaTypeOf(
        fn,
      )})`,
      sf,
    );
  }
  return new LuaCoroutine(fn);
}

/** Builds the global `coroutine` table. */
export function coroutineApi(): LuaTable {
  const create = new LuaBuiltinFunction({
    callback: (sf, fn) => createCoroutine(fn, sf),
    description:
      "Creates a coroutine (a thread value) whose body is `fn`. The body does not run until `coroutine.resume` is called.",
    signatures: ["coroutine.create(fn): thread"],
    parameters: [{ name: "fn", type: "function" }],
    returns: [{ type: "thread", description: "A new suspended coroutine." }],
    examples: [
      {
        code: "local co = coroutine.create(function(x) coroutine.yield(x) end)",
      },
    ],
  });

  const resume = new LuaBuiltinFunction({
    callback: async (sf, co: LuaCoroutine, ...args) => {
      if (!(co instanceof LuaCoroutine)) {
        throw new LuaRuntimeError(
          `bad argument #1 to 'resume' (coroutine expected, got ${await luaTypeOf(
            co,
          )})`,
          sf,
        );
      }
      return resumeCoroutine(co, sf, args);
    },
    description:
      "Starts or continues a coroutine. Returns `true` plus the yielded/returned values, or `false` plus an error message if the body raised.",
    signatures: ["coroutine.resume(co, ...): boolean, ..."],
    parameters: [
      { name: "co", type: "thread" },
      {
        name: "...",
        description: "Values sent to the body's entry or yield.",
      },
    ],
    returns: [
      { type: "boolean", description: "`true` while the coroutine is alive." },
      { description: "Yielded/returned values, or an error message." },
    ],
    examples: [{ code: "local ok, value = coroutine.resume(co, 1)" }],
  });

  const yieldFn = new LuaBuiltinFunction({
    callback: (sf, ...args) => yieldBuiltin(sf, args),
    description:
      "Pauses the running coroutine and hands its arguments to the caller of `resume`. Values given to the next resume become this call's results. Only callable inside a coroutine.",
    signatures: ["coroutine.yield(...): ..."],
    parameters: [
      { name: "...", description: "Values yielded to the resumer." },
    ],
    returns: [{ description: "Values passed to the next `coroutine.resume`." }],
    examples: [{ code: "coroutine.yield(row)" }],
  });

  const status = new LuaBuiltinFunction({
    callback: (sf, co: LuaCoroutine) => {
      if (!(co instanceof LuaCoroutine)) {
        throw new LuaRuntimeError(
          "bad argument #1 to 'status' (coroutine expected)",
          sf,
        );
      }
      return co.status;
    },
    description:
      "Returns the coroutine status: `suspended`, `running`, `normal` or `dead`.",
    signatures: ["coroutine.status(co): string"],
    parameters: [{ name: "co", type: "thread" }],
    returns: [{ type: "string" }],
  });

  const running = new LuaBuiltinFunction({
    callback: (sf) => {
      const rt = runtimeOf(sf);
      if (!rt.current) {
        // Outside any coroutine: the main thread and a falsey flag, like Lua.
        return new LuaMultiRes([rt.mainThread, false]);
      }
      return new LuaMultiRes([rt.current, true]);
    },
    description:
      "Returns the running coroutine and `true`, or the main thread and `false` when called outside one.",
    signatures: ["coroutine.running(): thread, boolean"],
    returns: [{ type: "thread" }, { type: "boolean" }],
  });

  const wrap = new LuaBuiltinFunction({
    callback: async (sf, fn: LuaValue) => {
      const co = await createCoroutine(fn, sf);
      return new LuaBuiltinFunction({
        description:
          "Resumes the coroutine wrapped by `coroutine.wrap`, raising its errors.",
        callback: async (callSf, ...args) => {
          const result = await resumeCoroutine(co, callSf, args);
          const values = result.flatten().values;
          if (!values[0]) {
            throw new LuaRuntimeError(values[1] ?? "coroutine error", callSf);
          }
          return new LuaMultiRes(values.slice(1));
        },
      });
    },
    description:
      "Creates a coroutine and returns a function that resumes it. Errors from the body are raised instead of returned.",
    signatures: ["coroutine.wrap(fn): (...): ..."],
    parameters: [{ name: "fn", type: "function" }],
    returns: [
      {
        type: "function",
        description: "Each call resumes the wrapped coroutine.",
      },
    ],
  });

  const close = new LuaBuiltinFunction({
    callback: async (sf, co: LuaCoroutine) => {
      if (!(co instanceof LuaCoroutine)) {
        throw new LuaRuntimeError(
          "bad argument #1 to 'close' (coroutine expected)",
          sf,
        );
      }
      if (co.status === "dead") {
        return true;
      }
      if (co.status === "running" || co.status === "normal") {
        throw new LuaRuntimeError(`cannot close a ${co.status} coroutine`, sf);
      }
      const result = await resumeCoroutine(
        co,
        sf,
        [],
        new LuaRuntimeError("cannot close a suspended coroutine", sf),
      );
      const values = result.flatten().values;
      if (values[0]) {
        return true;
      }
      if (co.closeError) {
        throw co.closeError;
      }
      throw new LuaRuntimeError(values[1] ?? "coroutine error", sf);
    },
    description:
      "Closes a suspended coroutine by unwinding it with an error, running its to-be-closed variables. Returns `true` for a dead coroutine and raises the body's error otherwise.",
    signatures: ["coroutine.close(co): true"],
    parameters: [{ name: "co", type: "thread" }],
    returns: [{ type: "boolean" }],
  });

  const isyieldable = new LuaBuiltinFunction({
    callback: () => false,
    description:
      "Returns whether the running coroutine can yield. Space Lua coroutines yield explicitly, so the main thread reports `false`.",
    signatures: ["coroutine.isyieldable(): boolean"],
    returns: [{ type: "boolean" }],
  });

  return new LuaTable({
    create,
    resume,
    yield: yieldFn,
    status,
    running,
    wrap,
    close,
    isyieldable,
  });
}
