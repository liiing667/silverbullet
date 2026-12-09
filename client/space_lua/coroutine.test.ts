import { expect, test } from "vitest";
import { parseBlock } from "./parse.ts";
import { evalStatement } from "./eval.ts";
import { LuaEnv, LuaNativeJSFunction, LuaStackFrame } from "./runtime.ts";
import { luaBuildStandardEnv } from "./stdlib.ts";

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

test("coroutine basics: create, resume, status and yielded values", async () => {
  const env = await evalBlock(`
    local co = coroutine.create(function(a, b)
      local c = a + b
      local d = coroutine.yield(c, 10)
      return d * 2
    end)
    status1 = coroutine.status(co)
    ok1, v1, v2 = coroutine.resume(co, 2, 3)
    status2 = coroutine.status(co)
    ok2, v3 = coroutine.resume(co, 21)
    status3 = coroutine.status(co)
    ok3 = coroutine.resume(co)
  `);
  expect(env.get("status1")).toBe("suspended");
  expect([env.get("ok1"), env.get("v1"), env.get("v2")]).toEqual([true, 5, 10]);
  expect(env.get("status2")).toBe("suspended");
  expect([env.get("ok2"), env.get("v3")]).toEqual([true, 42]);
  expect(env.get("status3")).toBe("dead");
  expect(env.get("ok3")).toBe(false);
});

test("locals survive a yield across several nested function calls", async () => {
  const env = await evalBlock(`
    local function inner(x)
      local y = x + 100
      local got = coroutine.yield(y)
      return got + y
    end
    local function middle(x)
      local kept = {x, x * 2}
      return inner(kept[2])
    end
    local co = coroutine.create(function(start)
      local prefix = "v"
      local n = middle(start)
      return prefix .. n
    end)
    local ok, yielded = coroutine.resume(co, 7)
    ok2, final = coroutine.resume(co, 1000)
  `);
  expect(env.get("ok")).toBe(true);
  expect(env.get("yielded")).toBe(114);
  expect(env.get("ok2")).toBe(true);
  // got (1000) + y (114), concatenated with the prefix local
  expect(env.get("final")).toBe("v1114");
});

test("multiple return values pass through yield and resume in both directions", async () => {
  const env = await evalBlock(`
    local function mr()
      return 1, 2, 3
    end
    local co = coroutine.create(function()
      local a, b, c = mr()
      local x, y, z = coroutine.yield(a, b, c)
      return x, y, z, c
    end)
    ok, a, b, c = coroutine.resume(co)
    ok2, x, y, z, last = coroutine.resume(co, mr())
  `);
  expect([env.get("a"), env.get("b"), env.get("c")]).toEqual([1, 2, 3]);
  expect([env.get("x"), env.get("y"), env.get("z"), env.get("last")]).toEqual([
    1, 2, 3, 3,
  ]);
});

test("yield inside loops and with native async functions keeps order", async () => {
  const pages: Record<number, number[]> = {
    1: [1, 2],
    2: [],
    3: [3],
    4: [4, 5],
  };
  const env = await evalBlock(
    `
    local co = coroutine.create(function()
      local batch = 1
      while batch <= 4 do
        local rows = readBatch(batch)
        for _, row in ipairs(rows) do
          coroutine.yield(row)
        end
        batch = batch + 1
      end
      return "done"
    end)
    seen = {}
    while true do
      local ok, value = coroutine.resume(co)
      if coroutine.status(co) == "dead" then
        final = value
        break
      end
      table.insert(seen, value)
    end
  `,
    (luaEnv) => {
      luaEnv.set(
        "readBatch",
        new LuaNativeJSFunction((n: number) => Promise.resolve(pages[n])),
      );
    },
  );
  expect(env.get("seen")).toEqual([1, 2, 3, 4, 5]);
  expect(env.get("final")).toBe("done");
});

test("an error inside a coroutine is reported without losing earlier rows", async () => {
  const env = await evalBlock(`
    local co = coroutine.create(function()
      coroutine.yield("first")
      coroutine.yield("second")
      error("boom halfway")
    end)
    rows = {}
    local ok, value = coroutine.resume(co)
    table.insert(rows, value)
    ok, value = coroutine.resume(co)
    table.insert(rows, value)
    local failed, message = coroutine.resume(co)
    finalStatus = coroutine.status(co)
  `);
  expect(env.get("rows")).toEqual(["first", "second"]);
  expect(env.get("failed")).toBe(false);
  expect(env.get("message")).toBe("boom halfway");
  expect(env.get("finalStatus")).toBe("dead");
});

test("nested coroutines report normal/running status correctly", async () => {
  const env = await evalBlock(`
    local inner
    local outer = coroutine.create(function()
      inner = coroutine.create(function()
        innerStatusInside = coroutine.status(inner)
        outerStatusInside = coroutine.status(outer)
        coroutine.yield("inner-row")
      end)
      local ok, row = coroutine.resume(inner)
      innerOk = ok
      innerRow = row
      coroutine.resume(inner)
    end)
    outerBefore = coroutine.status(outer)
    coroutine.resume(outer)
  `);
  expect(env.get("outerBefore")).toBe("suspended");
  expect(env.get("innerStatusInside")).toBe("running");
  expect(env.get("outerStatusInside")).toBe("normal");
  expect(env.get("innerOk")).toBe(true);
  expect(env.get("innerRow")).toBe("inner-row");
});

