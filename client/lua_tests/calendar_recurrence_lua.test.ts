// @vitest-environment happy-dom
import { beforeAll, beforeEach, expect, test } from "vitest";
import { setupTableEnv, type TableEnv } from "./table_lua_test_util.ts";

let env: TableEnv;

async function setEventSchema() {
  const schemas = await env.lua(`
    out = {
      event = {
        type = "object",
        properties = {
          start = schema.dateTime { allowDate = true, title = "Start" },
          ["end"] = schema.dateTime { allowDate = true, title = "End" },
          allDay = schema.boolean(),
        },
      },
    }
  `);
  env.setSchema("event", schemas.event);
}

beforeAll(async () => {
  env = await setupTableEnv();
});

beforeEach(() => {
  env.reset();
});

test("normalizes weekly/monthly rules and expands month-end and interval dates", async () => {
  const r = await env.lua(`
    local weekly, werr = calendarKit.recurrence.normalizeRule({
      freq = "weekly", interval = 2, byWeekday = { 6, 0, 3 }, timeZone = "UTC",
    })
    local monthly, merr = calendarKit.recurrence.normalizeRule({
      freq = "monthly", byMonthDay = -1, timeZone = "UTC",
    })
    local feb = calendarKit.recurrence.candidateDates(monthly, "2026-01-31", "2026-02-01", "2026-04-30")
    local weeklyDates = calendarKit.recurrence.candidateDates(weekly, "2026-01-05", "2026-01-05", "2026-02-01")
    out = {
      weeklyWeekdays = weekly.byWeekday,
      weeklyInterval = weekly.interval,
      monthlyDay = monthly.byMonthDay,
      errors = { werr, merr },
      monthEnds = {},
      weeklyDates = {},
    }
    for _, x in ipairs(feb) do out.monthEnds[#out.monthEnds + 1] = x.date end
    for _, x in ipairs(weeklyDates) do out.weeklyDates[#out.weeklyDates + 1] = x.date end
  `);

  expect(r.errors).toEqual([null, null]);
  expect(r.weeklyWeekdays).toEqual([0, 3, 6]);
  expect(r.monthEnds).toEqual(["2026-02-28", "2026-03-31", "2026-04-30"]);
  // Anchor Monday 2026-01-05; sorted BYDAY includes Sunday/Wednesday/Saturday.
  // Interval 2 keeps the anchor week and the week beginning 2026-01-19.
  expect(r.weeklyDates).toEqual([
    "2026-01-05", // Monday anchor
    "2026-01-07", // Wednesday
    "2026-01-10", // Saturday
    "2026-01-11", // Sunday
    "2026-01-21", // Wednesday in second included week
    "2026-01-24", // Saturday
    "2026-01-25", // Sunday
  ]);
});

test("uses the rule time zone across DST and different browser wall-clock zones", async () => {
  const r = await env.lua(`
    local winter = calendarKit.recurrence.zonedRfc("America/New_York", {
      year = 2026, month = 1, day = 5, hour = 9, min = 0, sec = 0,
    })
    local dst = calendarKit.recurrence.zonedRfc("America/New_York", {
      year = 2026, month = 3, day = 8, hour = 9, min = 0, sec = 0,
    })
    local shanghai = calendarKit.recurrence.zonedRfc("Asia/Shanghai", {
      year = 2026, month = 3, day = 8, hour = 9, min = 0, sec = 0,
    })
    local parsed = calendarKit.recurrence.zonedParts("America/New_York",
      date.parse("2026-03-08T13:00:00Z").epoch)
    out = { winter = winter, dst = dst, shanghai = shanghai, nyWallAtUtc13 = string.format(
      "%04d-%02d-%02d %02d:%02d", parsed.year, parsed.month, parsed.day, parsed.hour, parsed.min) }
  `);

  expect(r.winter).toBe("2026-01-05T09:00:00-05:00");
  expect(r.dst).toBe("2026-03-08T09:00:00-04:00");
  expect(r.shanghai).toBe("2026-03-08T09:00:00+08:00");
  // 13:00 UTC is 09:00 EDT on DST start day.
  expect(r.nyWallAtUtc13).toBe("2026-03-08 09:00");
});

