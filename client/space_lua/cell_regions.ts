/**
 * Parsing and serializing continuous Lua cells.
 *
 * A cell is a fenced Lua code block (`page-lua`, `lua-cell`, or `lua-unit`)
 * optionally followed by a result region:
 *
 * ```page-lua id="total"
 * total = 2 + 3
 * ```
 * <!--#cell-result id="total" state="confirmed" code="..." -->
 * 5
 * <!--/cell-result-->
 *
 * The result marker is an ordinary HTML comment. Other markdown tools hide
 * it and still show the confirmed result body. SilverBullet reads the marker
 * to keep the cell's state, dependencies and last confirmed value.
 */

export type CellStatus = "confirmed" | "pending" | "failed";

export type CellResultRegion = {
  /** Offset of the opening marker line. */
  start: number;
  /** Offset just after the closing marker line. */
  end: number;
  /** Offset just after the opening marker's line break. */
  bodyFrom: number;
  /** Offset at the start of the closing marker line. */
  bodyTo: number;
  marker: string;
  body: string;
  attrs: Record<string, string>;
  id?: string;
  status: CellStatus;
  code?: string;
  deps: string[];
  reads: string[];
  writes: string[];
  value?: string;
  volatile: boolean;
};

export type ContinuousCell = {
  id: string;
  /** Fence language (`page-lua`, `lua-cell`, or `lua-unit`). */
  language: string;
  /** Source code without the surrounding fences. */
  code: string;
  codeHash: string;
  /** Effective state; a confirmed result whose code moved on is pending. */
  status: CellStatus;
  /** Offset of the opening fence line. */
  start: number;
  /** Offset just after the closing fence line. */
  end: number;
  /** Offset at the start of the code body. */
  codeFrom: number;
  /** Offset at the end of the code body. */
  codeTo: number;
  result?: CellResultRegion;
};

export type ParsedContinuousCells = {
  cells: ContinuousCell[];
  /** Result regions that aren't paired with a cell. They are removed on save. */
  orphans: CellResultRegion[];
};

const CELL_LANGUAGES = new Set(["page-lua", "lua-cell", "lua-unit"]);
const RESULT_NAMES = [
  "cell-result",
  "lua-result",
  "page-lua-result",
  "result",
];

const RESULT_OPEN_RE = new RegExp(
  `^<!--#(?:${RESULT_NAMES.join("|")})\\s*([^>]*)-->\\r?$`,
);
const RESULT_CLOSE_RE = new RegExp(
  `^<!--/(?:${RESULT_NAMES.join("|")})-->\\r?$`,
);

export function hashText(text: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    h1 ^= c;
    h1 = Math.imul(h1, 0x01000193);
    h2 ^= c + i;
    h2 = Math.imul(h2, 0x85ebca6b);
  }
  return `${(h1 >>> 0).toString(36)}-${(h2 >>> 0).toString(36)}-${text.length}`;
}

function encodeJson(value: unknown): string {
  const json = JSON.stringify(value);
  return btoa(unescape(encodeURIComponent(json)));
}

function decodeJson(text: string): unknown {
  try {
    const json = decodeURIComponent(escape(atob(text)));
    return JSON.parse(json);
  } catch {
    return undefined;
  }
}

export function encodeCellValue(value: unknown): string {
  return encodeJson(value);
}

export function decodeCellValue(text: string | undefined): unknown {
  return text === undefined ? undefined : decodeJson(text);
}

/** Attributes in a one-line HTML-comment marker. */
export function parseMarkerAttrs(marker: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  const re = /([A-Za-z][A-Za-z0-9_-]*)=("[^"]*"|'[^']*'|[^ \t>]+)/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(marker))) {
    let value = match[2];
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    attrs[match[1]] = value;
  }
  return attrs;
}

function parseList(value: string | undefined): string[] {
  if (!value) return [];
  const decoded = decodeJson(value);
  if (Array.isArray(decoded)) {
    return decoded.filter((v): v is string => typeof v === "string");
  }
  return [];
}

