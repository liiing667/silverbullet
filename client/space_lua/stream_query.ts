import type { Config } from "../config.ts";
import {
  applyQuery,
  type LuaCollectionQuery,
  type LuaQueryCollection,
} from "./query_collection.ts";
import {
  EMPTY_CTX,
  LuaBuiltinFunction,
  type LuaEnv,
  type ILuaFunction,
  LuaMultiRes,
  LuaRuntimeError,
  type LuaStackFrame,
  LuaTable,
  type LuaValue,
  luaCall,
} from "./runtime.ts";
import { isPromise } from "./rp.ts";
import { LuaCoroutine, resumeCoroutine } from "./coroutine.ts";

/**
 * Streaming query support.
 *
 * A normal query collects every row before returning. A streaming query is
 * driven by a Lua iterator — typically one that yields rows from coroutines
 * as each paged read resolves — and can hand rows to the UI in batches while
 * later pages are still in flight.
 *
 * Two things make this safe:
 *
 * - Only clauses that can be decided per row (`where`, a plain `select`,
 *   `limit`/`offset`, `distinct`) are allowed while streaming. Sorting,
 *   grouping and aggregates need every row, so they force the query to buffer
 *   and complete first, exactly like a non-streaming query.
 * - A stream can finish either complete or failed. A failed stream keeps all
 *   rows already confirmed and reports the error instead of pretending the
 *   result is complete or complete-able.
 */

export type StreamSink = {
  // Called once per confirmed row, in original order.
  onRow?: (row: LuaValue) => void | Promise<void>;
  // Called once when the stream finishes successfully.
  onComplete?: () => void | Promise<void>;
  // Called once when the stream fails; confirmed rows stay delivered.
  onError?: (error: unknown) => void | Promise<void>;
};

export type StreamOutcome =
  | { complete: true }
  | { complete: false; error: unknown };

/**
 * A Lua-facing async stream. Lua code drives it with the standard generic
 * for protocol:
 *
 *   for row in stream:iterator() do ... end
 *
 * The iterator is an async function, which the `for in` interpreter already
 * awaits on every iteration. `next` resolves with nil once the stream has
 * settled (complete or failed); after a failure `error()` holds the reason.
 */
export class AsyncStream {
  private readonly queue: LuaValue[] = [];
  private settled: StreamOutcome | null = null;
  private readonly waiters: Array<() => void> = [];
  private failure: unknown | null = null;

  /**
   * Confirms one or more rows, in order. An empty call (empty batch) is a
   * no-op that still keeps the stream open, matching a paged read returning
   * zero rows while more pages remain.
   */
  yield(...rows: LuaValue[]): true {
    if (this.settled) {
      throw new Error("cannot yield into a closed async stream");
    }
    for (const row of rows) {
      if (row instanceof LuaMultiRes) {
        this.queue.push(...row.flatten().values);
      } else {
        this.queue.push(row);
      }
    }
    this.pokeWaiters();
    return true;
  }

  /** Marks the stream complete; no further rows may arrive. */
  finish(): true {
    if (!this.settled) {
      this.settled = { complete: true };
      this.pokeWaiters();
    }
    return true;
  }

  /** Marks the stream failed, preserving every row already yielded. */
  fail(error: unknown): true {
    if (!this.settled) {
      this.failure = error;
      this.settled = { complete: false, error };
      this.pokeWaiters();
    }
    return true;
  }

  isDone(): boolean {
    return this.settled !== null && this.queue.length === 0;
  }

  /** Reads the next row, waiting for one if the queue is temporarily empty. */
  async next(): Promise<LuaValue> {
    while (this.queue.length === 0) {
      if (this.settled) {
        return null;
      }
      await new Promise<void>((resolve) => this.waiters.push(resolve));
    }
    return this.queue.shift();
  }

  /** The failure reason once the stream has settled with an error. */
  error(): unknown {
    return this.failure;
  }

  outcome(): StreamOutcome | null {
    return this.settled;
  }

