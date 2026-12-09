import {
  type CellResultRegion,
  type CellStatus,
  type CellTextEdit,
  type ContinuousCell,
  applyCellTextEdits,
  cellResultEdits,
  decodeCellValue,
  encodeCellValue,
  hashText,
  parseContinuousCells,
  serializeCellResult,
} from "./cell_regions.ts";
import { renderResultToCleanMarkdown } from "./render_lua_markdown.ts";
import { isWidgetValue } from "./fragment.ts";
import { makeLuaBudget, type LuaBudget } from "./budget.ts";
import { evalStatement } from "./eval.ts";
import type { Tracker } from "./dependencies.ts";
import type { NumericType } from "./ast.ts";
import { parseBlock } from "./parse.ts";
import { renderThread } from "./render_thread.ts";
import {
  LuaEnv,
  LuaFunction,
  type LuaStackFrame,
  LuaTable,
  type LuaValue,
  jsToLuaValue,
} from "./runtime.ts";
import { isTaggedFloat } from "./numeric.ts";

export type ContinuousCellState = {
  id: string;
  language: string;
  codeHash: string;
  status: CellStatus;
  body: string;
  error?: string;
  deps: string[];
  reads: string[];
  writes: string[];
  value?: string;
  volatile: boolean;
  /** True when the cell was loaded from a confirmed persisted result. */
  restored: boolean;
  /** True when this update evaluated the cell. */
  evaluated: boolean;
  ms: number;
};

export type ContinuousCellsResult = {
  text: string;
  cells: ContinuousCellState[];
  /** Cells whose result marker changed in `text`. */
  changed: string[];
  /** Cells evaluated in this update, in evaluation order. */
  evaluated: string[];
  ms: number;
};

export type ContinuousCellsOptions = {
  /** Space environment; syscalls and standard library live here. */
  env: LuaEnv;
  /** The page being evaluated, as `_CTX.currentPage`. */
  currentPage?: Record<string, unknown>;
  sourcePage?: string;
  /** Events reported by the host since the previous update. */
  changedEvents?: Iterable<string>;
  /** Converts a Lua value to portable Markdown. Scalars/tables have a default. */
  render?: (value: LuaValue) => Promise<string>;
  /** Reported for externally observed changes (files, tags, page variables). */
  track?: Tracker;
  /** Per-cell busy limit. */
  busyLimitMs?: number;
  /** Upper bound for each persisted result value, in bytes. */
  maxValueBytes?: number;
  /** Upper bound for each rendered body, in bytes. */
  maxResultBytes?: number;
  /** Maximum external calls made by one cell (default 2). */
  maxExternalCalls?: number;
};

type SerializedSnapshot = {
  result?: unknown;
  vars?: Record<string, unknown>;
  missing?: string[];
};

type CellRun = {
  index: number;
  cell: ContinuousCell;
  dirty: boolean;
  status: CellStatus;
  body: string;
  error?: string;
  deps: Set<string>;
  reads: Set<string>;
  writes: Set<string>;
  lastValue: LuaValue;
  hasValue: boolean;
  value?: string;
  volatile: boolean;
  restored: boolean;
  evaluated: boolean;
  done: boolean;
  evaluating: boolean;
  evaluatingPromise?: Promise<void>;
  evaluator?: LuaStackFrame;
  ms: number;
};

const DEFAULT_MAX_VALUE_BYTES = 24 * 1024;
const DEFAULT_MAX_RESULT_BYTES = 16 * 1024;
const DEFAULT_BUSY_LIMIT_MS = 1000;
const MAX_WRITES_CACHE = 4096;
const writesCache = new Map<string, string[]>();
const MAX_CONTINUOUS_PAGES = 100;
const continuousEnvs = new Map<string, LuaEnv>();

/** The page environment last produced by continuous cells, for `${…}`. */
export function getContinuousCellEnv(page: string): LuaEnv | undefined {
  return continuousEnvs.get(page);
}

export function clearContinuousCellEnvs(): void {
  continuousEnvs.clear();
}