function statusOf(value: string | undefined): CellStatus {
  return value === "confirmed" || value === "failed" ? value : "pending";
}

function attrList(prefix: string, values: string[]): string {
  return values.length ? ` ${prefix}="${encodeJson(values)}"` : "";
}

function markerStart(status: CellStatus, id: string, codeHash: string): string {
  return `<!--#cell-result id="${escapeAttr(id)}" state="${status}" code="${escapeAttr(codeHash)}"`;
}

function escapeAttr(value: string): string {
  return value.replaceAll("&", "&amp;").replaceAll('"', "&quot;");
}

function unescapeAttr(value: string | undefined): string | undefined {
  return value
    ?.replaceAll("&quot;", '"')
    .replaceAll("&amp;", "&");
}

function isPreviousContentAddressedId(id: string, codeHash: string): boolean {
  const base = `cell-${codeHash}`;
  if (id === base) return true;
  const suffix = id.startsWith(`${base}-`) ? id.slice(base.length + 1) : "";
  return /^\d+$/.test(suffix);
}

export function serializeCellResult(
  cell: Pick<ContinuousCell, "id" | "codeHash">,
  result: {
    status: CellStatus;
    body: string;
    deps?: string[];
    reads?: string[];
    writes?: string[];
    value?: string;
    volatile?: boolean;
  },
): string {
  let marker = markerStart(result.status, cell.id, cell.codeHash);
  marker += attrList("deps", result.deps ?? []);
  marker += attrList("reads", result.reads ?? []);
  marker += attrList("writes", result.writes ?? []);
  if (result.value !== undefined) {
    marker += ` value="${escapeAttr(result.value)}"`;
  }
  if (result.volatile) marker += ` volatile="true"`;
  marker += " -->";

  // A body can contain a literal closing marker (for example in a code
  // example). Break that exact match without changing the rendered markdown.
  const body = result.body
    .replaceAll("<!--/cell-result-->", "<!-- /cell-result -->")
    .replaceAll("<!--/lua-result-->", "<!-- /lua-result -->")
    .replaceAll("<!--/page-lua-result-->", "<!-- /page-lua-result -->")
    .trim();
  return `${marker}\n${body ? `${body}\n` : ""}<!--/cell-result-->`;
}

function parseResultRegion(
  lines: string[],
  starts: number[],
  openIndex: number,
): CellResultRegion | undefined {
  const marker = lines[openIndex];
  const attrs = parseMarkerAttrs(marker);
  let bodyFrom = starts[openIndex] + marker.length;
  if (bodyFrom < lines[openIndex].length) return undefined;
  bodyFrom += 1; // line break
  for (let i = openIndex + 1; i < lines.length; i++) {
    if (RESULT_CLOSE_RE.test(lines[i])) {
      const bodyTo = starts[i];
      return {
        start: starts[openIndex],
        end: starts[i] + lines[i].length,
        bodyFrom,
        bodyTo,
        marker,
        body:
          bodyTo > bodyFrom
            ? lines
                .slice(openIndex + 1, i)
                .join("\n")
                .replace(/\r\n/g, "\n")
                .replace(/\r/g, "")
            : "",
        attrs,
        id: unescapeAttr(attrs.id),
        status: statusOf(attrs.state),
        code: attrs.code,
        deps: parseList(attrs.deps),
        reads: parseList(attrs.reads),
        writes: parseList(attrs.writes),
        value: attrs.value,
        volatile: attrs.volatile === "true",
      };
    }
  }
  return undefined;
}

