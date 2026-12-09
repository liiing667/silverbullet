---
description: Recurrence rules, time-zone wall-clock math, bounded occurrence expansion and per-occurrence exceptions for the calendar widget.
---
Recurring schedules for `widgets.calendar`: weekly and monthly rules, schedule time zones, skipped and independently modified occurrences, and view-window expansion. Internal implementation of `widgets.calendar`. Not a public API: it may change without notice.

A note object may carry:

* `recurrence` — a rule table `{ freq = "weekly"|"monthly", interval? = n, byWeekday? = { 0..6 }, byMonthDay? = n, until? = "YYYY-MM-DD", count? = n, timeZone? = "IANA zone" }`.
* `recurrenceExceptions` — an array of exception records `{ date = "YYYY-MM-DD", action = "skip"|"move", start?, end?, allDay? }`. `date` is the original occurrence's local day in the rule's time zone. A `skip` hides that occurrence; a `move` overrides only that occurrence.

The calendar expands only the visible grid window. It never materializes an open-ended series from 2026 through 2099 up front.

```space-lua
-- priority: 25
calendarKit = calendarKit or {}

local recurrence = {}
calendarKit.recurrence = recurrence

local MAX_WINDOW_DAYS = 40000
local MAX_OCCURRENCES = 200000

-- ---------------------------------------------------------------------------
-- Time zones. All recurrence dates/times are wall-clock values in rule.timeZone.
-- ---------------------------------------------------------------------------

local zoneFormatterCache = {}

function recurrence.localZone()
  local ok, name = pcall(function()
    return js.window.Intl.DateTimeFormat().resolvedOptions().timeZone
  end)
  if ok and type(name) == "string" and name ~= "" then return name end
  return "UTC"
end

local function getFormatter(zone)
  zone = zone or recurrence.localZone()
  local cached = zoneFormatterCache[zone]
  if cached ~= nil then return cached end
  local formatter = js.new(js.window.Intl.DateTimeFormat, "en-US", {
    timeZone = zone,
    hour12 = false,
    year = "numeric",
    month = "2-digit",
    day = "2-digit",
    hour = "2-digit",
    minute = "2-digit",
    second = "2-digit",
  })
  zoneFormatterCache[zone] = formatter
  return formatter
end

function recurrence.zoneKnown(zone)
  if zone == nil or zone == "" then return true end
  local ok = pcall(getFormatter, zone)
  return ok == true
end

local function pad2(n)
  n = math.floor(tonumber(n) or 0)
  if n < 0 then n = 0 end
  return string.format("%02d", n)
end

local function ymdOf(parts)
  return string.format("%04d-%s-%s", parts.year, pad2(parts.month), pad2(parts.day))
end

local function sameWall(a, b)
  return a.year == b.year and a.month == b.month and a.day == b.day
    and (a.hour or 0) == (b.hour or 0) and (a.min or 0) == (b.min or 0)
    and (a.sec or 0) == (b.sec or 0)
end

-- Wall-clock parts in `zone` for epoch seconds.
function recurrence.zonedParts(zone, epochSeconds)
  zone = zone or recurrence.localZone()
  local formatter = getFormatter(zone)
  local dateObj = js.new(js.window.Date, math.floor(tonumber(epochSeconds) or 0) * 1000)
  local parts = js.tolua(formatter.formatToParts(dateObj))
  local out = {}
  for i = 1, #parts do
    local part = parts[i]
    if part ~= nil and part.type ~= "literal" then
      out[part.type] = tonumber(part.value)
    end
  end
  -- Some ICU versions render midnight as hour "24"; normalize it to next day 00:00.
  if out.hour == 24 then
    local nextDay = date.add(ymdOf(out), { days = 1 })
    local parsed = date.parse(nextDay)
    out.year, out.month, out.day = parsed.year, parsed.month, parsed.day
    out.hour, out.minute, out.second = 0, out.minute or 0, out.second or 0
  end
  return {
    year = out.year,
    month = out.month,
    day = out.day,
    hour = out.hour or 0,
    min = out.minute or 0,
    sec = out.second or 0,
  }
end

local function civilUtcSeconds(parts)
  return math.floor(js.window.Date.UTC(
    parts.year, parts.month - 1, parts.day,
    parts.hour or 0, parts.min or 0, parts.sec or 0
  ) / 1000)
end

-- East-positive UTC offset in minutes at an instant in `zone`.
function recurrence.offsetMinutesAt(zone, epochSeconds)
  local wall = recurrence.zonedParts(zone, epochSeconds)
  return math.floor((civilUtcSeconds(wall) - math.floor(epochSeconds)) / 60 + 0.5)
end

-- Epoch seconds for wall-clock parts in `zone`. DST gaps jump forward and folds
-- keep the first interpretation; the callers work in whole minutes/days.
function recurrence.zonedToEpoch(zone, parts)
  zone = zone or recurrence.localZone()
  local guess = civilUtcSeconds(parts)
  local offset = recurrence.offsetMinutesAt(zone, guess)
  local candidate = guess - offset * 60
  local rendered = recurrence.zonedParts(zone, candidate)
  if not sameWall(rendered, parts) then
    offset = recurrence.offsetMinutesAt(zone, candidate)
    candidate = guess - offset * 60
  end
  return candidate
end

-- RFC 3339 string carrying the offset in effect for the requested wall time.
function recurrence.zonedRfc(zone, parts)
  zone = zone or recurrence.localZone()
  local normalized = {
    year = parts.year, month = parts.month, day = parts.day,
    hour = parts.hour or 0, min = parts.min or 0, sec = parts.sec or 0,
  }
  if normalized.hour >= 24 then
    local shifted = recurrence.shiftWall(normalized, 0, normalized.hour * 60 + normalized.min)
    normalized = shifted
  end
  local epoch = recurrence.zonedToEpoch(zone, normalized)
  local offset = recurrence.offsetMinutesAt(zone, epoch)
  local sign = offset < 0 and "-" or "+"
  local abs = math.abs(offset)
  return string.format(
    "%04d-%s-%sT%s:%s:%s%s%s:%s",
    normalized.year, pad2(normalized.month), pad2(normalized.day),
    pad2(normalized.hour), pad2(normalized.min), pad2(normalized.sec),
    sign, pad2(math.floor(abs / 60)), pad2(abs % 60)
  )
end

-- Shift civil wall time by whole days and/or elapsed minutes. Calendar fields,
-- not absolute milliseconds, are shifted so a 09:00 meeting stays 09:00 across DST.
function recurrence.shiftWall(parts, deltaDays, deltaMinutes)
  local startMin = (parts.hour or 0) * 60 + (parts.min or 0) + (deltaMinutes or 0)
  local dayShift = (deltaDays or 0) + math.floor(startMin / 1440)
  local minuteOfDay = startMin % 1440
  if minuteOfDay < 0 then
    minuteOfDay = minuteOfDay + 1440
    dayShift = dayShift - 1
  end
  local ymd = date.add(ymdOf(parts), { days = dayShift })
  local parsed = date.parse(ymd)
  return {
    year = parsed.year,
    month = parsed.month,
    day = parsed.day,
    hour = math.floor(minuteOfDay / 60),
    min = minuteOfDay % 60,
    sec = parts.sec or 0,
  }
end

-- ---------------------------------------------------------------------------
-- Validation/normalization
-- ---------------------------------------------------------------------------

local VALID_FREQ = { weekly = true, monthly = true }

local function isWhole(v)
  return type(v) == "number" and v == math.floor(v) and not (v ~= v)
end

local WEEKDAY_CODES = { SU = 0, MO = 1, TU = 2, WE = 3, TH = 4, FR = 5, SA = 6 }

-- Also accept a compact RFC 5545-style rule string (FREQ=WEEKLY;BYDAY=MO,WE).
local function parseRuleString(text)
  local rule = {}
  for part in string.gmatch(tostring(text), "[^;]+") do
    local key, value = string.match(part, "^%s*([A-Za-z]+)%s*=%s*(.-)%s*$")
    if key and value ~= nil then
      key = string.upper(key)
      if key == "FREQ" then
        rule.freq = string.lower(value)
      elseif key == "INTERVAL" or key == "COUNT" then
        rule[key == "COUNT" and "count" or "interval"] = tonumber(value)
      elseif key == "BYDAY" then
        local days = {}
        for code in string.gmatch(value, "[A-Za-z]+") do
          local wd = WEEKDAY_CODES[string.upper(code)]
          if wd ~= nil then days[#days + 1] = wd end
        end
        rule.byWeekday = days
      elseif key == "BYMONTHDAY" then
        local first = string.match(value, "%-?%d+")
        rule.byMonthDay = tonumber(first)
      elseif key == "UNTIL" then
        if string.match(value, "^%d%d%d%d%d%d%d%d") then
          rule.until = string.sub(value, 1, 4) .. "-" .. string.sub(value, 5, 6) .. "-" .. string.sub(value, 7, 8)
        else
          rule.until = value
        end
      elseif key == "TZID" then
        rule.timeZone = value
      end
    end
  end
  return rule
end

function recurrence.normalizeRule(raw)
  if raw == nil then return nil end
  if type(raw) == "string" then raw = parseRuleString(raw) end
  if type(raw) ~= "table" then
    return nil, "recurrence must be a table"
  end
  raw = {
    freq = raw.freq or raw.frequency,
    interval = raw.interval,
    byWeekday = raw.byWeekday or raw.weekdays or raw.byDays,
    byMonthDay = raw.byMonthDay or raw.monthDay,
    until = raw.until or raw.untilDate or raw.endDate,
    count = raw.count,
    timeZone = raw.timeZone or raw.timezone or raw.tz or raw.zone,
    anchor = raw.anchor or raw.startDate or raw.start,
  }
  local freq = raw.freq
  if not VALID_FREQ[freq] then
    return nil, 'recurrence.freq must be "weekly" or "monthly"'
  end

  local rule = { freq = freq }
  if raw.interval ~= nil then
    if not isWhole(raw.interval) or raw.interval < 1 or raw.interval > 1000 then
      return nil, "recurrence.interval must be a positive whole number"
    end
    rule.interval = raw.interval
  end
  rule.interval = rule.interval or 1

  if freq == "weekly" then
    if raw.byWeekday ~= nil then
      if type(raw.byWeekday) ~= "table" or #raw.byWeekday == 0 then
        return nil, "recurrence.byWeekday must be a non-empty list of weekdays (0-6)"
      end
      local days, seen = {}, {}
      for i = 1, #raw.byWeekday do
        local wd = raw.byWeekday[i]
        if not isWhole(wd) or wd < 0 or wd > 6 then
          return nil, "recurrence.byWeekday must contain weekdays 0 (Sunday) to 6 (Saturday)"
        end
        if not seen[wd] then
          seen[wd] = true
          days[#days + 1] = wd
        end
      end
      table.sort(days)
      rule.byWeekday = days
    end
  elseif raw.byWeekday ~= nil then
    return nil, "recurrence.byWeekday only applies to weekly rules"
  end

  if freq == "monthly" then
    if raw.byMonthDay ~= nil then
      local d = raw.byMonthDay
      if not isWhole(d) or d == 0 or d < -31 or d > 31 then
        return nil, "recurrence.byMonthDay must be -31..-1 or 1..31"
      end
      rule.byMonthDay = d
    end
  end

  if raw.until ~= nil then
    if not date.isDate(raw.until) then
      return nil, 'recurrence.until must be a "YYYY-MM-DD" date'
    end
    rule.until = raw.until
  end
  if raw.count ~= nil then
    if not isWhole(raw.count) or raw.count < 1 or raw.count > 100000 then
      return nil, "recurrence.count must be a positive whole number"
    end
    rule.count = raw.count
  end
  if rule.until ~= nil and rule.count ~= nil then
    return nil, "recurrence takes until or count, not both"
  end
  if raw.timeZone ~= nil then
    if type(raw.timeZone) ~= "string" or raw.timeZone == "" then
      return nil, "recurrence.timeZone must be an IANA time zone name"
    end
    if not recurrence.zoneKnown(raw.timeZone) then
      return nil, "recurrence.timeZone is not a known time zone: " .. raw.timeZone
    end
    rule.timeZone = raw.timeZone
  end

  -- Optional explicit anchor for callers that construct a rule without a dated entry.
  if raw.anchor ~= nil then
    if not date.parse(raw.anchor) then return nil, "recurrence.anchor must be a date or date-time" end
    rule.anchor = raw.anchor
  end
  return rule
end

recurrence.normalize = recurrence.normalizeRule

local function normalizeExceptionRecord(rec)
  if type(rec) ~= "table" then
    return nil, "each recurrence exception must be a record"
  end
  local dateValue = rec.date or rec.occurrenceDate or rec.originalDate or rec.day
  if not date.isDate(dateValue) then
    return nil, "each recurrence exception needs a date (YYYY-MM-DD)"
  end
  local action = rec.action or rec.type or rec.kind or "move"
  if action == "cancel" or action == "cancelled" or action == "delete" or action == "deleted" then
    action = "skip"
  elseif action == "update" or action == "modify" or action == "change" or action == "reschedule" then
    action = "move"
  end
  if action ~= "skip" and action ~= "move" then
    return nil, 'each recurrence exception action must be "skip" or "move"'
  end
  local startValue = rec.start or rec.startAt or rec.startDate
  local endValue = rec["end"] or rec.endAt or rec.endDate
  local allDayValue = rec.allDay or rec.allDayEvent
  local out = { date = dateValue, action = action }
  if action == "skip" then return out end

  if startValue ~= nil and date.parse(startValue) == nil then
    return nil, "a move exception's start must be a date or date-time"
  end
  if endValue ~= nil and date.parse(endValue) == nil then
    return nil, "a move exception's end must be a date or date-time"
  end
  if startValue == nil and endValue == nil and allDayValue == nil then
    return nil, "a move exception must override start, end, or allDay"
  end
  out.start = startValue
  out["end"] = endValue
  out.allDay = allDayValue
  return out
end

function recurrence.normalizeExceptions(raw)
  if raw == nil then return {} end
  if type(raw) ~= "table" then
    return nil, "recurrenceExceptions must be a list of exception records"
  end
  local out, byDate = {}, {}
  for i = 1, #raw do
    local rec, err = normalizeExceptionRecord(raw[i])
    if not rec then return nil, err end
    if byDate[rec.date] then
      return nil, "duplicate recurrence exception for " .. rec.date
    end
    byDate[rec.date] = true
    out[#out + 1] = rec
  end
  table.sort(out, function(a, b) return a.date < b.date end)
  return out
end

-- ---------------------------------------------------------------------------
-- Civil calendar math for rule dates. These functions use Y/M/D arithmetic,
-- never 24-hour increments, so DST cannot move a local weekly/monthly day.
-- ---------------------------------------------------------------------------

local function dayIndex(ymd)
  return date.diffDays(ymd, "1970-01-01")
end

-- 1970-01-01 was Thursday; Lua/JS weekday 0 is Sunday.
local function weekdayFromIndex(index)
  return (index + 4) % 7
end

local function mondayIndex(index, weekday)
  return index - ((weekday + 6) % 7)
end

function recurrence.monthRuleDay(rule, year, month, anchorDay)
  local dim = date.daysInMonth(year, month)
  local wanted = rule.byMonthDay or anchorDay or 1
  if wanted < 0 then
    return math.max(1, dim + wanted + 1)
  end
  return math.min(wanted, dim)
end

local function weeklyMatchInfo(ctx, ymd)
  local rule, anchorYmd = ctx.rule, ctx.anchorYmd
  if ymd < anchorYmd then return nil end
  local anchorIdx = ctx.anchorDayIndex or dayIndex(anchorYmd)
  local yIdx = dayIndex(ymd)
  local anchorWd = ctx.anchorWeekday or weekdayFromIndex(anchorIdx)
  local yWd = weekdayFromIndex(yIdx)
  local weekdays = rule.byWeekday or { anchorWd }
  local selected = {}
  local matchedWeekday = false
  for _, wd in ipairs(weekdays) do
    selected[wd] = true
    if wd == yWd then matchedWeekday = true end
  end
  if not matchedWeekday then return nil end

  local anchorMonday = ctx.anchorMondayIndex or mondayIndex(anchorIdx, anchorWd)
  local yMonday = mondayIndex(yIdx, yWd)
  local weekOrdinal = math.floor((yMonday - anchorMonday) / 7)
  if weekOrdinal < 0 or weekOrdinal % rule.interval ~= 0 then return nil end
  return { weekOrdinal = weekOrdinal, yIdx = yIdx, yWd = yWd, anchorIdx = anchorIdx, weekdays = weekdays }
end

local function monthlyMatchInfo(ctx, ymd)
  local rule, anchorYmd = ctx.rule, ctx.anchorYmd
  if ymd < anchorYmd then return nil end
  local a = ctx.anchorParts
  local y = date.parse(ymd)
  local wantedDay = recurrence.monthRuleDay(rule, y.year, y.month, a.day)
  if y.day ~= wantedDay then return nil end
  local anchorMonthOrdinal = a.year * 12 + (a.month - 1)
  local monthOrdinal = y.year * 12 + (y.month - 1) - anchorMonthOrdinal
  if monthOrdinal < 0 or monthOrdinal % rule.interval ~= 0 then return nil end
  return { monthOrdinal = monthOrdinal }
end

local function ruleMatchInfo(ctx, ymd)
  local rule, anchorYmd = ctx.rule, ctx.anchorYmd
  if rule.freq == "weekly" then return weeklyMatchInfo(ctx, ymd) end
  return monthlyMatchInfo(ctx, ymd)
end

local function countAllows(ctx, ymd, info)
  local count = ctx.rule.count
  if count == nil then return true end
  local rank
  if ctx.rule.freq == "monthly" then
    rank = math.floor(info.monthOrdinal / ctx.rule.interval) + 1
  else
    local interval = ctx.rule.interval
    local includedWeekSequence = math.floor(info.weekOrdinal / interval)
    local weekdays = info.weekdays
    local selectedCount = #weekdays
    -- `weekdays` is an array sorted after normalization; count unique entries.
    selectedCount = 0
    local seen = {}
    for _, wd in ipairs(ctx.rule.byWeekday or { ctx.anchorWeekday or weekdayFromIndex(dayIndex(ctx.anchorYmd)) }) do
      if not seen[wd] then seen[wd] = true; selectedCount = selectedCount + 1 end
    end
    rank = includedWeekSequence * selectedCount
    local yMonday = info.yIdx - ((info.yWd + 6) % 7)
    for wd in pairs(seen) do
      local dateIdx = yMonday + ((wd + 6) % 7)
      if dateIdx >= info.anchorIdx and dateIdx <= info.yIdx then
        rank = rank + 1
      end
    end
  end
  return rank <= count
end

function recurrence.isRuleDate(ctx, ymd)
  local info = ruleMatchInfo(ctx, ymd)
  if not info then return false end
  if ctx.rule.until ~= nil and ymd > ctx.rule.until then return false end
  return countAllows(ctx, ymd, info)
end

-- Bounded expansion of the ordinary rule between two civil dates. This is mainly
-- useful to callers/tests; widget rendering uses `materializeView` with grid days.
function recurrence.candidateDates(ruleRaw, anchorYmd, startYmd, endYmd, exceptionsRaw)
  local rule, err = recurrence.normalizeRule(ruleRaw)
  if not rule then return nil, err end
  if not date.isDate(anchorYmd) then return nil, "anchor must be YYYY-MM-DD" end
  startYmd = startYmd or anchorYmd
  endYmd = endYmd or date.add(anchorYmd, { years = 1 })
  if startYmd < anchorYmd then startYmd = anchorYmd end
  local exceptions, excErr = recurrence.normalizeExceptions(exceptionsRaw)
  if exceptionsRaw ~= nil and not exceptions then return nil, excErr end
  local excByDate = {}
  for _, ex in ipairs(exceptions or {}) do excByDate[ex.date] = ex end

  local ctx = { rule = rule, anchorYmd = anchorYmd }
  local out, cursor, guard = {}, startYmd, 0
  while cursor <= endYmd and guard < MAX_WINDOW_DAYS and #out < MAX_OCCURRENCES do
    guard = guard + 1
    if recurrence.isRuleDate(ctx, cursor) then
      local ex = excByDate[cursor]
      if not ex or ex.action ~= "skip" then
        out[#out + 1] = { date = cursor, exception = ex }
      end
    end
    cursor = date.add(cursor, { days = 1 })
  end
  return out
end

-- ---------------------------------------------------------------------------
-- Entry context and occurrence entry construction
-- ---------------------------------------------------------------------------

local function shownOf(entry)
  return entry.shown or entry.item or {}
end

function recurrence.contextForEntry(entry)
  local shown = shownOf(entry)
  local rawRule = shown.recurrence or entry.recurrenceRaw
  if type(rawRule) ~= "table" then return nil end
  local rule, ruleErr = recurrence.normalizeRule(rawRule)
  if not rule then return nil, ruleErr end
  local exceptions, excErr = recurrence.normalizeExceptions(shown.recurrenceExceptions or entry.recurrenceExceptionsRaw)
  if not exceptions then return nil, excErr or "invalid recurrenceExceptions" end

  local zone = rule.timeZone or recurrence.localZone()
  local anchorParts
  local startParsed = entry.startParsed
  if startParsed ~= nil then
    if startParsed.hasZone and startParsed.epoch ~= nil then
      anchorParts = recurrence.zonedParts(zone, startParsed.epoch)
    else
      anchorParts = {
        year = startParsed.year, month = startParsed.month, day = startParsed.day,
        hour = startParsed.hour or 0, min = startParsed.min or 0, sec = startParsed.sec or 0,
      }
    end
  elseif rule.anchor ~= nil then
    local p = date.parse(rule.anchor)
    if p then
      if p.hasZone then anchorParts = recurrence.zonedParts(zone, p.epoch)
      else anchorParts = { year = p.year, month = p.month, day = p.day, hour = p.hour or 0, min = p.min or 0, sec = p.sec or 0 } end
    end
  end
  if not anchorParts then return nil, "recurring entry has no anchor date" end

  local anchorYmd = ymdOf(anchorParts)
  local anchorDayIndexValue = dayIndex(anchorYmd)
  local anchorWeekdayValue = weekdayFromIndex(anchorDayIndexValue)
  local baseAllDay = entry.isAllDay == true or (startParsed ~= nil and startParsed.kind == "date")
  local baseStartMin = (entry.startMin ~= nil) and entry.startMin or (anchorParts.hour * 60 + anchorParts.min)
  local baseDurationMin
  local baseEndParts
  if baseAllDay then
    local spanDays = math.max(0, date.diffDays(entry.endDay or entry.startDay, entry.startDay) or 0)
    baseDurationMin = spanDays * 1440
    baseEndParts = recurrence.shiftWall(anchorParts, spanDays, 0)
  else
    local endMin = entry.endMin or math.min(1440, baseStartMin + 60)
    local spanDays = math.max(0, date.diffDays(entry.endDay or entry.startDay, entry.startDay) or 0)
    baseDurationMin = math.max(30, spanDays * 1440 + (endMin - baseStartMin))
    baseEndParts = recurrence.shiftWall(anchorParts, 0, baseDurationMin)
  end

  return {
    rule = rule,
    exceptions = exceptions,
    exceptionByDate = (function()
      local map = {}
      for _, ex in ipairs(exceptions) do map[ex.date] = ex end
      return map
    end)(),
    zone = zone,
    anchorYmd = anchorYmd,
    anchorParts = anchorParts,
    anchorDayIndex = anchorDayIndexValue,
    anchorWeekday = anchorWeekdayValue,
    anchorMondayIndex = mondayIndex(anchorDayIndexValue, anchorWeekdayValue),
    baseAllDay = baseAllDay,
    baseStartMin = baseStartMin,
    baseDurationMin = baseDurationMin,
    baseEndParts = baseEndParts,
  }
end

local function parseOverrideParts(value, zone)
  if value == nil then return nil end
  local parsed = date.parse(value)
  if not parsed then return nil end
  if parsed.hasZone and parsed.epoch ~= nil then
    return recurrence.zonedParts(zone, parsed.epoch)
  end
  return {
    year = parsed.year, month = parsed.month, day = parsed.day,
    hour = parsed.hour or 0, min = parsed.min or 0, sec = parsed.sec or 0,
    kind = parsed.kind,
  }
end

-- Apply the exclusive-midnight convention used by Dates.computeSpan.
local function displaySpan(startParts, endParts, forceAllDay)
  local startYmd = ymdOf(startParts)
  local startMin = startParts.hour * 60 + startParts.min
  local allDay = forceAllDay == true or startParts.kind == "date"
  if allDay then
    local endYmd = startYmd
    if endParts ~= nil then
      if endParts.kind == "date" or (endParts.hour == 0 and endParts.min == 0 and endParts.sec == 0) then
        endYmd = ymdOf(endParts)
      else
        endYmd = ymdOf(endParts)
      end
    end
    if endYmd < startYmd then endYmd = startYmd end
    return {
      isAllDay = true, startDay = startYmd, endDay = endYmd,
      startMin = nil, endMin = nil, multiDay = endYmd > startYmd,
    }
  end

  local endP = endParts or recurrence.shiftWall(startParts, 0, 60)
  local endYmd = ymdOf(endP)
  local endMin = endP.hour * 60 + endP.min
  -- A stored/derived 00:00 endpoint is exclusive midnight at the end of the
  -- preceding civil day (matching the existing calendar span convention).
  if endP.hour == 0 and endP.min == 0 and endP.sec == 0 then
    endYmd = date.add(endYmd, { days = -1 })
    endMin = 1440
  end
  if endYmd < startYmd then
    endYmd = startYmd
    endMin = 1440
  end
  if endYmd == startYmd and endMin <= startMin then
    endMin = math.min(1440, startMin + 60)
  end
  return {
    isAllDay = false, startDay = startYmd, endDay = endYmd,
    startMin = startMin, endMin = endMin,
    multiDay = endYmd > startYmd,
  }
end

function recurrence.makeOccurrenceEntry(base, ctx, originalYmd, exception)
  local e = {}
  for k, v in pairs(base) do e[k] = v end

  e.entryKey = tostring(base.entryKey or base.itemKey or "series") .. "#occ:" .. tostring(originalYmd)
  e.recurrenceOccurrence = true
  e.recurrenceSeriesKey = tostring(base.itemKey or base.entryKey or "")
  e.occurrenceDate = originalYmd
  e.recurrenceRule = ctx.rule
  e.recurrenceExceptions = ctx.exceptions
  e.recurrenceZone = ctx.zone
  e.seriesAnchorYmd = ctx.anchorYmd
  e.seriesContext = ctx
  e.seriesEntry = base
  e.exception = exception

  local dayDelta = date.diffDays(originalYmd, ctx.anchorYmd) or 0
  local startParts, endParts, forceAllDay
  if exception and exception.action == "move" then
    if exception.start ~= nil then
      startParts = parseOverrideParts(exception.start, ctx.zone)
    else
      startParts = recurrence.shiftWall(ctx.anchorParts, dayDelta, 0)
    end
    if exception.allDay ~= nil then forceAllDay = exception.allDay end
    if exception["end"] ~= nil then
      endParts = parseOverrideParts(exception["end"], ctx.zone)
    elseif exception.start ~= nil then
      endParts = recurrence.shiftWall(startParts, 0, ctx.baseDurationMin or 60)
    else
      endParts = recurrence.shiftWall(ctx.baseEndParts, dayDelta, 0)
    end
  else
    startParts = recurrence.shiftWall(ctx.anchorParts, dayDelta, 0)
    endParts = recurrence.shiftWall(ctx.baseEndParts, dayDelta, 0)
    if ctx.baseAllDay then
      startParts.kind = "date"
      endParts.kind = "date"
    end
  end

  if ctx.baseAllDay and exception == nil then
    startParts.kind = "date"
    endParts.kind = "date"
  end
  if exception and exception.allDay == true then
    startParts.kind = "date"
    if endParts then endParts.kind = "date" end
  elseif exception and exception.allDay == false then
    startParts.kind = "datetime"
    if endParts then endParts.kind = "datetime" end
  elseif not ctx.baseAllDay and exception == nil then
    startParts.kind = "datetime"
    if endParts then endParts.kind = "datetime" end
  end

  local span = displaySpan(startParts, endParts, forceAllDay)
  e.isAllDay = span.isAllDay
  e.startDay = span.startDay
  e.endDay = span.endDay
  e.startMin = span.startMin
  e.endMin = span.endMin
  e.multiDay = span.multiDay

  e.startParsed = {
    kind = startParts.kind or (span.isAllDay and "date" or "datetime"),
    year = startParts.year, month = startParts.month, day = startParts.day,
    date = ymdOf(startParts),
    weekday = weekdayFromIndex(dayIndex(ymdOf(startParts))),
    hour = startParts.hour or 0, min = startParts.min or 0, sec = startParts.sec or 0,
    -- All-day ordering/grid uses civil Y/M/D only; avoid timezone bridge work
    -- for thousands of date-only series occurrences.
    epoch = span.isAllDay and civilUtcSeconds(startParts) or recurrence.zonedToEpoch(ctx.zone, startParts),
    hasZone = true,
  }
  if endParts ~= nil then
    e.endParsed = {
      kind = endParts.kind or "datetime",
      year = endParts.year, month = endParts.month, day = endParts.day,
      date = ymdOf(endParts),
      weekday = weekdayFromIndex(dayIndex(ymdOf(endParts))),
      hour = endParts.hour or 0, min = endParts.min or 0, sec = endParts.sec or 0,
      epoch = span.isAllDay and civilUtcSeconds(endParts) or recurrence.zonedToEpoch(ctx.zone, endParts),
      hasZone = true,
    }
  end
  e.timeZone = ctx.zone
  return e
end

function recurrence.gridDays(grid)
  if type(grid) ~= "table" then return {} end
  if grid.days ~= nil then return grid.days end
  if grid.weeks ~= nil then
    local all = {}
    for w = 1, #grid.weeks do
      local week = grid.weeks[w]
      for d = 1, #week.days do all[#all + 1] = week.days[d] end
    end
    return all
  end
  return grid
end

local function gridDayList(grid)
  local rawDays = recurrence.gridDays(grid)
  local days, set = {}, {}
  for i, day in ipairs(rawDays or {}) do
    local ymd = type(day) == "table" and day.ymd or day
    if date.isDate(ymd) and not set[ymd] then
      set[ymd] = true
      days[#days + 1] = ymd
    end
  end
  table.sort(days)
  return days, set
end

-- Replace recurring base entries with the occurrences intersecting one rendered grid.
function recurrence.materializeView(resolved, gridDays)
  if type(resolved) ~= "table" or type(resolved.entries) ~= "table" then return resolved end
  local days, daySet = gridDayList(gridDays)
  if #days == 0 then return resolved end
  local firstDay, lastDay = days[1], days[#days]
  local output, plain = {}, {}
  local recurringCount = 0

  for _, entry in ipairs(resolved.entries) do
    local isRecurring = entry.recurrenceOccurrence or entry.hasRecurrence == true or (shownOf(entry).recurrence ~= nil)
    if not isRecurring then
      plain[#plain + 1] = entry
    else
      recurringCount = recurringCount + 1
      local ctx, ctxErr = recurrence.contextForEntry(entry)
      if not ctx then
        -- Invalid recurring data must not vanish the whole calendar; keep the base.
        entry.recurrenceError = ctxErr
        plain[#plain + 1] = entry
      else
        local handledExceptions = {}
        for _, ymd in ipairs(days) do
          if recurrence.isRuleDate(ctx, ymd) then
            local ex = ctx.exceptionByDate[ymd]
            handledExceptions[ymd] = true
            if not (ex and ex.action == "skip") then
              local occ = recurrence.makeOccurrenceEntry(entry, ctx, ymd, ex)
              if occ.endDay >= firstDay and occ.startDay <= lastDay then
                output[#output + 1] = occ
              end
            end
          end
        end

        -- Moves from an original date outside this grid can land inside it.
        for _, ex in ipairs(ctx.exceptions) do
          if not handledExceptions[ex.date] and ex.action == "move" and recurrence.isRuleDate(ctx, ex.date) then
            local occ = recurrence.makeOccurrenceEntry(entry, ctx, ex.date, ex)
            if occ.endDay >= firstDay and occ.startDay <= lastDay then
              output[#output + 1] = occ
            end
          end
        end
      end
    end
  end

  for _, e in ipairs(plain) do output[#output + 1] = e end
  table.sort(output, calendarKit.dates and calendarKit.dates.compareEntries or function(a, b)
    return tostring(a.startDay) < tostring(b.startDay)
  end)

  return {
    entries = output,
    undated = resolved.undated or {},
    allDateOnly = resolved.allDateOnly,
    recurrenceMaterialized = recurringCount > 0,
    recurrenceRules = recurringCount,
  }
end

recurrence.expandResolved = recurrence.materializeView

-- ---------------------------------------------------------------------------
-- Exception write planners. Every occurrence edit writes only
-- recurrenceExceptions; recurrence and the note's original date attributes stay.
-- ---------------------------------------------------------------------------

local function latestShown(entry)
  return shownOf(entry)
end

local function currentExceptionList(entry)
  local shown = latestShown(entry)
  local list, err = recurrence.normalizeExceptions(shown.recurrenceExceptions)
  if not list then list = {} end
  return list
end

local function exceptionPatch(entry, record)
  local list = currentExceptionList(entry)
  local out, replaced = {}, false
  for _, existing in ipairs(list) do
    if existing.date == record.date then
      replaced = true
      out[#out + 1] = record
    else
      out[#out + 1] = existing
    end
  end
  if not replaced then out[#out + 1] = record end
  table.sort(out, function(a, b) return a.date < b.date end)
  return { { "recurrenceExceptions", out } }
end

function recurrence.planSkipOccurrence(entry)
  if not entry or not entry.recurrenceOccurrence then return {} end
  return exceptionPatch(entry, { date = entry.occurrenceDate, action = "skip" })
end

recurrence.planSkip = recurrence.planSkipOccurrence

local function occurrenceContext(entry)
  -- Occurrence edits plan against the original series anchor/timing, even when
  -- this card already represents a moved single occurrence.
  if entry and entry.seriesContext ~= nil then return entry.seriesContext end
  local ctx, err = recurrence.contextForEntry(entry)
  if not ctx then return nil, err end
  return ctx
end

-- Build a self-contained move exception from the occurrence's current effective
-- wall time and a modified start/end specification.
local function moveRecordFromOccurrence(entry, ctx, changes)
  local originalDate = entry.occurrenceDate
  local zone = ctx.zone
  local startParts, endParts, allDay

  if changes.allDay ~= nil then allDay = changes.allDay end
  if changes.startYmd ~= nil then
    if allDay == true or (entry.isAllDay and changes.startMin == nil) then
      startParts = { year = date.parse(changes.startYmd).year, month = date.parse(changes.startYmd).month, day = date.parse(changes.startYmd).day, kind = "date" }
    else
      local minute = changes.startMin or entry.startMin or ctx.baseStartMin or 9 * 60
      startParts = {
        year = date.parse(changes.startYmd).year, month = date.parse(changes.startYmd).month,
        day = date.parse(changes.startYmd).day,
        hour = math.floor(minute / 60), min = minute % 60, sec = 0, kind = "datetime",
      }
    end
  else
    startParts = {
      year = entry.startParsed.year, month = entry.startParsed.month, day = entry.startParsed.day,
      hour = entry.startParsed.hour or (entry.startMin or 0) // 60,
      min = entry.startParsed.min or (entry.startMin or 0) % 60, sec = entry.startParsed.sec or 0,
      kind = entry.isAllDay and "date" or "datetime",
    }
  end

  if changes.endYmd ~= nil then
    if allDay == true or (entry.isAllDay and allDay ~= false) then
      endParts = { year = date.parse(changes.endYmd).year, month = date.parse(changes.endYmd).month, day = date.parse(changes.endYmd).day, kind = "date" }
    else
      local minute = changes.endMin or entry.endMin or math.min(1440, (entry.startMin or 0) + ctx.baseDurationMin)
      local dayYmd = changes.endYmd
      if minute >= 1440 then
        minute = 0
        dayYmd = date.add(dayYmd, { days = 1 })
      end
      local p = date.parse(dayYmd)
      endParts = { year = p.year, month = p.month, day = p.day, hour = math.floor(minute / 60), min = minute % 60, sec = 0, kind = "datetime" }
    end
  elseif entry.endParsed ~= nil then
    endParts = {
      year = entry.endParsed.year, month = entry.endParsed.month, day = entry.endParsed.day,
      hour = entry.endParsed.hour or 0, min = entry.endParsed.min or 0, sec = entry.endParsed.sec or 0,
      kind = entry.isAllDay and "date" or "datetime",
    }
  else
    endParts = recurrence.shiftWall(startParts, 0, ctx.baseDurationMin or 60)
  end

  local record = { date = originalDate, action = "move" }
  if allDay ~= nil then record.allDay = allDay end
  if (allDay == true or startParts.kind == "date") then
    record.start = ymdOf(startParts)
    if endParts and (endParts.kind == "date" or (endParts.hour == 0 and endParts.min == 0)) then
      record["end"] = ymdOf(endParts)
    elseif endParts then
      record["end"] = recurrence.zonedRfc(zone, endParts)
    end
  else
    record.start = recurrence.zonedRfc(zone, startParts)
    if endParts then record["end"] = recurrence.zonedRfc(zone, endParts) end
    if allDay == false then record.allDay = false end
  end
  return record
end

function recurrence.planOccurrenceDrop(entry, targetDay)
  if not entry or not entry.recurrenceOccurrence then return {} end
  if not date.isDate(targetDay) then return nil, "Invalid target date" end
  if targetDay == entry.startDay then return {} end
  local ctx, err = occurrenceContext(entry)
  if not ctx then return nil, err end
  local spanDays = math.max(0, date.diffDays(entry.endDay or entry.startDay, entry.startDay) or 0)
  local changes = { startYmd = targetDay }
  if entry.isAllDay then
    changes.endYmd = date.add(targetDay, { days = spanDays })
  else
    changes.endYmd = targetDay
    changes.endMin = entry.endMin or math.min(1440, (entry.startMin or 0) + (ctx.baseDurationMin or 60))
  end
  local record = moveRecordFromOccurrence(entry, ctx, changes)
  return exceptionPatch(entry, record)
end

function recurrence.planOccurrenceShift(entry, deltaDays)
  if not entry or not entry.recurrenceOccurrence then return {} end
  -- Shift the card currently shown. For a fresh occurrence that is the rule
  -- date; for an already moved exception it is the exception's effective day.
  local target = date.add(entry.startDay or entry.occurrenceDate, { days = deltaDays or 0 })
  return recurrence.planOccurrenceDrop(entry, target)
end

function recurrence.planOccurrenceWeekSlotDrop(entry, targetDay, startMinutes)
  if not entry or not entry.recurrenceOccurrence then return {} end
  local ctx, err = occurrenceContext(entry)
  if not ctx then return nil, err end
  local snapped = math.max(0, math.min(24 * 60 - 30, math.floor(((startMinutes or 0) + 15) / 30) * 30))
  local record = moveRecordFromOccurrence(entry, ctx, {
    startYmd = targetDay,
    startMin = snapped,
    endYmd = targetDay,
    endMin = math.min(1440, snapped + (ctx.baseDurationMin or 60)),
    allDay = false,
  })
  return exceptionPatch(entry, record)
end

function recurrence.planOccurrenceAllDayDrop(entry, targetDay)
  if not entry or not entry.recurrenceOccurrence then return {} end
  if targetDay == entry.startDay and entry.isAllDay then return {} end
  local ctx, err = occurrenceContext(entry)
  if not ctx then return nil, err end
  local spanDays = math.max(0, date.diffDays(entry.endDay or entry.startDay, entry.startDay) or 0)
  local endDay = date.add(targetDay, { days = spanDays })
  local record = moveRecordFromOccurrence(entry, ctx, { startYmd = targetDay, endYmd = endDay, allDay = true })
  return exceptionPatch(entry, record)
end

function recurrence.planOccurrenceResize(entry, newEndMinutes)
  if not entry or not entry.recurrenceOccurrence then return {} end
  local ctx, err = occurrenceContext(entry)
  if not ctx then return nil, err end
  local startMin = entry.startMin or ctx.baseStartMin or 0
  local endBound = (entry.endDay == entry.startDay) and (entry.endMin or math.min(1440, startMin + 60)) or 1440
  local minEnd = (entry.endDay == entry.startDay) and (startMin + 30) or 30
  local requested = math.floor((newEndMinutes or minEnd + 30 + 15) / 30) * 30
  local endMin = math.max(minEnd, math.min(1440, requested))
  local record = moveRecordFromOccurrence(entry, ctx, { endYmd = entry.endDay or entry.startDay, endMin = endMin })
  return exceptionPatch(entry, record)
end

function recurrence.planOccurrenceResizeStart(entry, newStartMinutes)
  if not entry or not entry.recurrenceOccurrence then return {} end
  local ctx, err = occurrenceContext(entry)
  if not ctx then return nil, err end
  local startMin = entry.startMin or ctx.baseStartMin or 0
  local endBound = (entry.endDay == entry.startDay) and (entry.endMin or math.min(1440, startMin + 60)) or 1440
  local maxStart = math.max(0, math.min(24 * 60 - 30, endBound - 30))
  local requested = math.floor((newStartMinutes or startMin + 30 + 15) / 30) * 30
  local newStartMin = math.max(0, math.min(maxStart, requested))
  local record = moveRecordFromOccurrence(entry, ctx, { startYmd = entry.startDay, startMin = newStartMin })
  return exceptionPatch(entry, record)
end

function recurrence.planOccurrenceDaySpanResize(entry, edge, targetDay)
  if not entry or not entry.recurrenceOccurrence then return {} end
  if not date.isDate(targetDay) then return nil end
  local ctx, err = occurrenceContext(entry)
  if not ctx then return nil, err end
  local changes = {}
  if edge == "end" then
    if targetDay < entry.startDay then targetDay = entry.startDay end
    changes.endYmd = targetDay
    changes.endMin = entry.endMin
  elseif edge == "start" then
    if targetDay > entry.endDay then targetDay = entry.endDay end
    changes.startYmd = targetDay
    changes.startMin = entry.startMin
  else
    return {}
  end
  local record = moveRecordFromOccurrence(entry, ctx, changes)
  return exceptionPatch(entry, record)
end

-- Whole-series edit: shift the original anchored date/time attributes. This writes
-- the note's normal date properties, never recurrenceExceptions.
function recurrence.planGroupShift(entry, deltaDays)
  if not entry or not entry.recurrenceOccurrence or not entry.startAttr then return {} end
  local ctx, err = occurrenceContext(entry)
  if not ctx then return nil, err end
  local baseEntry = entry.seriesEntry or entry
  local delta = deltaDays or 0
  local changes = {}
  if ctx.baseAllDay then
    changes[#changes + 1] = { entry.startAttr, date.add(ctx.anchorYmd, { days = delta }) }
    if baseEntry.endAttr and baseEntry.endParsed then
      local baseSpan = math.max(0, date.diffDays(baseEntry.endDay or baseEntry.startDay, baseEntry.startDay) or 0)
      changes[#changes + 1] = { entry.endAttr, date.add(ctx.anchorYmd, { days = delta + baseSpan }) }
    end
  else
    local startParts = recurrence.shiftWall(ctx.anchorParts, delta, 0)
    changes[#changes + 1] = { entry.startAttr, recurrence.zonedRfc(ctx.zone, startParts) }
    if baseEntry.endAttr and baseEntry.endParsed then
      local endParts = recurrence.shiftWall(ctx.baseEndParts, delta, 0)
      changes[#changes + 1] = { entry.endAttr, recurrence.zonedRfc(ctx.zone, endParts) }
    end
  end
  return changes
end

function recurrence.planGroupDrop(entry, targetDay)
  if not entry or not entry.recurrenceOccurrence then return {} end
  local delta = date.diffDays(targetDay, entry.occurrenceDate or entry.startDay)
  if delta == nil or delta == 0 then return {} end
  return recurrence.planGroupShift(entry, delta)
end

recurrence.expandEntries = recurrence.materializeView
recurrence.expandView = recurrence.materializeView
recurrence.expandOccurrences = recurrence.materializeView
recurrence.expandRange = recurrence.candidateDates
recurrence.gridFor = recurrence.gridDays
recurrence.skipOccurrence = recurrence.planSkipOccurrence
recurrence.skipOnce = recurrence.planSkipOccurrence
recurrence.modifyOccurrenceDrop = recurrence.planOccurrenceDrop

-- Polymorphic convenience: expand(resolved, grid) for the widget window, or
-- expand(rule, anchor, start, end, exceptions) for a bounded date range.
function recurrence.expand(a, b, c, d, e)
  if type(a) == "table" and a.entries ~= nil then
    return recurrence.materializeView(a, b)
  end
  return recurrence.candidateDates(a, b, c, d, e)
end

calendarKit.recurrence = recurrence
```