/**
 * Globals a block may write, including assignments in branches and inside
 * functions. Over-approximating matters: a branch that starts writing a
 * different global must invalidate that global's readers before the branch
 * runs and reveals its actual writes.
 */
function potentialWrites(code: string): string[] {
  const key = hashText(code);
  const cached = writesCache.get(key);
  if (cached) {
    // Keep hot entries at the MRU end.
    writesCache.delete(key);
    writesCache.set(key, cached);
    return cached;
  }
  try {
    const block = parseBlock(code, {});
    const writes: string[] = [];
    const seen = new WeakSet<object>();
    const visit = (value: unknown) => {
      if (!value || typeof value !== "object" || seen.has(value as object)) {
        return;
      }
      seen.add(value as object);
      const node = value as any;
      if (node.type === "Function") {
        const { propNames, colonName } = node.name;
        if (propNames.length === 1 && !colonName) writes.push(propNames[0]);
      } else if (node.type === "Assignment") {
        for (const variable of node.variables) {
          if (variable.type === "Variable") writes.push(variable.name);
        }
      }
      for (const [key, child] of Object.entries(node)) {
        if (key === "ctx" || key === "comments" || key === "documentation") {
          continue;
        }
        if (Array.isArray(child)) {
          for (const item of child) visit(item);
        } else {
          visit(child);
        }
      }
    };
    visit(block);
    writesCache.set(key, writes);
    if (writesCache.size > MAX_WRITES_CACHE) {
      writesCache.delete(writesCache.keys().next().value!);
    }
    return writes;
  } catch {
    return [];
  }
}

function snapshotOf(result: CellResultRegion | undefined): SerializedSnapshot | undefined {
  if (!result || result.status !== "confirmed") return undefined;
  const decoded = decodeCellValue(result.value);
  if (!decoded || typeof decoded !== "object" || Array.isArray(decoded)) {
    return undefined;
  }
  return decoded as SerializedSnapshot;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return (
    !!value &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    Object.getPrototypeOf(value) === Object.prototype
  );
}

/** Lua values that can cross a page close/open without becoming code. */
function serializeLua(
  value: unknown,
  seen: WeakSet<object>,
  missing: string[],
  path: string,
): unknown {
  if (value === undefined || value === null) return null;
  if (typeof value === "string" || typeof value === "boolean") return value;
  if (typeof value === "number") return value;
  if (isTaggedFloat(value)) return value.value;
  if (typeof value === "function" || isWidgetValue(value)) {
    missing.push(path);
    return undefined;
  }
  if (value instanceof LuaTable) {
    if (seen.has(value)) {
      missing.push(path);
      return undefined;
    }
    seen.add(value);
    const keys = value.keys();
    const numeric = keys.filter((key) => typeof key === "number") as number[];
    const stringKeys = keys.filter((key) => typeof key === "string") as string[];
    if (
      stringKeys.length === 0 &&
      numeric.length > 0 &&
      numeric.every((key, index) => key === index + 1)
    ) {
      const arr: unknown[] = [];
      for (let i = 1; i <= numeric.length; i++) {
        arr.push(
          serializeLua(value.rawGet(i), seen, missing, `${path}[${i}]`),
        );
      }
      return arr;
    }
    const record: Record<string, unknown> = {};
    for (const key of keys) {
      const childPath =
        typeof key === "number" ? `${path}[${key}]` : `${path}.${String(key)}`;
      const serialized = serializeLua(
        value.rawGet(key),
        seen,
        missing,
        childPath,
      );
      if (serialized !== undefined) record[String(key)] = serialized;
    }
    return record;
  }
  if (Array.isArray(value)) {
    if (seen.has(value)) {
      missing.push(path);
      return undefined;
    }
    seen.add(value);
    return value.map((item, index) =>
      serializeLua(item, seen, missing, `${path}[${index + 1}]`),
    );
  }
  if (isPlainObject(value)) {
    if (seen.has(value)) {
      missing.push(path);
      return undefined;
    }
    seen.add(value);
    const record: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value)) {
      const serialized = serializeLua(item, seen, missing, `${path}.${key}`);
      if (serialized !== undefined) record[key] = serialized;
    }
    return record;
  }
  missing.push(path);
  return undefined;
}

