import { afterEach, describe, expect, test, vi } from "vitest";
import type { Client } from "./client.ts";
import {
  decodeSafetyText,
  formatSafetyLabel,
  requestSafetyContent,
  requestSafetyList,
  validSafetyEntry,
} from "./sync_recovery.ts";

function stubNeverRespondingServiceWorker() {
  vi.stubGlobal("navigator", {
    serviceWorker: {
      addEventListener: () => {},
      removeEventListener: () => {},
    },
  });
}

function fakeClient(): Client {
  return { postServiceWorkerMessage: vi.fn() } as unknown as Client;
}

describe("decodeSafetyText", () => {
  test("decodes valid UTF-8 bytes", () => {
    const data = new TextEncoder().encode("hello world");
    expect(decodeSafetyText(data)).toBe("hello world");
  });

  test("returns null for non-decodable bytes", () => {
    const data = new Uint8Array([0xff, 0xfe, 0xfd]);
    expect(decodeSafetyText(data)).toBeNull();
  });
});

describe("formatSafetyLabel", () => {
  test("formats a text entry as ISO timestamp and size", () => {
    const label = formatSafetyLabel({
      hash: "abc",
      size: 42,
      ts: Date.parse("2026-08-19T12:00:00.000Z"),
      binary: false,
    });
    expect(label).toBe("2026-08-19T12:00:00.000Z · 42 bytes");
  });

  test("flags binary entries", () => {
    const label = formatSafetyLabel({
      hash: "abc",
      size: 42,
      ts: Date.parse("2026-08-19T12:00:00.000Z"),
      binary: true,
    });
    expect(label).toBe("2026-08-19T12:00:00.000Z · 42 bytes (binary)");
  });

  test("formats a bad timestamp without throwing", () => {
    expect(
      formatSafetyLabel({
        hash: "abc",
        size: 42,
        ts: Number.NaN,
        binary: false,
      }),
    ).toBe("unknown time · 42 bytes");
  });
});

describe("validSafetyEntry", () => {
  test("rejects malformed stale revisions", () => {
    expect(
      validSafetyEntry({ hash: "good", size: 1, ts: 1, binary: false }),
    ).toBe(true);
    expect(
      validSafetyEntry({ hash: "bad", size: 1, ts: Number.NaN, binary: true }),
    ).toBe(false);
  });
});

describe("requestSafetyList/requestSafetyContent timeout", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  test("requestSafetyList resolves to undefined when the service worker never replies", async () => {
    vi.useFakeTimers();
    stubNeverRespondingServiceWorker();

    const resultPromise = requestSafetyList(fakeClient(), 3000);
    await vi.advanceTimersByTimeAsync(3000);

    expect(await resultPromise).toBeUndefined();
  });

  test("requestSafetyContent resolves to undefined when the service worker never replies", async () => {
    vi.useFakeTimers();
    stubNeverRespondingServiceWorker();

    const resultPromise = requestSafetyContent(fakeClient(), "somehash", 3000);
    await vi.advanceTimersByTimeAsync(3000);

    expect(await resultPromise).toBeUndefined();
  });

  test("requestSafetyList quarantines malformed entries and returns the valid ones", async () => {
    const listeners = new Set<(event: MessageEvent) => void>();
    const serviceWorker = {
      addEventListener: (_type: string, listener: (event: MessageEvent) => void) =>
        listeners.add(listener),
      removeEventListener: (
        _type: string,
        listener: (event: MessageEvent) => void,
      ) => listeners.delete(listener),
    };
    vi.stubGlobal("navigator", { serviceWorker });
    const client = {
      postServiceWorkerMessage: vi.fn(async () => {
        const event = {
          data: {
            type: "safety-list",
            entries: [
              { hash: "good", size: 3, ts: 1000, binary: false },
              { hash: "bad", size: 3, ts: Number.NaN, binary: false },
            ],
          },
        } as MessageEvent;
        for (const listener of listeners) listener(event);
      }),
    } as unknown as Client;

    expect(await requestSafetyList(client, 3000)).toEqual([
      { hash: "good", size: 3, ts: 1000, binary: false },
    ]);
  });
});