  private pokeWaiters(): void {
    const pending = this.waiters.splice(0);
    for (const wake of pending) {
      wake();
    }
  }

  /** Lua iterator function for `for row in stream:iterator() do`. */
  iterator(): ILuaFunction {
    return new LuaBuiltinFunction({
      callback: (sf) => this.iteratorStep(sf),
      description:
        "Async iterator step used by `for row in stream:iterator() do`.",
    });
  }

  /**
   * One iterator step. Once every confirmed row has been consumed, a failed
   * stream raises (so partial results are never silently treated as
   * complete), while a completed stream returns nil to end the loop.
   */
  async iteratorStep(sf: LuaStackFrame): Promise<LuaValue> {
    const row = await this.next();
    if (row !== null && row !== undefined) {
      return row;
    }
    if (this.failure !== null) {
      throw this.failure instanceof Error
        ? this.failure
        : new LuaRuntimeError(String(this.failure), sf);
    }
    return null;
  }

  asLuaTable(): LuaTable {
    const table = new LuaTable();
    table.rawSet(
      "yield",
      new LuaBuiltinFunction({
        callback: (_s, ...rows) => this.yield(...rows),
        description:
          "Confirms one or more rows, in order. An empty call is a no-op (an empty page) that keeps the stream open.",
        signatures: ["stream:yield(...): true"],
        parameters: [{ name: "...", description: "Rows to confirm." }],
      }),
    );
    table.rawSet(
      "finish",
      new LuaBuiltinFunction({
        callback: () => this.finish(),
        description:
          "Marks the stream complete; no further rows may be yielded.",
        signatures: ["stream:finish(): true"],
      }),
    );
    table.rawSet(
      "fail",
      new LuaBuiltinFunction({
        callback: (_s, error) => this.fail(error),
        description:
          "Marks the stream failed while retaining every row already yielded.",
        signatures: ["stream:fail(error): true"],
        parameters: [{ name: "error", description: "Failure reason." }],
      }),
    );
    table.rawSet(
      "next",
      new LuaBuiltinFunction({
        callback: () => this.next(),
        description:
          "Waits for and returns the next confirmed row, or nil once the stream has settled.",
        signatures: ["stream:next(): any"],
      }),
    );
    table.rawSet(
      "iterator",
      new LuaBuiltinFunction({
        callback: () => this.iterator(),
        description:
          "Returns an iterator for `for row in stream:iterator() do`. A failed stream raises after its confirmed rows are consumed.",
        signatures: ["stream:iterator(): function"],
      }),
    );
    table.rawSet(
      "isDone",
      new LuaBuiltinFunction({
        callback: () => this.isDone(),
        description:
          "Returns whether every confirmed row has been consumed and the stream has settled.",
        signatures: ["stream:isDone(): boolean"],
      }),
    );
    table.rawSet(
      "error",
      new LuaBuiltinFunction({
        callback: () => (this.failure === null ? null : this.failure),
        description:
          "Returns the failure reason after a failed stream, or nil when it completed.",
        signatures: ["stream:error(): any"],
      }),
    );
    return table;
  }
}

/** A collection whose rows are produced lazily by a Lua iterator. */
export class IteratorQueryCollection implements LuaQueryCollection {
  constructor(
    private readonly iteratorFactory: (
      sf: LuaStackFrame,
    ) => ILuaFunction | Promise<ILuaFunction>,
  ) {}

  async query(
    query: LuaCollectionQuery,
    env: LuaEnv,
    sf: LuaStackFrame,
    config?: Config,
  ): Promise<any[]> {
    // Buffering fallback: the query engine applies the full query to the
    // materialized rows, which also covers order by / group by / aggregates.
    // A stream that fails must never present its partial rows as a complete
    // query result, so the failure is raised after the confirmed rows are
    // drained (callers that want the partial rows use `drain` with a sink).
    const { rows, outcome } = await this.drain(sf);
    if (!outcome.complete) {
      throw outcome.error instanceof Error
        ? outcome.error
        : new LuaRuntimeError(String(outcome.error), sf);
    }
    return applyQuery(rows, query, env, sf, config);
  }