function valueSnapshot(run: CellRun, pageEnv: LuaEnv, maxBytes: number): string | undefined {
  const vars: Record<string, unknown> = {};
  const missing: string[] = [];
  for (const name of run.writes) {
    const value = pageEnv.variables.get(name);
    const serialized = serializeLua(value, new WeakSet(), missing, name);
    const incomplete = missing.some(
      (path) => path === name || path.startsWith(`${name}.`) || path.startsWith(`${name}[`),
    );
    if (serialized !== undefined && !incomplete) vars[name] = serialized;
    else if (!missing.includes(name)) missing.push(name);
  }
  let serializedResult: unknown;
  if (run.hasValue) {
    serializedResult = serializeLua(
      run.lastValue,
      new WeakSet(),
      missing,
      "<result>",
    );
    if (serializedResult === undefined) {
      if (!missing.includes("<result>")) missing.push("<result>");
    }
  }
  const snapshot: SerializedSnapshot = { vars, missing };
  if (serializedResult !== undefined) snapshot.result = serializedResult;
  const encoded = encodeCellValue(snapshot);
  if (encoded.length > maxBytes) return undefined;
  return encoded;
}

function defaultRender(value: LuaValue): Promise<string> {
  if (isWidgetValue(value)) return Promise.resolve("");
  return renderResultToCleanMarkdown(value, async () => "");
}

function truncateBody(body: string, maxBytes: number): string {
  const encoder = new TextEncoder();
  if (encoder.encode(body).length <= maxBytes) return body;
  const fullFooter = `\n\n*Result truncated to ${maxBytes} bytes.*`;
  const footer =
    encoder.encode(fullFooter).length <= maxBytes
      ? fullFooter
      : "\n\n*Result truncated.*";
  const budget = Math.max(0, maxBytes - encoder.encode(footer).length);
  let bytes = 0;
  let cut = 0;
  for (const char of body) {
    const charBytes = encoder.encode(char).length;
    if (bytes + charBytes > budget) break;
    bytes += charBytes;
    cut += char.length;
  }
  return `${body.slice(0, cut).trimEnd()}${footer}`;
}

function aliasableId(id: string): string | undefined {
  return /^[A-Za-z_][A-Za-z0-9_]*$/.test(id) ? id : undefined;
}

function errorBody(error: string): string {
  return `**Lua error:** ${error.replace(/\s*\n\s*/g, " ")}`;
}

/**
 * Evaluate and persist the continuous Lua cells in `text`.
 *
 * Only cells whose code changed, whose previous state is not confirmed, or
 * which depend on a changed cell are evaluated. Confirmed independent cells
 * keep their persisted value and body untouched.
 */
