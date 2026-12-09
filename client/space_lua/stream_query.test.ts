import { expect, test } from "vitest";
import { parseBlock } from "./parse.ts";
import { evalStatement } from "./eval.ts";
import { LuaEnv, LuaNativeJSFunction, LuaStackFrame } from "./runtime.ts";
import { luaBuildStandardEnv } from "./stdlib.ts";
import { AsyncStream, IteratorQueryCollection } from "./stream_query.ts";

async function evalBlock(
  code: string,
  configure?: (env: LuaEnv) => void,
): Promise<LuaEnv> {
  const ast = parseBlock(code);
  const G = luaBuildStandardEnv();
  const env = new LuaEnv(G);
  configure?.(env);
  const sf = LuaStackFrame.createWithGlobalEnv(G, ast.ctx);
  const r = evalStatement(ast, env, sf, false);
  if (r instanceof Promise) {
    await r;
  }
  return env;
}

test("AsyncStream delivers rows in order while reads are still pending", async () => {
  const stream = new AsyncStream();
  const seen: unknown[] = [];
  const done: unknown[] = [];

  const consumer = (async () => {
    for (let i = 0; i < 5; i++) {
      seen.push(await stream.next());
    }
    done.push(await stream.next());
  })();

  stream.yield(1);
  stream.yield(2, 3); // a batch of rows
  // Simulate an empty page: no rows, stream stays open.
  stream.yield();
  stream.yield(4, 5);
  stream.finish();

  await consumer;
  expect(seen).toEqual([1, 2, 3, 4, 5]);
  expect(done).toEqual([null]);
  expect(stream.isDone()).toBe(true);
  expect(stream.outcome()).toEqual({ complete: true });
});

test("AsyncStream keeps confirmed rows and records a mid-stream error", async () => {
  const stream = new AsyncStream();
  stream.yield("a", "b");
  stream.fail(new Error("page 3 failed"));
  expect(await stream.next()).toBe("a");
  expect(await stream.next()).toBe("b");
  expect(await stream.next()).toBe(null);
  expect(stream.outcome()).toEqual({
    complete: false,
    error: new Error("page 3 failed"),
  });
  expect(String(stream.error())).toContain("page 3 failed");
});

test("a coroutine iterator drives paged async reads and preserves order", async () => {
  const pages: Record<number, number[]> = {
    1: [1, 2],
    2: [],
    3: [3, 4],
    4: [5],
  };
  const readTimes: number[] = [];
  const env = await evalBlock(
    `
    local function readPages()
      local batch = 1
      while batch <= 4 do
        local rows = readBatch(batch)
        for i = 1, #rows do
          coroutine.yield(rows[i])
        end
        batch = batch + 1
      end
    end
    local nextRow = coroutine.wrap(readPages)
    local all = {}
    while true do
      local row = nextRow()
      if row == nil then break end
      all[#all + 1] = row
    end
  `,
    (luaEnv) => {
      luaEnv.set(
        "readBatch",
        new LuaNativeJSFunction((n: number) => {
          readTimes.push(n);
          // Each page is an async read.
          return Promise.resolve(pages[n]);
        }),
      );
    },
  );
  expect(env.get("all")).toEqual([1, 2, 3, 4, 5]);
  // Empty batch 2 is still read; nothing is skipped or duplicated.
  expect(readTimes).toEqual([1, 2, 3, 4]);
});

test("IteratorQueryCollection materializes rows and applies a query", async () => {
  const G = luaBuildStandardEnv();
  const sf = LuaStackFrame.createWithGlobalEnv(G);
  const collection = new IteratorQueryCollection(() => {
    let i = 0;
    const rows = [10, 20, 30, 40];
    return Promise.resolve(
      new LuaNativeJSFunction(() => {
        i += 1;
        return rows[i - 1] ?? null;
      }),
    );
  });
  const result = await collection.query(
    { objectVariable: "n", limit: 2 },
    new LuaEnv(G),
    sf,
  );
  expect(result).toEqual([10, 20]);
});

test("a failing iterator still returns the rows confirmed before the error", async () => {
  const sf = LuaStackFrame.createWithGlobalEnv(luaBuildStandardEnv());
  const collection = new IteratorQueryCollection(() => {
    let calls = 0;
    return Promise.resolve(
      new LuaNativeJSFunction(() => {
        calls += 1;
        if (calls === 3) {
          throw new Error("read failed");
        }
        return calls;
      }),
    );
  });
  const { rows, outcome } = await collection.drain(sf);
  expect(rows).toEqual([1, 2]);
  expect(outcome.complete).toBe(false);
  if (!outcome.complete) {
    expect(String(outcome.error)).toContain("read failed");
  }
});

test("stream:iterator() is usable in a Lua generic for", async () => {
  const G = luaBuildStandardEnv();
  const stream = new AsyncStream();
  stream.yield("x", "y");
  stream.finish();
  const env = new LuaEnv(G);
  env.set("stream", stream.asLuaTable());
  const ast = parseBlock(`
    local out = {}
    for row in stream:iterator() do
      out[#out + 1] = row
    end
    result = table.concat(out, ",")
  `);
  const sf = LuaStackFrame.createWithGlobalEnv(G, ast.ctx);
  await evalStatement(ast, env, sf, false);
  expect(env.get("result")).toBe("x,y");
});

test("stream.iterator runs a producer that awaits paged reads via emit", async () => {
  const pages: Record<number, string[]> = {
    1: ["a", "b"],
    2: [],
    3: ["c"],
  };
  const env = await evalBlock(
    `
    local nextRow = stream.iterator(function(emit)
      for batch = 1, 3 do
        local rows = readBatch(batch)
        for i = 1, #rows do
          emit(rows[i])
        end
      end
    end)
    local out = {}
    for row in nextRow do
      out[#out + 1] = row
    end
    result = table.concat(out, "-")
  `,
    (luaEnv) => {
      luaEnv.set(
        "readBatch",
        new LuaNativeJSFunction((n: number) => Promise.resolve(pages[n])),
      );
    },
  );
  expect(env.get("result")).toBe("a-b-c");
});

test("a failing producer retains confirmed rows via the stream outcome", async () => {
  const G = luaBuildStandardEnv();
  const sf = LuaStackFrame.createWithGlobalEnv(G);
  const env = new LuaEnv(G);
  env.set(
    "explode",
    new LuaNativeJSFunction(() => Promise.reject(new Error("network gone"))),
  );
  const ast = parseBlock(`
    local nextRow = stream.iterator(function(emit)
      emit("kept-1")
      emit("kept-2")
      explode()
    end)
    _G.collected = {}
    local ok, err = pcall(function()
      while true do
        local row = nextRow()
        if row == nil then break end
        table.insert(_G.collected, row)
      end
    end)
    _G.finishedOk = ok
    _G.finishError = err
  `);
  await evalStatement(ast, env, sf, false);
  expect(env.get("collected")).toEqual(["kept-1", "kept-2"]);
  expect(env.get("finishedOk")).toBe(false);
  expect(String(env.get("finishError"))).toContain("network gone");
});
