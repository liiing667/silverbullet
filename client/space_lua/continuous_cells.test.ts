import { afterEach, expect, test } from "vitest";
import { LuaBuiltinFunction, LuaEnv } from "./runtime.ts";
import { luaBuildStandardEnv } from "./stdlib.ts";
import {
  clearContinuousCellEnvs,
  markContinuousCellsPending,
  parseContinuousCells,
  updateContinuousCells,
  type ContinuousCellsOptions,
} from "./continuous_cells.ts";

afterEach(() => clearContinuousCellEnvs());

function block(code: string, id?: string): string {
  return `\`\`\`page-lua${id ? ` id="${id}"` : ""}\n${code}\n\`\`\``;
}

function envWith(extra: Record<string, LuaBuiltinFunction> = {}): LuaEnv {
  const env = luaBuildStandardEnv();
  for (const [name, fn] of Object.entries(extra)) env.setLocal(name, fn);
  return env;
}

function options(env = envWith()): ContinuousCellsOptions {
  return { env, sourcePage: "Cells" };
}

test("parses code, confirmed result and state from a note", () => {
  const text = [
    block("x = 1", "one"),
    '<!--#cell-result id="one" state="confirmed" code="abc" -->',
    "1",
    "<!--/cell-result-->",
  ].join("\n");
  const parsed = parseContinuousCells(text);
  expect(parsed.cells).toHaveLength(1);
  expect(parsed.cells[0].id).toBe("one");
  expect(parsed.cells[0].code).toBe("x = 1");
  expect(parsed.cells[0].status).toBe("pending");
  expect(parsed.cells[0].result?.status).toBe("confirmed");
  expect(parsed.cells[0].result?.body).toBe("1");
});

test("cells share a page environment and later cells see earlier results", async () => {
  const result = await updateContinuousCells(
    `${block("x = 2")}\n\n${block("return x * 3")}`,
    options(),
  );
  const cells = parseContinuousCells(result.text).cells;
  expect(cells[0].result?.body).toBe("2");
  expect(cells[1].result?.body).toBe("6");
  expect(cells[1].result?.reads).toContain("x");
});

test("a named cell's returned value is readable by the next cell", async () => {
  const result = await updateContinuousCells(
    `${block("return 5", "answer")}\n\n${block("return answer + 1", "next")}`,
    options(),
  );
  const cells = parseContinuousCells(result.text).cells;
  expect(cells[0].result?.body).toBe("5");
  expect(cells[1].result?.body).toBe("6");
});

test("changing one cell only reevaluates its readers; unrelated results stay", async () => {
  const text = [
    block("base = 1", "base"),
    block("return base + 1", "uses-base"),
    block("return 41", "independent"),
  ].join("\n\n");
  let writes = 0;
  const firstEnv = envWith({
    bump: new LuaBuiltinFunction(() => {
      writes++;
      return 0;
    }),
  });
  const first = await updateContinuousCells(
    `${text}\n\n${block("bump() return 41", "independent-write")}`,
    { ...options(firstEnv), sourcePage: "Cells" },
  );
  expect(writes).toBe(1);
  const independentBefore = parseContinuousCells(first.text).cells.find(
    (cell) => cell.id === "independent-write",
  )!;
  expect(independentBefore.result?.status).toBe("confirmed");

  const secondEnv = envWith({
    bump: new LuaBuiltinFunction(() => {
      writes++;
      return 0;
    }),
  });
  const second = await updateContinuousCells(
    first.text.replace("base = 1", "base = 5"),
    options(secondEnv),
  );
  const cells = parseContinuousCells(second.text).cells;
  expect(cells.find((cell) => cell.id === "base")?.result?.body).toBe("5");
  expect(cells.find((cell) => cell.id === "uses-base")?.result?.body).toBe("6");
  expect(cells.find((cell) => cell.id === "independent")?.result?.body).toBe(
    "41",
  );
  // The unrelated external write was not repeated.
  expect(writes).toBe(1);
  expect(second.evaluated.sort()).toEqual(["base", "uses-base"]);
});

