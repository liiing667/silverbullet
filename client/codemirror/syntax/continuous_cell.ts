import type { EditorState, Range } from "@codemirror/state";
import { Decoration, WidgetType } from "@codemirror/view";
import { parseContinuousCells } from "../../space_lua/cell_regions.ts";
import { decoratorStateField, isCursorInRange } from "../util.ts";

class CellStatusWidget extends WidgetType {
  constructor(
    readonly status: "confirmed" | "pending" | "failed",
    readonly id: string | undefined,
  ) {
    super();
  }

  toDOM(): HTMLElement {
    const badge = document.createElement("span");
    badge.className = `sb-cell-status sb-cell-status-${this.status}`;
    badge.dataset.cellStatus = this.status;
    badge.setAttribute("role", "status");
    badge.textContent =
      this.status === "confirmed"
        ? "Confirmed cell result"
        : this.status === "pending"
          ? "Cell result · pending update"
          : "Cell result · update failed";
    if (this.id) badge.title = this.id;
    return badge;
  }

  override eq(other: CellStatusWidget): boolean {
    return other.status === this.status && other.id === this.id;
  }
}

class CellEndWidget extends WidgetType {
  toDOM(): HTMLElement {
    const end = document.createElement("span");
    end.className = "sb-cell-result-end";
    end.textContent = "End cell result";
    return end;
  }

  override eq(): boolean {
    return true;
  }
}

function decorate(state: EditorState) {
  const parsed = parseContinuousCells(state.doc.toString());
  const decorations: Range<Decoration>[] = [];
  for (const cell of parsed.cells) {
    const result = cell.result;
    if (!result || isCursorInRange(state, [result.start, result.end])) {
      continue;
    }
    const status = cell.status;
    const openText = state.doc.sliceString(result.start, result.bodyFrom - 1);
    if (openText.startsWith("<!--#")) {
      decorations.push(
        Decoration.replace({
          widget: new CellStatusWidget(status, result.id),
        }).range(result.start, result.bodyFrom - 1),
      );
    }
    const closeText = state.doc.sliceString(result.bodyTo, result.end);
    if (closeText.startsWith("<!--/")) {
      decorations.push(
        Decoration.replace({ widget: new CellEndWidget() }).range(
          result.bodyTo,
          result.end,
        ),
      );
    }
  }
  return Decoration.set(decorations, true);
}

/** Shows a persisted cell's status without hiding its confirmed result body. */
export function continuousCellStatusPlugin() {
  return decoratorStateField(decorate);
}