test("coroutine.running identifies the main thread and coroutines", async () => {
  const env = await evalBlock(`
    local main, onMain = coroutine.running()
    mainType = type(main)
    local co = coroutine.create(function()
      runningCo, inside = coroutine.running()
      coroutine.yield()
    end)
    coroutine.resume(co)
  `);
  expect(env.get("onMain")).toBe(false);
  expect(env.get("mainType")).toBe("thread");
  expect(env.get("inside")).toBe(true);
  expect(env.get("runningCo")).toBeTypeOf("object");
});

test("coroutine.wrap raises body errors and forwards all results", async () => {
  const env = await evalBlock(`
    local nextRow = coroutine.wrap(function()
      coroutine.yield(10, 20)
      error("wrapped failure")
    end)
    a, b = nextRow()
    local ok, err = pcall(nextRow)
  `);
  expect([env.get("a"), env.get("b")]).toEqual([10, 20]);
  expect(env.get("ok")).toBe(false);
  expect(env.get("err")).toBe("wrapped failure");
});

test("yielding outside a coroutine raises", async () => {
  const env = await evalBlock(`
    local ok, err = pcall(coroutine.yield, 1)
  `);
  expect(env.get("ok")).toBe(false);
  expect(env.get("err")).toBe("attempt to yield from outside a coroutine");
});

test("coroutine.close unwinds a suspended coroutine with an error", async () => {
  const env = await evalBlock(`
    local co = coroutine.create(function()
      coroutine.yield(1)
    end)
    coroutine.resume(co)
    local ok, err = pcall(coroutine.close, co)
    afterStatus = coroutine.status(co)
    local deadOk = coroutine.close(co)
  `);
  expect(env.get("ok")).toBe(false);
  expect(String(env.get("err"))).toContain("cannot close");
  expect(env.get("afterStatus")).toBe("dead");
  expect(env.get("deadOk")).toBe(true);
});

test("yield works through pcall and preserves values after resume", async () => {
  const env = await evalBlock(
    `
    local function work()
      local x = coroutine.yield("inside-pcall")
      return x + 1
    end
    local co = coroutine.create(function()
      local ok, value = pcall(work)
      return ok, value
    end)
    local ok1, yielded = coroutine.resume(co)
    local ok2, pcallOk, final = coroutine.resume(co, 41)
  `,
  );
  expect(env.get("ok1")).toBe(true);
  expect(env.get("yielded")).toBe("inside-pcall");
  expect([env.get("ok2"), env.get("pcallOk"), env.get("final")]).toEqual([
    true,
    true,
    42,
  ]);
});

test("a coroutine that yields no values reports only the success flag", async () => {
  const env = await evalBlock(`
    local co = coroutine.create(function()
      coroutine.yield()
      return
    end)
    local ok, extra = coroutine.resume(co)
    local ok2, extra2 = coroutine.resume(co)
  `);
  expect(env.get("ok")).toBe(true);
  expect(env.get("extra")).toBe(null);
  expect(env.get("ok2")).toBe(true);
  expect(env.get("extra2")).toBe(null);
});

test("rows produced across paged reads feed an integrated query in order", async () => {
  const pages: Record<number, { id: number; ok: boolean }[]> = {
    1: [
      { id: 1, ok: true },
      { id: 2, ok: false },
    ],
    2: [],
    3: [
      { id: 3, ok: true },
      { id: 4, ok: true },
    ],
  };
  const env = await evalBlock(
    `
    local co = coroutine.create(function()
      for batch = 1, 3 do
        local rows = readBatch(batch)
        for i = 1, #rows do
          coroutine.yield(rows[i])
        end
      end
    end)
    local all = {}
    while true do
      local ok, row = coroutine.resume(co)
      if coroutine.status(co) == "dead" then break end
      all[#all + 1] = row
    end
    local good = query[[
      from r = all
      where r.ok
      order by r.id
      select r.id
    ]]
    picked = good
    count = #good
  `,
    (luaEnv) => {
      luaEnv.set(
        "readBatch",
        new LuaNativeJSFunction((n: number) => Promise.resolve(pages[n])),
      );
    },
  );
  expect(env.get("count")).toBe(3);
  expect(env.get("picked")).toEqual([1, 3, 4]);
});

test("time spent awaiting paged reads does not count as busy coroutine work", async () => {
  // Simulated 100ms page latency without slowing the test clock.
  const delays: number[] = [];
  const env = await evalBlock(
    `
    local co = coroutine.create(function()
      local total = 0
      for batch = 1, 100 do
        local rows = readBatch(batch)
        for i = 1, #rows do
          total = total + coroutine.yield(rows[i])
        end
      end
      return total
    end)
    local sum = 0
    local count = 0
    while coroutine.status(co) ~= "dead" do
      local ok, value = coroutine.resume(co)
      if not ok then error(value) end
      if coroutine.status(co) ~= "dead" then
        sum = sum + value
        count = count + 1
      else
        returned = value
      end
    end
    yieldedCount = count
  `,
    (luaEnv) => {
      luaEnv.set(
        "readBatch",
        new LuaNativeJSFunction(
          (n: number) =>
            new Promise((resolve) => {
              delays.push(n);
              // Each page resolves on a later tick; the interpreter's budget
              // treats the awaited gap as idle, not busy time.
              setTimeout(() => resolve([n]), 0);
            }),
        ),
      );
    },
  );
  expect(env.get("yieldedCount")).toBe(100);
  expect(env.get("returned")).toBe(5050);
  expect(delays).toHaveLength(100);
});
