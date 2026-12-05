import { hashSHA256 } from "@silverbulletmd/silverbullet/lib/crypto";
import { describe, expect, test, vi } from "vitest";
import { MemoryKvPrimitives } from "../data/memory_kv_primitives.ts";
import { DataStoreSpacePrimitives } from "../spaces/datastore_space_primitives.ts";
import type { HttpSpacePrimitives } from "../spaces/http_space_primitives.ts";
import { SpaceSync, SyncSnapshot } from "../spaces/sync.ts";
import { SyncEngine } from "./sync_engine.ts";

const encode = (s: string) => new TextEncoder().encode(s);

function setup() {
  const kv = new MemoryKvPrimitives();
  const local = new DataStoreSpacePrimitives(new MemoryKvPrimitives());
  const remote = new DataStoreSpacePrimitives(new MemoryKvPrimitives());
  // The engine only uses the SpacePrimitives surface of its remote
  const engine = new SyncEngine(
    kv,
    local,
    remote as unknown as HttpSpacePrimitives,
  );
  return { engine, local, remote };
}

function waitForEvent(
  engine: SyncEngine,
  pred: (path: string, ops: number) => boolean,
  timeoutMs = 5000,
): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error("timed out waiting for fileSyncComplete")),
      timeoutMs,
    );
    engine.on({
      fileSyncComplete: (path, ops) => {
        if (pred(path, ops)) {
          clearTimeout(timer);
          resolve();
        }
      },
    });
  });
}