function fenceOpen(line: string): {
  char: "`" | "~";
  length: number;
  info: string;
} | undefined {
  const match = /^([ \t]*)((?:`{3,})|(?:~{3,}))[ \t]*([^\r\n]*)/.exec(line);
  if (!match) return undefined;
  const fence = match[2];
  return {
    char: fence[0] as "`" | "~",
    length: fence.length,
    info: match[3],
  };
}

function fenceClose(line: string, char: "`" | "~", length: number): boolean {
  const match = /^([ \t]*)((?:`{3,})|(?:~{3,}))[ \t]*\r?$/.exec(line);
  return (
    !!match &&
    match[2][0] === char &&
    match[2].length >= length
  );
}

function infoLanguage(info: string): { language: string; attrs: Record<string, string> } {
  const braced = /^(\S+)?\s*\{([^}]*)\}$/.exec(info.trim());
  const language = (braced?.[1] ?? info.trim().split(/\s+/)[0] ?? "").toLowerCase();
  const attrs: Record<string, string> = {};
  const attrText = braced?.[2] ?? info.trim().slice(language.length);
  const re = /([A-Za-z][A-Za-z0-9_-]*)\s*=\s*("[^"]*"|'[^']*'|[^ \t]+)/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(attrText))) {
    let value = match[2];
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    attrs[match[1]] = value;
  }
  return { language, attrs };
}

function explicitId(code: string): string | undefined {
  const firstLine = code.split("\n", 1)[0]?.trim();
  const match = firstLine?.match(/^--\s*(?:id|cell|name)\s*:\s*(\S+)/i);
  return match?.[1];
}

/**
 * Parse all continuous cells in page text. Result markers not following their
 * code block are still found by id.
 */
export function parseContinuousCells(text: string): ParsedContinuousCells {
  const lines = text.split("\n");
  const starts: number[] = [];
  let at = 0;
  for (const line of lines) {
    starts.push(at);
    at += line.length + 1;
  }

  const results = new Map<string, CellResultRegion>();
  const codeLine = new Set<number>();
  const cells: (Omit<ContinuousCell, "id" | "codeHash" | "status"> & {
    id?: string;
    explicitId?: string;
    result?: CellResultRegion;
  })[] = [];

  for (let i = 0; i < lines.length; i++) {
    const open = fenceOpen(lines[i]);
    if (!open) continue;
    const { language, attrs } = infoLanguage(open.info);
    const optedIn =
      language === "lua" || language === "space-lua"
        ? attrs.id !== undefined ||
          attrs.cell !== undefined ||
          attrs.unit !== undefined
        : false;
    if (!CELL_LANGUAGES.has(language) && !optedIn) continue;

    let close = -1;
    for (let j = i + 1; j < lines.length; j++) {
      if (fenceClose(lines[j], open.char, open.length)) {
        close = j;
        break;
      }
    }
    if (close < 0) continue;
    for (let j = i; j <= close; j++) codeLine.add(j);

    const codeFrom = starts[i] + lines[i].length + 1;
    const codeTo = starts[close];
    const code = text
      .slice(codeFrom, Math.max(codeFrom, codeTo))
      .replace(/\r\n/g, "\n")
      .replace(/\n$/, "");
    const explicit = unescapeAttr(attrs.id) ?? explicitId(code);
    const provisionalId = explicit ?? `cell-${hashText(code)}`;
    let resultIndex = close + 1;
    // Allow one blank line between the block and its result. More than one
    // means the result is intentionally separated.
    if (resultIndex < lines.length && lines[resultIndex].trim() === "") {
      resultIndex++;
    }
    let result: CellResultRegion | undefined;
    if (
      resultIndex < lines.length &&
      RESULT_OPEN_RE.test(lines[resultIndex])
    ) {
      result = parseResultRegion(lines, starts, resultIndex);
      if (result) {
        // A result that names another explicit cell must stay with that
        // cell, even when its code block was deleted. A content-addressed
        // id changes when an unnamed block is edited; the adjacent marker is
        // still the previous generation of this same cell.
        const isPreviousContentAddressed =
          !!result.id &&
          !!result.code &&
          isPreviousContentAddressedId(result.id, result.code);
        if (
          result.id &&
          result.id !== provisionalId &&
          !isPreviousContentAddressed
        ) {
          result = undefined;
        }
        // Mark every consumed result line as code-adjacent so an orphan
        // scan doesn't parse it twice.
        for (let j = resultIndex; result && j < lines.length; j++) {
          if (starts[j] + lines[j].length >= result.end) {
            for (let k = resultIndex; k <= j; k++) codeLine.add(k);
            break;
          }
        }
      }
    }
    cells.push({
      language,
      code,
      start: starts[i],
      end: starts[close] + lines[close].length,
      codeFrom,
      codeTo,
      explicitId: explicit,
      result,
    });
    i = close;
  }

  // Gather all result markers and pair by id, including markers separated
  // from their code block by prose.
  const orphans: CellResultRegion[] = [];
  for (let i = 0; i < lines.length; i++) {
    if (codeLine.has(i) || !RESULT_OPEN_RE.test(lines[i])) continue;
    const region = parseResultRegion(lines, starts, i);
    if (!region) continue;
    const id = region.id;
    if (id) results.set(id, region);
    else orphans.push(region);
  }

  const paired = new Set<CellResultRegion>();
  const out: ContinuousCell[] = [];
  for (const cell of cells) {
    const id = cell.explicitId ??
      (() => {
        const base = `cell-${hashText(cell.code)}`;
        let candidate = base;
        let n = 2;
        while (out.some((c) => c.id === candidate)) candidate = `${base}-${n++}`;
        return candidate;
      })();
    const codeHash = hashText(cell.code);
    const result = cell.result ?? results.get(id);
    const status: CellStatus =
      !result
        ? "pending"
        : result.code !== codeHash
          ? "pending"
          : result.status;
    if (result) paired.add(result);
    out.push({ ...cell, id, codeHash, status, result });
  }
  for (const region of results.values()) {
    if (!paired.has(region)) orphans.push(region);
  }
  return { cells: out, orphans };
}

export type CellTextEdit = { from: number; to: number; insert: string };

/** All edits needed to persist the given results and remove orphans. */
export function cellResultEdits(
  text: string,
  parsed: ParsedContinuousCells,
  results: Map<string, string>,
): CellTextEdit[] {
  const edits: CellTextEdit[] = [];
  for (const cell of parsed.cells) {
    const result = results.get(cell.id);
    if (result === undefined) continue;
    if (cell.result) {
      if (text.slice(cell.result.start, cell.result.end) === result) continue;
      edits.push({ from: cell.result.start, to: cell.result.end, insert: result });
    } else {
      const lineEnd = text.indexOf("\n", cell.end);
      const at = lineEnd < 0 ? text.length : lineEnd;
      const prefix = at === cell.end ? "\n" : "";
      edits.push({
        from: at,
        to: at,
        insert: `${prefix}${result}`,
      });
    }
  }
  for (const orphan of parsed.orphans) {
    let from = orphan.start;
    let to = orphan.end;
    // Include a line break on one side so removing orphaned markers does
    // not leave an empty line behind.
    if (text[to] === "\n") to++;
    else if (from > 0 && text[from - 1] === "\n") from--;
    edits.push({ from, to, insert: "" });
  }
  // De-duplicate and sort back-to-front.
  const unique = new Map<string, CellTextEdit>();
  for (const edit of edits) {
    unique.set(`${edit.from}:${edit.to}:${edit.insert}`, edit);
  }
  return [...unique.values()].sort((a, b) => b.from - a.from || b.to - a.to);
}

export function applyCellTextEdits(text: string, edits: CellTextEdit[]): string {
  let out = text;
  for (const edit of edits) {
    out = out.slice(0, edit.from) + edit.insert + out.slice(edit.to);
  }
  return out;
}

export function isContinuousCellFence(language: string): boolean {
  return CELL_LANGUAGES.has(language.toLowerCase());
}
