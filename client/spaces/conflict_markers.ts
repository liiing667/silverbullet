const SB_START_PREFIX = "<<<<<<< SB sha256:";

function stripTrailingCR(text: string): string {
  return text.endsWith("\r") ? text.slice(0, -1) : text;
}

/**
 * Fenced-code awareness for sync-time marker checks. A conflict example in
 * documentation is prose, not a page to pause the space over. Fences indented
 * by up to three spaces open; the closing delimiter must use the same
 * character and be at least as long, as in Markdown.
 */
function computeFenceMask(lines: string[]): boolean[] {
  const mask = new Array<boolean>(lines.length).fill(false);
  let fenceChar: "`" | "~" | null = null;
  let fenceLen = 0;

  for (let i = 0; i < lines.length; i++) {
    const trimmed = stripTrailingCR(lines[i]).replace(/^ {0,3}/, "");
    if (fenceChar === null) {
      const open = /^(`{3,}|~{3,})/.exec(trimmed);
      if (open) {
        fenceChar = open[1][0] as "`" | "~";
        fenceLen = open[1].length;
      }
      continue;
    }
    const closeRe = fenceChar === "`" ? /^`{3,}\s*$/ : /^~{3,}\s*$/;
    if (closeRe.test(trimmed) && trimmed.trimEnd().length >= fenceLen) {
      fenceChar = null;
      fenceLen = 0;
      continue;
    }
    mask[i] = true;
  }

  return mask;
}

/**
 * Whether text carries an SB conflict marker that is not merely a fenced
 * example. This intentionally accepts incomplete blocks too: the opening
 * marker alone is enough to keep an interrupted conflict from being pushed
 * into the next sync.
 */
export function hasUnresolvedSbConflictMarkers(text: string): boolean {
  const lines = text.split("\n");
  const fenceMask = computeFenceMask(lines);
  return lines.some(
    (line, index) =>
      !fenceMask[index] && stripTrailingCR(line).startsWith(SB_START_PREFIX),
  );
}
