import { EditorView, ViewPlugin, type ViewUpdate } from "@codemirror/view";
import type { Client } from "../client.ts";
import { parseContinuousCells } from "./cell_regions.ts";
import {
  type ContinuousCellsResult,
  updateContinuousCells,
} from "./continuous_cells.ts";

const SETTLE_MS = 45;

function differs(a: string, b: string): boolean {
  if (a === b) return false;
  let from = 0;
  const max = Math.min(a.length, b.length);
  while (from < max && a.charCodeAt(from) === b.charCodeAt(from)) from++;
  let aTo = a.length;
  let bTo = b.length;
  while (
    aTo > from &&
    bTo > from &&
    a.charCodeAt(aTo - 1) === b.charCodeAt(bTo - 1)
  ) {
    aTo--;
    bTo--;
  }
  return aTo !== from || bTo !== from;
}

/**
 * Replaces only the changed span. Keeping the change narrow lets CodeMirror
 * map cursor/selection and keeps autosave from seeing a whole-page rewrite.
 */
function dispatchMinimal(view: EditorView, next: string): void {
  const current = view.state.doc.toString();
  if (current === next) return;
  let from = 0;
  const max = Math.min(current.length, next.length);
  while (from < max && current.charCodeAt(from) === next.charCodeAt(from)) {
    from++;
  }
  let currentTo = current.length;
  let nextTo = next.length;
  while (
    currentTo > from &&
    nextTo > from &&
    current.charCodeAt(currentTo - 1) === next.charCodeAt(nextTo - 1)
  ) {
    currentTo--;
    nextTo--;
  }
  view.dispatch({
    changes: { from, to: currentTo, insert: next.slice(from, nextTo) },
  });
}

class ContinuousCellsController {
  private timer: ReturnType<typeof setTimeout> | undefined;
  private running = false;
  private applying = false;
  private rerun = false;
  private disposed = false;
  private releaseInterest: (() => void) | undefined;
  private changedEvents = new Set<string>();

  constructor(private client: Client) {}

  schedule(delay = SETTLE_MS): void {
    if (this.disposed) return;
    clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = undefined;
      void this.run();
    }, delay);
  }

  dispose(): void {
    this.disposed = true;
    this.releaseInterest?.();
    this.releaseInterest = undefined;
    clearTimeout(this.timer);
    this.timer = undefined;
  }

  private async run(): Promise<void> {
    if (this.running || this.applying || this.disposed) {
      if (this.running) this.rerun = true;
      return;
    }
    if (this.client.isReadOnlyMode()) return;
    const view = this.client.editorView;
    if (!view) return;
    const text = view.state.doc.toString();
    const parsed = parseContinuousCells(text);
    if (parsed.cells.length === 0 && parsed.orphans.length === 0) {
      return;
    }
    this.running = true;
    let result: ContinuousCellsResult | undefined;
    const started = performance.now();
    try {
      result = await updateContinuousCells(text, {
        env: this.client.clientSystem.spaceLuaEnv.env,
        currentPage: this.client.currentPageMeta(),
        sourcePage: this.client.currentName(),
        changedEvents: this.changedEvents,
        track: (event) => {
          if (event) this.changedEvents.add(event);
        },
      });
      this.changedEvents.clear();
    } catch (e: any) {
      console.error("Error updating continuous cells:", e?.message ?? e);
    } finally {
      this.running = false;
    }
    // The user may have typed while cells were running. Never overwrite that
    // newer text with a result computed from the older snapshot.
    if (
      result &&
      !this.disposed &&
      view.state.doc.toString() === text &&
      !this.client.isReadOnlyMode()
    ) {
      this.applying = true;
      try {
        dispatchMinimal(view, result.text);
      } finally {
        this.applying = false;
      }
      this.watchDependencies(result);
    }
    if (
      this.running ||
      this.rerun ||
      (view.state.doc.toString() !== text &&
        parseContinuousCells(view.state.doc.toString()).cells.length > 0)
    ) {
      this.rerun = false;
      this.schedule(Math.max(0, SETTLE_MS - (performance.now() - started)));
    }
  }

  private watchDependencies(result: ContinuousCellsResult): void {
    this.releaseInterest?.();
    this.releaseInterest = undefined;
    const dependencies = new Set<string>();
    for (const cell of result.cells) {
      for (const dependency of cell.deps) dependencies.add(dependency);
    }
    if (dependencies.size === 0) return;
    this.releaseInterest = this.client.eventInterest.listen(
      dependencies,
      (event) => {
        this.changedEvents.add(event);
        this.schedule(0);
      },
    );
  }
}

const controllers = new WeakMap<Client, ContinuousCellsController>();

function controllerFor(client: Client): ContinuousCellsController {
  let controller = controllers.get(client);
  if (!controller) {
    controller = new ContinuousCellsController(client);
    controllers.set(client, controller);
  }
  return controller;
}

/** Automatically keeps `page-lua` / `lua-cell` results current. */
export function continuousCellsPlugin(client: Client) {
  return ViewPlugin.fromClass(
    class {
      constructor(_view: EditorView) {
        controllerFor(client).schedule(0);
      }

      update(update: ViewUpdate): void {
        if (update.docChanged) controllerFor(client).schedule();
      }

      destroy(): void {
        // The controller is per client: pages share it, so a view rebuild
        // does not cancel work for the same client.
      }
    },
  );
}

/** Explicit refresh, for commands and tests. */
export async function refreshContinuousCells(
  client: Client,
): Promise<ContinuousCellsResult | undefined> {
  const view = client.editorView;
  if (!view) return;
  const text = view.state.doc.toString();
  const result = await updateContinuousCells(text, {
    env: client.clientSystem.spaceLuaEnv.env,
    currentPage: client.currentPageMeta(),
    sourcePage: client.currentName(),
  });
  if (
    view.state.doc.toString() === text &&
    differs(text, result.text) &&
    !client.isReadOnlyMode()
  ) {
    dispatchMinimal(view, result.text);
  }
  return result;
}
