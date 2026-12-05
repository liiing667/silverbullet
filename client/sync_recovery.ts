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
  // A safety entry restored from an older browser may have a corrupt
  // timestamp. Formatting it must not throw: that would take the whole
  // recovery list down before any other revision could be selected.
  const stamp =
    Number.isFinite(entry.ts) && !Number.isNaN(new Date(entry.ts).getTime())
      ? new Date(entry.ts).toISOString()
      : "unknown time";
  const size = Number.isFinite(entry.size) ? entry.size : 0;
  const label = `${stamp} · ${size} bytes`;
  return entry.binary ? `${label} (binary)` : label;
}

/** Only entries the recovery picker can actually use. Bad entries are
 * quarantined at the list boundary so a single corrupt record cannot block
 * the rest of the batch. */
export function validSafetyEntry(entry: unknown): entry is SafetyEntry {
  const e = entry as Partial<SafetyEntry> | undefined;
  return (
    !!e &&
    typeof e === "object" &&
    typeof e.hash === "string" &&
    e.hash.length > 0 &&
    typeof e.size === "number" &&
    Number.isFinite(e.size) &&
    typeof e.ts === "number" &&
    Number.isFinite(e.ts) &&
    typeof e.binary === "boolean"
  );
}

const safetyListTimeoutMs = 3000;
const safetyContentTimeoutMs = 3000;

/** `undefined` return means the service worker didn't reply within `timeoutMs`. */
export function requestSafetyList(
  client: Client,
  timeoutMs = safetyListTimeoutMs,
): Promise<SafetyEntry[] | undefined> {
  if (!navigator.serviceWorker) return Promise.resolve(undefined);
  return new Promise((resolve) => {
    let settled = false;
    const finish = (entries: SafetyEntry[] | undefined) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      navigator.serviceWorker.removeEventListener("message", listener);
      resolve(entries);
    };
    const listener = (event: MessageEvent) => {
      const message: ServiceWorkerSourceMessage = event.data;
      if (message.type === "safety-list") {
        const entries = Array.isArray(message.entries)
          ? message.entries.filter((entry) => {
              const ok = validSafetyEntry(entry);
              if (!ok) {
                console.warn("Quarantined an unreadable stale revision", entry);
              }
              return ok;
            })
          : [];
        finish(entries);
      }
    };
    const timeout = setTimeout(() => finish(undefined), timeoutMs);
    navigator.serviceWorker.addEventListener("message", listener);
    void client.postServiceWorkerMessage({ type: "list-safety" });
  });
}

/** `undefined` return means the service worker didn't reply within `timeoutMs`;
 * `null` means it replied but had no data for that hash. */
export function requestSafetyContent(
  client: Client,
  hash: string,
  timeoutMs = safetyContentTimeoutMs,
): Promise<Uint8Array | null | undefined> {
  if (!navigator.serviceWorker) return Promise.resolve(undefined);
  return new Promise((resolve) => {
    let settled = false;
    const finish = (data: Uint8Array | null | undefined) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      navigator.serviceWorker.removeEventListener("message", listener);
      resolve(data);
    };
    const listener = (event: MessageEvent) => {
      const message: ServiceWorkerSourceMessage = event.data;
      if (message.type === "safety-content" && message.hash === hash) {
        finish(
          message.data instanceof Uint8Array
            ? message.data
            : message.data === null
              ? null
              : undefined,
        );
      }
    };
    const timeout = setTimeout(() => finish(undefined), timeoutMs);
    navigator.serviceWorker.addEventListener("message", listener);
    void client.postServiceWorkerMessage({ type: "get-safety", hash });
  });
}