export async function updateContinuousCells(
  text: string,
  options: ContinuousCellsOptions | LuaEnv,
): Promise<ContinuousCellsResult> {
  if (options instanceof LuaEnv) options = { env: options };
  const startedAt = performance.now();
  const maxValueBytes = options.maxValueBytes ?? DEFAULT_MAX_VALUE_BYTES;
  const maxResultBytes = options.maxResultBytes ?? DEFAULT_MAX_RESULT_BYTES;
  const render = options.render ?? defaultRender;
  const changedEvents = new Set(options.changedEvents ?? []);
  const parsed = parseContinuousCells(text);

  if (parsed.cells.length === 0) {
    const textWithoutOrphans = parsed.orphans.length
      ? applyCellTextEdits(
          text,
          cellResultEdits(text, parsed, new Map()),
        )
      : text;
    return {
      text: textWithoutOrphans,
      cells: [],
      changed: [],
      evaluated: [],
      ms: performance.now() - startedAt,
    };
  }

  const pageEnv = new ContinuousPageEnv(options.env, { boundary: true });
  // Let `_G["cellName"]` traverse the same page graph as ordinary globals.
  pageEnv.setLocal("_G", pageEnv);
  pageEnv.readHook = (name, reader) => {
    reader?.reads.add(name);
  };
  pageEnv.writeHook = (name, value, writer) => {
    if (!writer) return;
    writer.writes.add(name);
    if (value instanceof LuaFunction || typeof value === "function") return;
    writer.lastValue = value;
    writer.hasValue = true;
  };
  const runs: CellRun[] = parsed.cells.map((cell, index) => {
    const result = cell.result;
    return {
      index,
      cell,
      dirty: false,
      status: cell.status,
      body: result?.body ?? "",
      error: result?.status === "failed"
        ? result.body.replace(/^\*\*Lua error:\*\*\s*/, "")
        : undefined,
      deps: new Set(result?.deps ?? []),
      reads: new Set(result?.reads ?? []),
      writes: new Set(result?.writes ?? []),
      lastValue: null,
      hasValue: false,
      value: result?.value,
      volatile: result?.volatile ?? false,
      restored: false,
      evaluated: false,
      done: false,
      evaluating: false,
      ms: 0,
    };
  });
  // Static top-level globals let a changed cell invalidate readers before it
  // has run and therefore before its dynamic writes are known. Parsing is
  // lazy: a 1000-cell page with 20 changed cells only scans those 20.
  const staticWrites = new Map<string, string[]>();
  const staticWritesOf = (run: CellRun): string[] => {
    let writes = staticWrites.get(run.cell.id);
    if (!writes) {
      writes = potentialWrites(run.cell.code);
      staticWrites.set(run.cell.id, writes);
    }
    return writes;
  };

  for (const run of runs) {
    const result = run.cell.result;
    if (!result) {
      run.dirty = true;
    } else if (result.code !== run.cell.codeHash) {
      run.dirty = true;
    } else if (run.status !== "confirmed") {
      run.dirty = true;
    } else if (result.deps.some((event) => changedEvents.has(event))) {
      run.dirty = true;
    }
  }

  // Removed cells can still have readers. Their old writes are part of the
  // previous graph, so start with every previous marker.
  const previousWriters = new Map<string, Set<string>>();
  for (const cell of parsed.cells) {
    if (cell.result) previousWriters.set(cell.id, new Set(cell.result.writes));
  }
  for (const orphan of parsed.orphans) {
    if (orphan.id) {
      previousWriters.set(orphan.id, new Set(orphan.writes));
    }
  }

  const previousWritesOf = (run: CellRun): Set<string> => {
    const writes = new Set(run.cell.result?.writes ?? []);
    if (run.cell.result?.id) {
      for (const name of previousWriters.get(run.cell.result.id) ?? []) {
        writes.add(name);
      }
    }
    for (const name of previousWriters.get(run.cell.id) ?? []) {
      writes.add(name);
    }
    return writes;
  };

  // Reverse read index makes transitive invalidation linear in the persisted
  // graph plus the small static-write over-approximation for changed code.
  const readersByName = new Map<string, CellRun[]>();
  for (const reader of runs) {
    for (const name of reader.reads) {
      let readers = readersByName.get(name);
      if (!readers) {
        readers = [];
        readersByName.set(name, readers);
      }
      readers.push(reader);
    }
  }

  const writerOutputs = (run: CellRun): Set<string> => {
    const writes = new Set<string>(run.writes);
    for (const name of previousWritesOf(run)) writes.add(name);
    const codeChanged =
      !run.cell.result || run.cell.result.code !== run.cell.codeHash;
    if (codeChanged) {
      for (const name of staticWritesOf(run)) writes.add(name);
    }
    return writes;
  };

  const queue = runs.filter((run) => run.dirty);
  const queued = new Set(queue);
  const markReaders = (name: string) => {
    for (const reader of readersByName.get(name) ?? []) {
      if (reader.dirty) continue;
      reader.dirty = true;
      if (!queued.has(reader)) {
        queued.add(reader);
        queue.push(reader);
      }
    }
  };
  const presentIds = new Set(runs.map((run) => run.cell.id));
  const deletedWrites = new Set<string>();
  for (const [id, writes] of previousWriters) {
    if (!presentIds.has(id)) {
      for (const name of writes) deletedWrites.add(name);
    }
  }
  for (const name of deletedWrites) markReaders(name);

  while (queue.length > 0) {
    const writer = queue.shift()!;
    for (const name of writerOutputs(writer)) markReaders(name);
  }

  // Hydrate confirmed values before any dirty cell can be evaluated. Dirty
  // cells are never hydrated: their old value must not pass as a new result.
  const restoreRun = (run: CellRun, snapshot?: SerializedSnapshot) => {
    if (run.restored || run.done || run.status !== "confirmed") return false;
    snapshot ??= snapshotOf(run.cell.result);
    if (!snapshot || run.volatile) return false;
    const vars = snapshot.vars ?? {};
    for (const [name, value] of Object.entries(vars)) {
      pageEnv.setLocal(name, jsToLuaValue(value));
      run.writes.add(name);
    }
    if (snapshot.result !== undefined) {
      run.lastValue = jsToLuaValue(snapshot.result);
      run.hasValue = true;
    }
    run.restored = true;
    // Complete scalar snapshots are fully done. A missing function/table
    // value leaves this run lazy: reading that specific binding replays the
    // cell instead of substituting an empty table or stale JS object.
    run.done = (snapshot.missing ?? []).length === 0;
    return true;
  };

  const applyRunValue = (run: CellRun) => {
    if (!run.value) return;
    const decoded = decodeCellValue(run.value);
    if (!decoded || typeof decoded !== "object" || Array.isArray(decoded)) {
      return;
    }
    const vars = (decoded as SerializedSnapshot).vars ?? {};
    for (const [name, value] of Object.entries(vars)) {
      pageEnv.setLocal(name, jsToLuaValue(value));
    }
  };

  for (const run of runs) {
    if (!run.dirty) restoreRun(run);
  }

  // Writers are kept in document order. Ordinary sequential evaluation uses
  // the nearest preceding writer; a forward reference falls back to the
  // final writer so lazy cell resolution still works.
  let writersByName = new Map<string, CellRun[]>();
  const rebuildOwners = () => {
    writersByName = new Map<string, CellRun[]>();
    for (const run of runs) {
      const names = new Set(run.writes);
      // Before a cell runs, use its possible writes so a branch that switches
      // targets still points at this cell. Once it has run, only its actual
      // writes shadow other cells.
      if (!run.done && !run.restored) {
        for (const name of staticWritesOf(run)) names.add(name);
      }
      for (const name of names) {
        let writers = writersByName.get(name);
        if (!writers) {
          writers = [];
          writersByName.set(name, writers);
        }
        writers.push(run);
      }
    }
  };
  rebuildOwners();

  const ownerFor = (name: string, reader?: CellRun): CellRun | undefined => {
    const writers = writersByName.get(name);
    if (!writers || writers.length === 0) return undefined;
    if (reader) {
      const preceding = writers.filter((writer) => writer.index < reader.index);
      if (preceding.length > 0) return preceding[preceding.length - 1];
    }
    return writers[writers.length - 1];
  };

  const evalStack: string[] = [];
  const evaluate = async (run: CellRun, reader?: CellRun): Promise<void> => {
    if (run.done) {
      if (run.status === "failed" && reader) {
        throw new Error(
          `\`${run.cell.id}\` failed: ${run.error ?? "unknown error"}`,
        );
      }
      return;
    }
    if (run.evaluating) {
      if (evalStack.includes(run.cell.id)) {
        const cycle = [...evalStack.slice(evalStack.indexOf(run.cell.id)), run.cell.id];
        throw new Error(`circular reference: ${cycle.join(" → ")}`);
      }
      return run.evaluatingPromise;
    }
    run.evaluating = true;
    evalStack.push(run.cell.id);
    const cellStart = performance.now();
    run.evaluated = true;
    // This run replaces the previous read/write/dependency graph for a dirty
    // cell. The previous sets were already used to find dependents.
    run.reads.clear();
    run.writes.clear();
    run.deps.clear();
    run.hasValue = false;
    run.lastValue = null;
    run.error = undefined;
    const budget: LuaBudget = makeLuaBudget({
      busyLimitMs: options.busyLimitMs ?? DEFAULT_BUSY_LIMIT_MS,
      onLimit: (b) => {
        b.stopped = true;
      },
    });
    try {
      const block = parseBlock(run.cell.code, { ref: `cell:${run.cell.id}` });
      const { env, sf } = renderThread(options.env, block.ctx, {
        currentPage: options.currentPage,
        sourcePage: options.sourcePage,
        parentEnv: pageEnv,
        budget,
        track: (event) => {
          run.deps.add(event);
          options.track?.(event);
        },
      });
      sf.threadState.continuousCell = run;
      run.evaluator = sf;
      // Any write from this cell is an output. Reads are collected by the
      // page env so indirect function calls and branches are included.
      const result = await evalStatement(block, env, sf, true);
      if (result && typeof result === "object" && "ctrl" in result) {
        if (result.ctrl === "return") {
          const values = (result as { values: LuaValue[] }).values;
          run.lastValue = values.length <= 1
            ? (values[0] ?? null)
            : values;
          run.hasValue = true;
        }
      }
      if (run.error) throw new Error(run.error);
      const body = truncateBody(
        run.hasValue ? (await render(run.lastValue)).trim() : "",
        maxResultBytes,
      );
      // A named cell is also a value: a later block may read `total` after
      // `return 2 + 3` in a block with id="total".
      const alias = aliasableId(run.cell.id);
      if (alias && run.hasValue && !run.writes.has(alias)) {
        pageEnv.setLocal(alias, run.lastValue);
        run.writes.add(alias);
      }
      run.body = body;
      run.status = "confirmed";
      run.error = undefined;
      const value = valueSnapshot(run, pageEnv, maxValueBytes);
      run.value = value;
      run.volatile = value === undefined;
      run.done = true;
      run.restored = false;
    } catch (e: any) {
      const message = e instanceof Error ? e.message : String(e);
      run.status = "failed";
      run.error = message;
      run.body = truncateBody(errorBody(message), maxResultBytes);
      run.value = undefined;
      run.volatile = false;
      // A failed cell must not leave a half-applied value in the page env.
      for (const name of run.writes) pageEnv.variables.delete(name);
      run.done = true;
      run.restored = false;
    } finally {
      run.evaluator = undefined;
      evalStack.pop();
      run.evaluating = false;
      rebuildOwners();
      run.ms = performance.now() - cellStart;
      budget.finished = true;
    }
  };

  pageEnv.resolveHook = (name, sf) => {
    const reader = sf?.threadState.continuousCell as CellRun | undefined;
    const target = ownerFor(name, reader);
    if (!target) return;
    if (target === reader) return; // A cell may read its own earlier value.
    if (target.done || target.restored) {
      if (target.status === "failed") {
        throw new Error(
          `\`${target.cell.id}\` failed: ${target.error ?? "unknown error"}`,
        );
      }
      applyRunValue(target);
      if (pageEnv.variables.has(name)) return;
    }
    if (!target.dirty && restoreRun(target)) {
      applyRunValue(target);
      if (pageEnv.variables.has(name)) return;
    }
    return evaluate(target, reader);
  };

  // Document order tries local, left-to-right semantics first. Lazy reads
  // still bring in a later definition when a cell needs it.
  for (const run of runs) {
    if (run.dirty && !run.done) await evaluate(run);
  }
  // Re-apply values in document order so shared globals end with the final
  // writer's confirmed value, not whichever evaluation happened last.
  for (const run of runs) {
    if (run.status === "confirmed") applyRunValue(run);
  }

  const outputs = new Map<string, string>();
  const changed: string[] = [];
  const evaluated: string[] = [];
  for (const run of runs) {
    if (run.evaluated) evaluated.push(run.cell.id);
    if (!run.dirty && !run.evaluated) continue;
    const resultText = serializeCellResult(run.cell, {
      status: run.status,
      body: run.body,
      deps: [...run.deps],
      reads: [...run.reads],
      writes: [...run.writes],
      value: run.value,
      volatile: run.volatile,
    });
    const previous = run.cell.result
      ? text.slice(run.cell.result.start, run.cell.result.end)
      : undefined;
    if (previous !== resultText) changed.push(run.cell.id);
    outputs.set(run.cell.id, resultText);
  }
  const edits: CellTextEdit[] = cellResultEdits(text, parsed, outputs);
  const outText = applyCellTextEdits(text, edits);
  const states: ContinuousCellState[] = runs.map((run) => ({
    id: run.cell.id,
    language: run.cell.language,
    codeHash: run.cell.codeHash,
    status: run.status,
    body: run.body,
    error: run.error,
    deps: [...run.deps].sort(),
    reads: [...run.reads].sort(),
    writes: [...run.writes].sort(),
    value: run.value,
    volatile: run.volatile,
    restored: run.restored,
    evaluated: run.evaluated,
    ms: run.ms,
  }));
  const sourcePage =
    options.sourcePage ??
    (typeof options.currentPage?.name === "string"
      ? options.currentPage.name
      : undefined);
  if (sourcePage) {
    if (parsed.cells.length) {
      continuousEnvs.delete(sourcePage);
      continuousEnvs.set(sourcePage, pageEnv);
      if (continuousEnvs.size > MAX_CONTINUOUS_PAGES) {
        continuousEnvs.delete(continuousEnvs.keys().next().value!);
      }
    } else {
      continuousEnvs.delete(sourcePage);
    }
  }
  return {
    text: outText,
    cells: states,
    changed,
    evaluated,
    ms: performance.now() - startedAt,
  };
}