test("materializes only the visible month, applies skip and move exceptions, and never duplicates", async () => {
  await setEventSchema();
  const r = await env.lua(`
    local item = {
      ref = "Notes/Weekly", tag = "page", tags = { "event" }, name = "Weekly",
      start = "2026-01-05T09:00",
      recurrence = { freq = "weekly", timeZone = "America/New_York" },
      recurrenceExceptions = {
        { date = "2026-03-09", action = "skip" },
        { date = "2026-03-16", action = "move", start = "2026-03-17T10:30:00-04:00",
          ["end"] = "2026-03-17T11:30:00-04:00" },
      },
    }
    local resolved = calendarKit.dates.resolveEntries({ item }, "event", { start = "start" }, nil)
    local grid = calendarKit.grid.monthGrid("2026-03-01", 1)
    local view = calendarKit.recurrence.materializeView(resolved, grid)
    local byDate = {}
    local occurrences = {}
    for _, e in ipairs(view.entries) do
      if e.recurrenceOccurrence then
        byDate[e.startDay] = (byDate[e.startDay] or 0) + 1
        occurrences[#occurrences + 1] = {
          key = e.entryKey, date = e.occurrenceDate, startDay = e.startDay,
          startMin = e.startMin, exceptionDate = e.exception and e.exception.date or nil,
          action = e.exception and e.exception.action or nil,
        }
      end
    end
    local keys = {}
    local duplicate = false
    for _, o in ipairs(occurrences) do
      if keys[o.key] then duplicate = true end
      keys[o.key] = true
    end
    out = {
      total = #occurrences,
      duplicate = duplicate,
      byDate = byDate,
      occurrences = occurrences,
      originalRule = item.recurrence,
      originalStart = item.start,
      exceptions = item.recurrenceExceptions,
    }
  `);

  // Six Monday dates in the six-week March grid; one skip leaves five cards,
  // while the moved 2026-03-16 occurrence is rendered on 2026-03-17.
  expect(r.total).toBe(5);
  expect(r.duplicate).toBe(false);
  expect(r.byDate["2026-03-09"]).toBeUndefined();
  expect(r.byDate["2026-03-16"]).toBeUndefined();
  expect(r.byDate["2026-03-17"]).toBe(1);
  const moved = r.occurrences.find((o: { exceptionDate?: string }) => o.exceptionDate === "2026-03-16");
  expect(moved).toMatchObject({ startDay: "2026-03-17", startMin: 630, action: "move" });
  // The source note object remains untouched by expansion.
  expect(r.originalRule).toMatchObject({ freq: "weekly", timeZone: "America/New_York" });
  expect(r.originalStart).toBe("2026-01-05T09:00");
  expect(r.exceptions).toHaveLength(2);
});