test("a failed external read is marked and never keeps the old result", async () => {
  let fail = false;
  const read = new LuaBuiltinFunction(() => {
    if (fail) throw new Error("network unavailable");
    return 7;
  });
  const env = envWith({ read });
  const first = await updateContinuousCells(
    `${block("value = read() return value")}\n\n${block("return value + 1")}`,
    options(env),
  );
  expect(parseContinuousCells(first.text).cells[1].result?.body).toBe("8");

  fail = true;
  const second = await updateContinuousCells(
    first.text.replace("value = read() return value", "value = read() return value"),
    options(env),
  );
  // Same code is confirmed, so it is restored without asking the external
  // source again.
  expect(parseContinuousCells(second.text).cells[1].result?.body).toBe("8");
  expect(second.evaluated).toEqual([]);

  // A changed reader that calls the failing source now gets an explicit
  // failure, not the old 8.
  const third = await updateContinuousCells(
    second.text.replace("return value + 1", "return read() + value"),
    options(env),
  );
  const failed = parseContinuousCells(third.text).cells[1];
  expect(failed.result?.status).toBe("failed");
  expect(failed.result?.body).toContain("network unavailable");
  expect(failed.result?.body).not.toContain("8");
});

test("a confirmed page reopens without repeating independent external writes", async () => {
  let writes = 0;
  const env = envWith({
    write: new LuaBuiltinFunction(() => {
      writes++;
      return null;
    }),
  });
  const first = await updateContinuousCells(
    block("write() return 1", "write-once"),
    options(env),
  );
  expect(writes).toBe(1);

  // Simulate closing and reopening: fresh environment, only the persisted
  // text is available.
  const reopened = await updateContinuousCells(first.text, options(envWith({
    write: new LuaBuiltinFunction(() => {
      writes++;
      return null;
    }),
  })));
  expect(writes).toBe(1);
  expect(reopened.evaluated).toEqual([]);
  expect(parseContinuousCells(reopened.text).cells[0].result?.status).toBe(
    "confirmed",
  );
});

test("moving an unchanged cell does not recompute it", async () => {
  const first = await updateContinuousCells(
    [block("a = 1", "a"), block("return a + 1", "b")].join("\n\n"),
    options(envWith()),
  );
  const parsed = parseContinuousCells(first.text);
  const aText = first.text.slice(parsed.cells[0].start, parsed.cells[0].end);
  const aResult = first.text.slice(
    parsed.cells[0].result!.start,
    parsed.cells[0].result!.end,
  );
  const bText = first.text.slice(parsed.cells[1].start, parsed.cells[1].end);
  const bResult = first.text.slice(
    parsed.cells[1].result!.start,
    parsed.cells[1].result!.end,
  );
  const moved = `${bText}\n${bResult}\n\ntext\n\n${aText}\n${aResult}`;
  const second = await updateContinuousCells(moved, options(envWith()));
  expect(second.evaluated).toEqual([]);
});

test("dynamic branches and functions are tracked by their actual reads", async () => {
  const text = [
    block("a = 1", "a"),
    block("b = 2", "b"),
    block(
      "function pick(flag) if flag then return a else return b end end",
      "pick",
    ),
    block("return pick(true)", "out"),
  ].join("\n\n");
  const first = await updateContinuousCells(text, options(envWith()));
  const out = parseContinuousCells(first.text).cells.find(
    (cell) => cell.id === "out",
  )!;
  expect(out.result?.body).toBe("1");
  expect(out.result?.reads).toEqual(expect.arrayContaining(["pick", "a"]));

  const second = await updateContinuousCells(
    first.text.replace("a = 1", "a = 9"),
    options(envWith()),
  );
  const cells = parseContinuousCells(second.text).cells;
  expect(cells.find((cell) => cell.id === "a")?.result?.body).toBe("9");
  expect(cells.find((cell) => cell.id === "out")?.result?.body).toBe("9");
  // `pick` is a function, which cannot be restored from the note; it is
  // replayed when `out` calls it. The unrelated `b` is not touched.
  expect(second.evaluated.sort()).toEqual(["a", "out", "pick"]);
});

test("a branch that starts writing another global updates its readers", async () => {
  const first = await updateContinuousCells(
    [
      block("flag = true", "flag"),
      block("if flag then x = 1 else y = 2 end", "branch"),
      block("return x", "out"),
    ].join("\n\n"),
    options(envWith()),
  );
  expect(parseContinuousCells(first.text).cells.find((c) => c.id === "out")
    ?.result?.body).toBe("1");
  const second = await updateContinuousCells(
    first.text.replace("flag = true", "flag = false"),
    options(envWith()),
  );
  const out = parseContinuousCells(second.text).cells.find(
    (c) => c.id === "out",
  )!;
  // `x` is no longer defined, so the stale "1" must not survive.
  expect(out.result?.status).toBe("confirmed");
  expect(out.result?.body).toBe("");
  expect(second.evaluated.sort()).toEqual(["branch", "flag", "out"]);
});

