import { expect, test } from "vitest";
import { hasUnresolvedSbConflictMarkers } from "./conflict_markers.ts";

test("detects complete and incomplete SB conflict markers", () => {
  expect(
    hasUnresolvedSbConflictMarkers(
      "<<<<<<< SB sha256:aaaa\nmine\n||||||| SB BASE sha256:bbbb\nbase\n=======\ntheirs\n>>>>>>> SB sha256:cccc\n",
    ),
  ).toBe(true);
  expect(
    hasUnresolvedSbConflictMarkers(
      "<<<<<<< SB sha256:aaaa\nmine\n||||||| SB BASE sha256:bbbb\nbase\n=======\ntheirs\n",
    ),
  ).toBe(true);
});

test("does not pause sync over fenced documentation examples", () => {
  expect(
    hasUnresolvedSbConflictMarkers(
      "Conflict example:\n```\n<<<<<<< SB sha256:aaaa\nmine\n=======\ntheirs\n```\n",
    ),
  ).toBe(false);
  expect(hasUnresolvedSbConflictMarkers("ordinary prose\n")).toBe(false);
  expect(
    hasUnresolvedSbConflictMarkers("<<<<<<< HEAD\nnot an SB marker\n"),
  ).toBe(false);
});
