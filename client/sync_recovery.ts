import type { Client } from "./client.ts";
import type { ServiceWorkerSourceMessage } from "./types/ui.ts";

export type SafetyEntry = {
  hash: string;
  size: number;
  ts: number;
  binary: boolean;
};

export function decodeSafetyText(data: Uint8Array): string | null {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(data);
  } catch {
    return null;
  }
}

export function formatSafetyLabel(entry: SafetyEntry): string {
  const label = `${new Date(entry.ts).toISOString()} · ${entry.size} bytes`;
  return entry.binary ? `${label} (binary)` : label;
}

const safetyListTimeoutMs = 3000;
const safetyContentTimeoutMs = 3000;

type PendingResult<T> = {
  promise: Promise<T>;
  resolve: (value: T) => void;
};

type SafetyState = {
  list: {
    cached?: SafetyEntry[];
    pending?: PendingResult<SafetyEntry[]>;
  };
  content: {
    cached: Map<string, Uint8Array | null>;
    pending: Map<string, PendingResult<Uint8Array | null>>;
  };
};

// Keep the state next to the service worker that produced it. A worker update
// replaces the container, and tests may use a fresh container per case.
const safetyStates = new WeakMap<object, SafetyState>();

function pendingResult<T>(): PendingResult<T> {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

function safetyState(serviceWorker: ServiceWorkerContainer): SafetyState {
  const state = safetyStates.get(serviceWorker);
  if (state) return state;

  const newState: SafetyState = {
    list: {},
    content: { cached: new Map(), pending: new Map() },
  };
  // A late reply must still be stored even when the caller already timed out,
  // so this listener stays installed for the lifetime of the worker. Otherwise
  // the next request would have to ask the service worker again (and may end
  // up with an empty result while the engine is still busy).
  serviceWorker.addEventListener("message", (event: MessageEvent) => {
    const message: ServiceWorkerSourceMessage = event.data;
    if (message.type === "safety-list") {
      newState.list.cached = message.entries;
      const pending = newState.list.pending;
      newState.list.pending = undefined;
      pending?.resolve(message.entries);
    } else if (message.type === "safety-content") {
      newState.content.cached.set(message.hash, message.data);
      const pending = newState.content.pending.get(message.hash);
      if (pending) {
        newState.content.pending.delete(message.hash);
        pending.resolve(message.data);
      }
    }
  });
  safetyStates.set(serviceWorker, newState);
  return newState;
}

function waitForResult<T>(
  promise: Promise<T>,
  timeoutMs: number,
): Promise<T | undefined> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (value: T | undefined) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      resolve(value);
    };
    const timeout = setTimeout(() => finish(undefined), timeoutMs);
    void promise.then((value) => finish(value));
  });
}

/** `undefined` return means the service worker didn't reply within `timeoutMs`. */
export function requestSafetyList(
  client: Client,
  timeoutMs = safetyListTimeoutMs,
): Promise<SafetyEntry[] | undefined> {
  if (!navigator.serviceWorker) return Promise.resolve(undefined);
  const serviceWorker = navigator.serviceWorker;
  const state = safetyState(serviceWorker);
  if (state.list.cached !== undefined) {
    return Promise.resolve(state.list.cached);
  }
  let pending = state.list.pending;
  if (!pending) {
    pending = pendingResult<SafetyEntry[]>();
    state.list.pending = pending;
    void client.postServiceWorkerMessage({ type: "list-safety" });
  }
  return waitForResult(pending.promise, timeoutMs);
}

/** `undefined` return means the service worker didn't reply within `timeoutMs`;
 * `null` means it replied but had no data for that hash. */
export function requestSafetyContent(
  client: Client,
  hash: string,
  timeoutMs = safetyContentTimeoutMs,
): Promise<Uint8Array | null | undefined> {
  if (!navigator.serviceWorker) return Promise.resolve(undefined);
  const serviceWorker = navigator.serviceWorker;
  const state = safetyState(serviceWorker);
  if (state.content.cached.has(hash)) {
    return Promise.resolve(state.content.cached.get(hash)!);
  }
  let pending = state.content.pending.get(hash);
  if (!pending) {
    pending = pendingResult<Uint8Array | null>();
    state.content.pending.set(hash, pending);
    void client.postServiceWorkerMessage({ type: "get-safety", hash });
  }
  return waitForResult(pending.promise, timeoutMs);
}