/**
 * Page environment shared by all cells on one page. Hooks observe the cell
 * being evaluated, including reads made inside functions it calls later.
 */
class ContinuousPageEnv extends LuaEnv {
  readHook?: (name: string, reader?: CellRun) => void;
  writeHook?: (name: string, value: LuaValue, writer?: CellRun) => void;
  resolveHook?: (name: string, sf?: LuaStackFrame) => void | Promise<void>;

  override get(
    name: string,
    sf?: LuaStackFrame,
  ): Promise<LuaValue> | LuaValue | null {
    const pending = this.resolveHook?.(name, sf);
    if (pending) {
      return Promise.resolve(pending).then(() => {
        this.readHook?.(
          name,
          sf?.threadState.continuousCell as CellRun | undefined,
        );
        return super.get(name, sf);
      });
    }
    this.readHook?.(name, sf?.threadState.continuousCell as CellRun | undefined);
    return super.get(name, sf);
  }

  override set(
    key: string,
    value: LuaValue,
    sf?: LuaStackFrame,
    numType?: NumericType,
  ): void {
    this.writeHook?.(
      key,
      value,
      sf?.threadState.continuousCell as CellRun | undefined,
    );
    super.set(key, value, sf, numType);
  }
}

export function continuousCellsFingerprint(text: string): string {
  const parsed = parseContinuousCells(text);
  return hashText(
    parsed.cells.map((cell) => `${cell.id}\0${cell.codeHash}`).join("\0"),
  );
}

