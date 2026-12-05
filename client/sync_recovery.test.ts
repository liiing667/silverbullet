import { afterEach, describe, expect, test, vi } from "vitest";
import type { Client } from "./client.ts";
import {
  decodeSafetyText,
  formatSafetyLabel,
  requestSafetyContent,
  requestSafetyList,
} from "./sync_recovery.ts";
import type { ServiceWorkerSourceMessage } from "./types/ui.ts";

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

function stubServiceWorker() {
  const listeners = new Set<(event: MessageEvent) => void>();
  const serviceWorker = {
    addEventListener: (
      type: string,
      listener: (event: MessageEvent) => void,
    ) => {
      if (type === "message") listeners.add(listener);
    },
    removeEventListener: (
      type: string,
      listener: (event: MessageEvent) => void,
    ) => {
      if (type === "message") listeners.delete(listener);
    },
  };
  vi.stubGlobal("navigator", { serviceWorker });
  return {
    dispatch: (message: ServiceWorkerSourceMessage) => {
      for (const listener of [...listeners]) {
        listener({ data: message } as MessageEvent);
      }
    },
  };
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

  test("requestSafetyList resolves as soon as the service worker replies", async () => {
    const sw = stubServiceWorker();
    const client = fakeClient();

    const resultPromise = requestSafetyList(client, 3000);
    sw.dispatch({
      type: "safety-list",
      entries: [{ hash: "abc", size: 5, ts: 1, binary: false }],
    });

    await expect(resultPromise).resolves.toEqual([
      { hash: "abc", size: 5, ts: 1, binary: false },
    ]);
    expect(client.postServiceWorkerMessage).toHaveBeenCalledTimes(1);
  });

  test("requestSafetyList caches a reply that arrives after the timeout", async () => {
    vi.useFakeTimers();
    const sw = stubServiceWorker();
    const client = fakeClient();

    const firstRequest = requestSafetyList(client, 3000);
    await vi.advanceTimersByTimeAsync(3000);
    await expect(firstRequest).resolves.toBeUndefined();

    const entries = [{ hash: "late", size: 12, ts: 42, binary: false }];
    sw.dispatch({ type: "safety-list", entries });

    // A second call reads the cached late reply and doesn't send list-safety again.
    await expect(requestSafetyList(client, 3000)).resolves.toEqual(entries);
    await expect(requestSafetyList(client, 3000)).resolves.toEqual(entries);
    expect(client.postServiceWorkerMessage).toHaveBeenCalledTimes(1);
    expect(client.postServiceWorkerMessage).toHaveBeenCalledWith({
      type: "list-safety",
    });
  });

  test("requestSafetyList joins an in-flight request instead of sending another", async () => {
    vi.useFakeTimers();
    const sw = stubServiceWorker();
    const client = fakeClient();

    const firstRequest = requestSafetyList(client, 3000);
    await vi.advanceTimersByTimeAsync(3000);
    await expect(firstRequest).resolves.toBeUndefined();

    // The first reply is still in flight; the retry must reuse that request.
    const retry = requestSafetyList(client, 3000);
    const entries = [{ hash: "slow", size: 7, ts: 9, binary: true }];
    sw.dispatch({ type: "safety-list", entries });

    await expect(retry).resolves.toEqual(entries);
    expect(client.postServiceWorkerMessage).toHaveBeenCalledTimes(1);
  });

  test("requestSafetyContent caches a reply that arrives after the timeout", async () => {
    vi.useFakeTimers();
    const sw = stubServiceWorker();
    const client = fakeClient();
    const data = new TextEncoder().encode("recovered text");

    const firstRequest = requestSafetyContent(client, "late-hash", 3000);
    await vi.advanceTimersByTimeAsync(3000);
    await expect(firstRequest).resolves.toBeUndefined();

    sw.dispatch({ type: "safety-content", hash: "late-hash", data });

    await expect(
      requestSafetyContent(client, "late-hash", 3000),
    ).resolves.toEqual(data);
    expect(client.postServiceWorkerMessage).toHaveBeenCalledTimes(1);
    expect(client.postServiceWorkerMessage).toHaveBeenCalledWith({
      type: "get-safety",
      hash: "late-hash",
    });
  });

  test("requestSafetyContent caches a late null reply", async () => {
    vi.useFakeTimers();
    const sw = stubServiceWorker();
    const client = fakeClient();

    const firstRequest = requestSafetyContent(client, "gone", 3000);
    await vi.advanceTimersByTimeAsync(3000);
    await expect(firstRequest).resolves.toBeUndefined();

    sw.dispatch({ type: "safety-content", hash: "gone", data: null });

    await expect(
      requestSafetyContent(client, "gone", 3000),
    ).resolves.toBeNull();
    expect(client.postServiceWorkerMessage).toHaveBeenCalledTimes(1);
  });

  test("a timed-out recovery flow can be completed from cached replies", async () => {
    vi.useFakeTimers();
    const sw = stubServiceWorker();
    const client = fakeClient();
    const history = new TextEncoder().encode("recovered from history\n");
    const entries = [
      {
        hash: "history-entry",
        size: history.byteLength,
        ts: Date.parse("2026-08-19T12:00:00.000Z"),
        binary: false,
      },
    ];

    // The restore panel's list request misses its deadline.
    const firstList = requestSafetyList(client, 3000);
    await vi.advanceTimersByTimeAsync(3000);
    await expect(firstList).resolves.toBeUndefined();

    // The service worker finishes a few milliseconds later; opening the panel
    // again shows the same options that the first reply carried.
    sw.dispatch({ type: "safety-list", entries });
    await expect(requestSafetyList(client, 3000)).resolves.toEqual(entries);
    expect(formatSafetyLabel(entries[0])).toBe(
      "2026-08-19T12:00:00.000Z · 23 bytes",
    );

    // Loading the selected revision is slow too, and is retried from its cache.
    const firstContent = requestSafetyContent(client, "history-entry", 3000);
    await vi.advanceTimersByTimeAsync(3000);
    await expect(firstContent).resolves.toBeUndefined();
    sw.dispatch({
      type: "safety-content",
      hash: "history-entry",
      data: history,
    });
    const data = await requestSafetyContent(client, "history-entry", 3000);
    expect(data && decodeSafetyText(data)).toBe("recovered from history\n");

    // One list-safety and one get-safety request, no retries.
    expect(client.postServiceWorkerMessage).toHaveBeenCalledTimes(2);
  });
});