  /**
   * Pulls every iterator row in order. The iterator is async, so paged reads
   * resolve naturally between iterations. If the iterator raises, rows pulled
   * before the error are returned together with the failure.
   */
  async drain(
    sf: LuaStackFrame,
    sink?: StreamSink,
  ): Promise<{ rows: LuaValue[]; outcome: StreamOutcome }> {
    const iterator = await this.iteratorFactory(sf);
    const rows: LuaValue[] = [];
    let outcome: StreamOutcome = { complete: true };
    while (true) {
      let step: LuaValue;
      try {
        const r = luaCall(iterator, [], sf.astCtx ?? EMPTY_CTX, sf);
        step = isPromise(r) ? await r : r;
      } catch (e) {
        outcome = { complete: false, error: e };
        await sink?.onError?.(e);
        break;
      }
      const values =
        step instanceof LuaMultiRes ? step.flatten().values : [step];
      const control = values[0];
      if (control === null || control === undefined) {
        break;
      }
      rows.push(control);
      const notified = sink?.onRow?.(control);
      if (isPromise(notified)) {
        await notified;
      }
    }
    if (outcome.complete) {
      await sink?.onComplete?.();
    }
    return { rows, outcome };
  }
}

/**
 * Builds a Lua iterator function from a producer function. The producer
 * receives an `emit` function; calling `emit(row)` (or `emit(...)` for a
 * batch) yields rows through the returned iterator. The producer may await
 * paged reads between emits and runs inside a coroutine, so it can also call
 * `coroutine.yield` directly.
 */
export function streamIterator(
  producer: ILuaFunction,
  sf: LuaStackFrame,
): ILuaFunction {
  const stream = new AsyncStream();
  const emit = new LuaBuiltinFunction({
    callback: (_emitSf, ...rows) => stream.yield(...rows),
    description:
      "Confirms rows from a stream producer so they become available to the iterator.",
  });
  const co = new LuaCoroutine(
    new LuaBuiltinFunction({
      description:
        "Internal coroutine body that runs a stream producer to completion or failure.",
      callback: async (bodySf) => {
        // Drives the user producer inside a coroutine and funnels its result
        // into the stream's settled state.
        try {
          const r = luaCall(
            producer,
            [emit],
            bodySf.astCtx ?? EMPTY_CTX,
            bodySf,
          );
          if (isPromise(r)) {
            await r;
          }
          stream.finish();
        } catch (e) {
          stream.fail(e);
        }
      },
    }),
  );
  // Start the producer; it parks at its first emit/yield.
  resumeCoroutine(co, sf, []).catch((e) => stream.fail(e));
  return stream.iterator();
}

/** The global `stream` table. */
export function streamApi(): LuaTable {
  return new LuaTable({
    create: new LuaBuiltinFunction({
      callback: () => new AsyncStream().asLuaTable(),
      description:
        "Creates an async stream table. Use `yield(...)` to confirm rows, `finish()` when complete and `fail(error)` if a read fails; rows confirmed before a failure are retained. Iterate it with `for row in stream:iterator() do`.",
      signatures: ["stream.create(): table"],
      returns: [{ type: "table", description: "An async stream." }],
    }),
    iterator: new LuaBuiltinFunction({
      callback: (sf, producer: ILuaFunction) => streamIterator(producer, sf),
      description:
        "Builds an async iterator from a producer that receives an `emit` function. Paged reads can be awaited between emits, and rows become available as each batch arrives.",
      signatures: ["stream.iterator(producer): function"],
      parameters: [
        {
          name: "producer",
          type: "function",
          description: "Receives `emit(row, ...)` and drives the reads.",
        },
      ],
      returns: [{ type: "function", description: "Async iterator function." }],
    }),
  });
}