/**
 * Persist a pending state for cells whose code no longer matches their
 * confirmed marker. This is the immediate, cheap half of an update: it
 * prevents a stale body from looking like a fresh success if the page closes
 * before evaluation finishes.
 */
export function markContinuousCellsPending(text: string): {
  text: string;
  pending: string[];
} {
  const parsed = parseContinuousCells(text);
  const outputs = new Map<string, string>();
  const pending: string[] = [];
  for (const cell of parsed.cells) {
    const result = cell.result;
    if (!result || result.code === cell.codeHash) continue;
    pending.push(cell.id);
    outputs.set(
      cell.id,
      serializeCellResult(cell, {
        status: "pending",
        body: result.body,
        deps: result.deps,
        reads: result.reads,
        writes: result.writes,
        volatile: true,
      }),
    );
  }
  return {
    text: applyCellTextEdits(text, cellResultEdits(text, parsed, outputs)),
    pending,
  };
}

export type { ContinuousCell, CellResultRegion, CellStatus };
export {
  parseContinuousCells,
  cellResultEdits,
  applyCellTextEdits,
  serializeCellResult,
  decodeCellValue,
  encodeCellValue,
};

// Short, discoverable aliases for callers that think in terms of cells.
export { parseContinuousCells as extractContinuousCells };
export { updateContinuousCells as updateCells };