test("a changed cell is tagged pending before the next evaluation", () => {
  const text = [
    block("x = 1", "x"),
    '<!--#cell-result id="x" state="confirmed" code="old" value="b2lk" -->',
    "1",
    "<!--/cell-result-->",
  ].join("\n");
  const marked = markContinuousCellsPending(text);
  const result = parseContinuousCells(marked.text).cells[0].result!;
  expect(marked.pending).toEqual(["x"]);
  expect(result.status).toBe("pending");
  expect(result.body).toBe("1");
  expect(result.value).toBeUndefined();
});

test("result bodies are capped by UTF-8 bytes, not JavaScript string length", async () => {
  const result = await updateContinuousCells(block('return "x"', "big"), {
    env: envWith(),
    sourcePage: "Cells",
    maxResultBytes: 128,
    render: async () => "é".repeat(200),
  });
  const body = parseContinuousCells(result.text).cells[0].result?.body ?? "";
  expect(new TextEncoder().encode(body).length).toBeLessThanOrEqual(128);
  expect(body).toContain("truncated");
});

test("deleting a writer invalidates its remaining readers and removes the orphan marker", async () => {
  const base = block("x = 1", "base");
  const uses = block("return (x or 0) + 1", "uses");
  const independent = block("return 41", "independent");
  const first = await updateContinuousCells(
    [base, uses, independent].join("\n\n"),
    options(envWith()),
  );
  expect(
    parseContinuousCells(first.text).cells.find((c) => c.id === "uses")?.result
      ?.body,
  ).toBe("2");

  const parsedFirst = parseContinuousCells(first.text);
  const baseCell = parsedFirst.cells.find((cell) => cell.id === "base")!;
  const codeOnly = first.text.slice(baseCell.start, baseCell.end);
  const afterDelete = first.text.replace(codeOnly, "");
  const second = await updateContinuousCells(afterDelete, options(envWith()));
  const parsedSecond = parseContinuousCells(second.text);

  expect(parsedSecond.cells.map((cell) => cell.id)).toEqual([
    "uses",
    "independent",
  ]);
  expect(parsedSecond.orphans).toHaveLength(0);
  expect(
    parsedSecond.cells.find((cell) => cell.id === "uses")?.result?.body,
  ).toBe("1");
  expect(
    parsedSecond.cells.find((cell) => cell.id === "independent")?.result?.body,
  ).toBe("41");
  expect(second.evaluated).toEqual(["uses"]);
});

test("a table of dynamically selected source functions is rebuilt after reopen", async () => {
  const text = [
    block('function source_a() return "A" end', "src-a"),
    block('function source_b() return "B" end', "src-b"),
    block("sources = { a = source_a, b = source_b }", "sources"),
    block('choice = "a"', "choice"),
    block("return sources[choice]()", "out"),
  ].join("\n\n");

  const first = await updateContinuousCells(text, options(envWith()));
  expect(
    parseContinuousCells(first.text).cells.find((c) => c.id === "out")?.result
      ?.body,
  ).toBe("A");

  const changed = first.text.replace('choice = "a"', 'choice = "b"');
  const second = await updateContinuousCells(changed, options(envWith()));
  const out = parseContinuousCells(second.text).cells.find(
    (cell) => cell.id === "out",
  )!;
  expect(out.result?.status).toBe("confirmed");
  expect(out.result?.body).toBe("B");
  expect(second.evaluated).toContain("choice");
  expect(second.evaluated).toContain("out");
  expect(second.evaluated).toContain("sources");
  expect(second.evaluated).toContain("src-b");
});

test("document order chooses the nearest preceding writer for a shared global", async () => {
  const text = [
    block("x = 1", "a1"),
    block("return x", "a2"),
    block("x = 2", "a3"),
  ].join("\n\n");
  const first = await updateContinuousCells(text, options(envWith()));
  const cells = parseContinuousCells(first.text).cells;
  expect(cells.find((c) => c.id === "a2")?.result?.body).toBe("1");
  expect(cells.find((c) => c.id === "a3")?.result?.body).toBe("2");

  const changed = first.text.replace("x = 1", "x = 10");
  const second = await updateContinuousCells(changed, options(envWith()));
  const updated = parseContinuousCells(second.text).cells;
  expect(updated.find((c) => c.id === "a1")?.result?.body).toBe("10");
  expect(updated.find((c) => c.id === "a2")?.result?.body).toBe("10");
  expect(updated.find((c) => c.id === "a3")?.result?.body).toBe("2");
});