describe("SyncEngine dirty queue", () => {
  test("requestFileSync syncs a locally written file", async () => {
    const { engine, local, remote } = setup();
    await local.writeFile("note.md", encode("hello"));
    await engine.start();
    const done = waitForEvent(engine, (p, ops) => p === "note.md" && ops >= 0);
    engine.requestFileSync("note.md", { type: "local" });
    await done;
    const { data } = await remote.readFile("note.md");
    expect(new TextDecoder().decode(data)).toBe("hello");
    engine.stop();
  });

  test("requestFileSync pushes a local deletion", async () => {
    const { engine, local, remote } = setup();
    await local.writeFile("note.md", encode("hello"));
    await engine.start();
    // Start's own full sync may get there first, leaving nothing to do here
    const pushed = waitForEvent(
      engine,
      (p, ops) => p === "note.md" && ops >= 0,
    );
    engine.requestFileSync("note.md", { type: "local" });
    await pushed;
    await remote.getFileMeta("note.md");

    await local.deleteFile("note.md");
    const deleted = waitForEvent(
      engine,
      (p, ops) => p === "note.md" && ops > 0,
    );
    engine.requestFileSync("note.md", { type: "local" });
    await deleted;
    await expect(remote.getFileMeta("note.md")).rejects.toThrow();
    engine.stop();
  });

  test("local echo is suppressed but still resolves waiters", async () => {
    const { engine, local } = setup();
    await engine.start();
    const meta = await local.writeFile("note.md", encode("hello"));
    // Fake a snapshot that already recorded this exact local write
    engine.snapshot.files.set("note.md", [meta.lastModified, 12345]);
    engine.snapshot.remoteHashes.set(
      "note.md",
      await hashSHA256(encode("hello")),
    );
    const done = waitForEvent(engine, (p, ops) => p === "note.md" && ops === 0);
    engine.requestFileSync("note.md", { type: "local" });
    await done; // suppressed -> fileSyncComplete(path, 0)
    engine.stop();
  });

  // The same setup with different bytes behind the same timestamp: an echo is
  // decided by content, so this one is real work (finding #4).
  test("a same-millisecond local write is not mistaken for an echo", async () => {
    const { engine, local, remote } = setup();
    await engine.start();
    const meta = await local.writeFile("note.md", encode("edited"));
    engine.snapshot.files.set("note.md", [meta.lastModified, 12345]);
    engine.snapshot.remoteHashes.set(
      "note.md",
      await hashSHA256(encode("synced")),
    );
    await remote.writeFile("note.md", encode("synced"), {
      ...meta,
      name: "note.md",
      lastModified: 12345,
    });

    const done = waitForEvent(engine, (p, ops) => p === "note.md" && ops > 0);
    engine.requestFileSync("note.md", { type: "local" });
    await done;
    expect(
      new TextDecoder().decode((await remote.readFile("note.md")).data),
    ).toBe("edited");
    engine.stop();
  });

  test("remote echo is suppressed without any remote access", async () => {
    const { engine } = setup();
    await engine.start();
    engine.snapshot.files.set("note.md", [100, 200]);
    const done = waitForEvent(engine, (p, ops) => p === "note.md" && ops === 0);
    engine.requestFileSync("note.md", { type: "remote", lastModified: 200 });
    await done;
    engine.stop();
  });

  test("realtime health TTL", () => {
    const { engine } = setup();
    expect(engine.isRealtimeHealthy()).toBe(false);
    engine.notifyRealtimeStatus(true);
    expect(engine.isRealtimeHealthy()).toBe(true);
    engine.notifyRealtimeStatus(false);
    expect(engine.isRealtimeHealthy()).toBe(false);
  });

  test("realtime health decays when the heartbeat stops", () => {
    vi.useFakeTimers();
    try {
      const { engine } = setup();
      engine.notifyRealtimeStatus(true);

      // Refreshed well inside the TTL: a live stream keeps reporting.
      vi.advanceTimersByTime(30_000);
      expect(engine.isRealtimeHealthy()).toBe(true);
      engine.notifyRealtimeStatus(true);

      // Then the reports stop -- a half-open connection delivers nothing, so
      // nothing refreshes this and it must expire on its own.
      vi.advanceTimersByTime(44_000);
      expect(engine.isRealtimeHealthy()).toBe(true);
      vi.advanceTimersByTime(2_000);
      expect(engine.isRealtimeHealthy()).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  test("requestSpaceSync triggers a full cycle", async () => {
    const { engine, local, remote } = setup();
    await engine.start();
    await local.writeFile("a.md", encode("a"));
    const done = new Promise<void>((resolve) => {
      engine.on({
        spaceSyncComplete: (ops) => {
          if (ops > 0) resolve();
        },
      });
    });
    engine.requestSpaceSync();
    await done;
    const { data } = await remote.readFile("a.md");
    expect(new TextDecoder().decode(data)).toBe("a");
    engine.stop();
  });
});

describe("SyncEngine bundled library conflicts", () => {
  test.each(["Library/Std.md", "Library/Std/Config.md"])(
    "%s converges to the read-only server version without recreating conflict copies",
    async (path) => {
      const { engine, local, remote } = setup();
      const snapshot = new SyncSnapshot();
      const sync = new SpaceSync(local, remote, {
        conflictResolver: engine.stdLibAwareConflictResolver.bind(engine),
        isSyncCandidate: () => true,
      });
      await local.writeFile(path, encode("old bundled page"));
      const meta = await remote.writeFile(path, encode("new bundled page"));
      await remote.writeFile(path, encode("new bundled page"), {
        ...meta,
        perm: "ro",
      });
      const copy = `${path.slice(0, -3)}.conflicted-${(await hashSHA256(encode("new bundled page"))).slice(0, 8)}.md`;
      const localCopy = await local.writeFile(copy, encode("new bundled page"));
      const remoteCopy = await remote.writeFile(
        copy,
        encode("new bundled page"),
      );
      snapshot.files.set(copy, [
        localCopy.lastModified,
        remoteCopy.lastModified,
      ]);
      const write = remote.writeFile.bind(remote);
      const writes = vi
        .spyOn(remote, "writeFile")
        .mockImplementation(async (name, data, suggestedMeta) => {
          if (name === path) throw new Error("Cannot write file: read-only");
          return write(name, data, suggestedMeta);
        });

      await local.deleteFile(copy);
      await sync.syncSingleFile(copy, snapshot);
      await expect(sync.syncSingleFile(path, snapshot)).resolves.toBe(1);
      expect((await local.readFile(path)).data).toEqual(
        encode("new bundled page"),
      );
      expect((await local.getFileMeta(path)).perm).toBe("ro");
      expect(writes).not.toHaveBeenCalled();
      expect(await sync.syncFiles(snapshot)).toBe(0);
      expect((await local.fetchFileList()).map((file) => file.name)).toEqual([
        path,
      ]);
      expect((await remote.fetchFileList()).map((file) => file.name)).toEqual([
        path,
      ]);
    },
  );

  test.each([
    "Library/Repository/Std.md",
    "Library/StdCustom.md",
    "Library/Std.conflicted-example.md",
  ])(
    "%s preserves editable local content and does not resurrect a deleted conflict copy",
    async (path) => {
      const { engine, local, remote } = setup();
      const snapshot = new SyncSnapshot();
      const sync = new SpaceSync(local, remote, {
        conflictResolver: engine.stdLibAwareConflictResolver.bind(engine),
        isSyncCandidate: () => true,
      });
      await local.writeFile(path, encode("local configuration"));
      await remote.writeFile(path, encode("remote configuration"));
      await sync.syncSingleFile(path, snapshot);
      expect((await remote.readFile(path)).data).toEqual(
        encode("local configuration"),
      );
      const copy = (await local.fetchFileList()).find(
        (file) => file.name !== path,
      )!;
      expect((await local.readFile(copy.name)).data).toEqual(
        encode("remote configuration"),
      );
      await local.deleteFile(copy.name);
      await sync.syncSingleFile(copy.name, snapshot);
      expect(await sync.syncFiles(snapshot)).toBe(0);
      expect((await remote.fetchFileList()).map((file) => file.name)).toEqual([
        path,
      ]);
    },
  );
});

describe("SyncEngine rename transactions", () => {
  const fileNames = async (space: DataStoreSpacePrimitives) =>
    (await space.fetchFileList()).map((file) => file.name).sort();

  // Simulates the client's moveByRename local half: write the new path, then
  // delete the old one, exactly like batchRenameFiles does.
  async function localRename(
    local: DataStoreSpacePrimitives,
    from: string,
    to: string,
  ): Promise<void> {
    const { data, meta } = await local.readFile(from);
    await local.writeFile(to, data, meta);
    await local.deleteFile(from);
  }

  // Pushes the starting files to the "remote" via an ordinary full sync.
  // Polls rather than waiting on fileSyncComplete: start() already kicked off
  // a cycle, so the event can fire before a listener is registered.
  async function seedSyncedFiles(
    remote: DataStoreSpacePrimitives,
    paths: string[],
  ): Promise<void> {
    const wanted = new Set(paths);
    await vi.waitFor(async () => {
      const names = new Set(
        (await remote.fetchFileList()).map((file) => file.name),
      );
      for (const path of wanted) {
        expect(names.has(path)).toBe(true);
      }
    });
  }

  test("a rename reaches the remote as one ordered move", async () => {
    const { engine, local, remote } = setup();
    await local.writeFile("old.md", encode("rename me"));
    await engine.start();
    await seedSyncedFiles(remote, ["old.md"]);
    expect(await fileNames(remote)).toEqual(["old.md"]);

    const done = waitForEvent(engine, (p) => p === "old.md");
    await engine.requestRename([{ from: "old.md", to: "new.md" }]);
    await localRename(local, "old.md", "new.md");
    await done;

    // File tree on the remote: the new name present, the old one gone, once.
    expect(await fileNames(remote)).toEqual(["new.md"]);
    expect(new TextDecoder().decode((await remote.readFile("new.md")).data))
      .toBe("rename me");
    await expect(remote.getFileMeta("old.md")).rejects.toThrow();
    // Local tree matches.
    expect(await fileNames(local)).toEqual(["new.md"]);
    engine.stop();
  });

  test("the new path is written remotely before the old one is deleted", async () => {
    const { engine, local, remote } = setup();
    await local.writeFile("old.md", encode("visible throughout"));
    await engine.start();
    await seedSyncedFiles(remote, ["old.md"]);

    const order: string[] = [];
    const writeThrough = remote.writeFile.bind(remote);
    const deleteThrough = remote.deleteFile.bind(remote);
    vi.spyOn(remote, "writeFile").mockImplementation(
      async (path: string, data: Uint8Array, meta?: any) => {
        order.push(`write:${path}`);
        return writeThrough(path, data, meta);
      },
    );
    vi.spyOn(remote, "deleteFile").mockImplementation(async (path: string) => {
      order.push(`delete:${path}`);
      // At the moment the old path is retired, the new one must already be
      // readable: a peer polling in this exact instant sees two names, never
      // zero.
      expect(new TextDecoder().decode((await remote.readFile("new.md")).data))
        .toBe("visible throughout");
      await deleteThrough(path);
    });

    const done = waitForEvent(engine, (p) => p === "old.md");
    await engine.requestRename([{ from: "old.md", to: "new.md" }]);
    await localRename(local, "old.md", "new.md");
    await done;

    expect(order.indexOf("write:new.md")).toBeGreaterThanOrEqual(0);
    expect(order.indexOf("write:new.md")).toBeLessThan(
      order.indexOf("delete:old.md"),
    );
    expect(await fileNames(remote)).toEqual(["new.md"]);
    engine.stop();
  });

  test("a failed remote delete rolls the local replica back to the old path", async () => {
    const { engine, local, remote } = setup();
    await local.writeFile("old.md", encode("roll me back"));
    await engine.start();
    await seedSyncedFiles(remote, ["old.md"]);

    vi.spyOn(remote, "deleteFile").mockRejectedValue(
      new Error("remote unavailable"),
    );

    // requestRename captures the pre-move local tree before queuing, so the
    // rollback snapshot holds old.md even though the move deletes it next.
    await engine.requestRename([{ from: "old.md", to: "new.md" }]);
    await localRename(local, "old.md", "new.md");

    // After the retry budget is spent the local tree is back at the state it
    // had at capture time, byte for byte.
    await vi.waitFor(async () => {
      expect(await fileNames(local)).toEqual(["old.md"]);
    });
    expect(new TextDecoder().decode((await local.readFile("old.md")).data))
      .toBe("roll me back");
    await expect(local.getFileMeta("new.md")).rejects.toThrow();
    // The remote keeps the copy the transaction placed, and the old path
    // survives there too: nothing was ever observed as missing.
    expect(new TextDecoder().decode((await remote.readFile("old.md")).data))
      .toBe("roll me back");
    expect(new TextDecoder().decode((await remote.readFile("new.md")).data))
      .toBe("roll me back");
    vi.restoreAllMocks();
    engine.stop();
  });

  test("ordinary saves still queue independently of a rename", async () => {
    const { engine, local, remote } = setup();
    await local.writeFile("old.md", encode("moved"));
    await local.writeFile("note.md", encode("plain save"));
    await engine.start();
    await seedSyncedFiles(remote, ["old.md", "note.md"]);

    const allDone = Promise.all([
      waitForEvent(engine, (p) => p === "old.md"),
      waitForEvent(engine, (p, ops) => p === "note.md" && ops > 0),
    ]);
    await engine.requestRename([{ from: "old.md", to: "new.md" }]);
    await localRename(local, "old.md", "new.md");
    await local.writeFile("note.md", encode("plain save edited"));
    engine.requestFileSync("note.md", { type: "local" });
    await allDone;

    expect(await fileNames(remote)).toEqual(["new.md", "note.md"]);
    expect(new TextDecoder().decode((await remote.readFile("note.md")).data))
      .toBe("plain save edited");
    engine.stop();
  });
});

// End-to-end check of the whole fix: a second client ("the peer") polls the
// remote file tree throughout a drag-rename and must never observe a moment
// where neither the old nor the new name resolves; a sync history records the
// ordered operations the transaction performed.
describe("SyncEngine rename end-to-end", () => {
  const encode = (s: string) => new TextEncoder().encode(s);
  const decode = (data: Uint8Array) => new TextDecoder().decode(data);

  test("a polling peer never sees the file vanish, and history stays ordered", async () => {
    const kv = new MemoryKvPrimitives();
    const local = new DataStoreSpacePrimitives(new MemoryKvPrimitives());
    const remote = new DataStoreSpacePrimitives(new MemoryKvPrimitives());
    const engine = new SyncEngine(
      kv,
      local,
      remote as unknown as HttpSpacePrimitives,
    );
    // Stretch the write-then-delete window so a 1ms poll is guaranteed to
    // observe the overlap; the ordering guarantee under test is unchanged.
    const deleteThrough = remote.deleteFile.bind(remote);
    vi.spyOn(remote, "deleteFile").mockImplementation(async (path: string) => {
      await new Promise((r) => setTimeout(r, 5));
      return deleteThrough(path);
    });

    await local.writeFile("Projects/brief.md", encode("initial content"));
    await engine.start();
    // Wait for the initial full sync to publish the starting file.
    await vi.waitFor(async () => {
      expect(
        (await remote.fetchFileList()).map((f) => f.name),
      ).toContain("Projects/brief.md");
    });

    // Sync history: every fileSyncComplete event the transaction emits.
    const history: Array<{ path: string; operations: number }> = [];
    engine.on({
      fileSyncComplete: (path, operations) => {
        history.push({ path, operations });
      },
    });

    // The peer polls the remote tree rapidly for the whole rename.
    const peerObservations: string[][] = [];
    let peerMissing = false;
    const stopPolling = { done: false };
    const poll = async () => {
      while (!stopPolling.done) {
        const names = (await remote.fetchFileList()).map((f) => f.name);
        peerObservations.push(names);
        const hasOld = names.includes("Projects/brief.md");
        const hasNew = names.includes("Projects/renamed.md");
        if (!hasOld && !hasNew) {
          peerMissing = true;
        }
        await new Promise((r) => setTimeout(r, 1));
      }
    };
    const polling = poll();

    // The gesture: queue the transaction (snapshot taken pre-move), then the
    // local space applies the write-new/delete-old half.
    await engine.requestRename([
      { from: "Projects/brief.md", to: "Projects/renamed.md" },
    ]);
    const { data, meta } = await local.readFile("Projects/brief.md");
    await local.writeFile("Projects/renamed.md", data, meta);
    await local.deleteFile("Projects/brief.md");

    // The remote tree converges on the new name.
    await vi.waitFor(async () => {
      const names = (await remote.fetchFileList()).map((f) => f.name);
      expect(names).toContain("Projects/renamed.md");
      expect(names).not.toContain("Projects/brief.md");
    });
    stopPolling.done = true;
    await polling;

    // 1. The peer never observed a tree with neither name present.
    expect(peerMissing).toBe(false);
    expect(peerObservations.length).toBeGreaterThan(0);
    // At least one observation caught the overlap window (both names).
    const sawOverlap = peerObservations.some(
      (names) =>
        names.includes("Projects/brief.md") &&
        names.includes("Projects/renamed.md"),
    );
    expect(sawOverlap).toBe(true);

    // 2. File tree check, both replicas: new name only, content intact.
    const remoteNames = (await remote.fetchFileList()).map((f) => f.name);
    expect(remoteNames).toContain("Projects/renamed.md");
    expect(remoteNames).not.toContain("Projects/brief.md");
    expect(decode((await remote.readFile("Projects/renamed.md")).data)).toBe(
      "initial content",
    );
    expect(
      (await local.fetchFileList()).map((f) => f.name),
    ).toEqual(["Projects/renamed.md"]);

    // 3. Sync history check: the transaction reported both halves, and every
    //    "new" entry is recorded no later than its matching "old" entry.
    const newIndex = history.findIndex(
      (h) => h.path === "Projects/renamed.md",
    );
    const oldIndex = history.findIndex(
      (h) => h.path === "Projects/brief.md",
    );
    expect(newIndex).toBeGreaterThanOrEqual(0);
    expect(oldIndex).toBeGreaterThanOrEqual(0);
    expect(newIndex).toBeLessThanOrEqual(oldIndex);

    engine.stop();
  });
});