test("one-occurrence drag writes only recurrenceExceptions; whole-series shift writes original dates", async () => {
  await setEventSchema();
  const writes = await env.lua(`
    local item = {
      ref = "Notes/Scope", tag = "page", tags = { "event" }, name = "Scope",
      start = "2026-01-05T09:00", ["end"] = "2026-01-05T10:00",
      recurrence = { freq = "weekly", timeZone = "UTC" },
    }
    local overlay = dataKit.overlay.new()
    local resolved = calendarKit.dates.resolveEntries({ item }, "event", { start = "start" }, overlay.view)
    local grid = calendarKit.grid.monthGrid("2026-03-01", 1)
    local view = calendarKit.recurrence.materializeView(resolved, grid)
    local occ
    for _, e in ipairs(view.entries) do
      if e.occurrenceDate == "2026-03-02" then occ = e end
    end

    local singleChanges = calendarKit.plans.planMonthDrop(occ, "2026-03-10")
    local commit = calendarKit.drag.committer(overlay, function() end)
    local singleOk = commit(item, singleChanges)

    -- Simulate the refreshed overlay view and build a group edit from the new card.
    local refreshed = calendarKit.dates.resolveEntries({ item }, "event", { start = "start" }, overlay.view)
    local view2 = calendarKit.recurrence.materializeView(refreshed, grid)
    local occ2
    for _, e in ipairs(view2.entries) do
      if e.occurrenceDate == "2026-03-02" then occ2 = e end
    end
    local groupChanges = calendarKit.recurrence.planGroupShift(occ2, 7)
    local groupOk = commit(item, groupChanges)

    out = {
      singleOk = singleOk,
      groupOk = groupOk,
      singleChanges = singleChanges,
      groupChanges = groupChanges,
      itemAfter = item,
      shownAfterOverlay = overlay.view(item),
    }
  `);

  expect(writes.singleOk).toBe(true);
  expect(writes.groupOk).toBe(true);
  expect(writes.singleChanges).toHaveLength(1);
  expect(writes.singleChanges[0][1]).toBe("recurrenceExceptions");
  const patch = env.updatesLog[0].patch;
  expect(patch.recurrenceExceptions).toHaveLength(1);
  expect(patch.recurrenceExceptions[0]).toMatchObject({
    date: "2026-03-02",
    action: "move",
    start: "2026-03-10T09:00:00+00:00",
    end: "2026-03-10T10:00:00+00:00",
  });
  expect(patch.start).toBeUndefined();
  expect(patch.recurrence).toBeUndefined();

  // The second commit is the explicit whole-series operation and writes the
  // original start/end attributes, not another exception.
  const groupPatch = env.updatesLog[1].patch;
  expect(groupPatch.start).toBe("2026-01-12T09:00:00+00:00");
  expect(groupPatch.end).toBe("2026-01-12T10:00:00+00:00");
  expect(groupPatch.recurrenceExceptions).toBeUndefined();
  expect(writes.itemAfter.recurrence).toMatchObject({ freq: "weekly", timeZone: "UTC" });
  expect(writes.shownAfterOverlay.recurrenceExceptions[0].date).toBe("2026-03-02");
});

test("1000 open-ended weekly series render a far future month window quickly and without duplicates", async () => {
  await setEventSchema();
  const r = await env.lua(`
    local items = {}
    for i = 1, 1000 do
      items[i] = {
        ref = "Weekly/" .. tostring(i), tag = "page", tags = { "event" },
        name = "Weekly " .. tostring(i), start = "2026-01-05",
        recurrence = { freq = "weekly", timeZone = "UTC" },
      }
    end
    local resolved = calendarKit.dates.resolveEntries(items, "event", { start = "start" }, nil)
    local grid = calendarKit.grid.monthGrid("2099-06-15", 1)
    local mondays = 0
    for _, d in ipairs(calendarKit.recurrence.gridDays(grid)) do
      if date.parse(d.ymd).weekday == 1 then mondays = mondays + 1 end
    end
    local t0 = os.clock()
    local view = calendarKit.recurrence.materializeView(resolved, grid)
    local elapsed = os.clock() - t0
    local seen, duplicates, perRule = {}, 0, 0
    for _, e in ipairs(view.entries) do
      if e.recurrenceOccurrence then
        perRule = perRule + 1
        if seen[e.entryKey] then duplicates = duplicates + 1 end
        seen[e.entryKey] = true
      end
    end
    out = {
      rules = #resolved.entries,
      gridDays = #calendarKit.recurrence.gridDays(grid),
      mondays = mondays,
      occurrences = perRule,
      duplicates = duplicates,
      elapsedMs = elapsed * 1000,
    }
  `);

  expect(r.rules).toBe(1000);
  expect(r.mondays).toBeGreaterThanOrEqual(4);
  expect(r.occurrences).toBe(1000 * r.mondays);
  expect(r.duplicates).toBe(0);
  // The task's strict one-second SLA is measured by the external performance
  // harness; this unit assertion only guards against an accidental quadratic
  // or full-series expansion regression.
  expect(r.elapsedMs).toBeLessThan(5000);
});
