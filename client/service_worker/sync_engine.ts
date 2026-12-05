import { jitter } from "@silverbulletmd/silverbullet/lib/async";
import { notFoundError } from "@silverbulletmd/silverbullet/constants";
import type { FileMeta } from "@silverbulletmd/silverbullet/type/index";
import { compile as gitIgnoreCompiler } from "gitignore-parser";
import type { KvPrimitives } from "../data/kv_primitives.ts";
import { EventEmitter } from "../plugos/event.ts";
import { BaseStore } from "../spaces/base_store.ts";
import { isStdLibFile } from "../spaces/constants.ts";
import type { HttpSpacePrimitives } from "../spaces/http_space_primitives.ts";
import type { SpacePrimitives } from "../spaces/space_primitives.ts";
import {
  isMergeEligible,
  SpaceSync,
  type SyncSignal,
  SyncSnapshot,
  type SyncStatus,
} from "../spaces/sync.ts";
import {
  DirtyQueue,
  localWriteIsEcho,
  type RenameTransaction,
  signalFor,
  type SyncOrigin,
  shouldSkip,
} from "./dirty_queue.ts";

const syncSnapshotKey = ["$sync", "snapshot"];
const syncInterval = 20;
const syncIntervalRealtimeHealthy = 60;
const realtimeHealthTtlMs = 45_000;
// A snapshot write serializes every entry, so saving it after each file would
// make a first sync of a large space quadratic. The cycle saves it once more
// when it ends.
const progressSnapshotSaveIntervalMs = 2_000;

type SyncEngineEvents = {
  // Full sync cycle has completed
  spaceSyncComplete: (operations: number) => void | Promise<void>;

  // A single file syncle has completed
  fileSyncComplete: (path: string, operations: number) => void | Promise<void>;

  syncError: (error: Error, path?: string) => void | Promise<void>;

  // Sync conflict occurred
  syncConflict: (path: string) => void | Promise<void>;

  // A local deletion was suppressed because the file was edited elsewhere
  suppressedDeletion: (path: string) => void | Promise<void>;

  // A file was pulled from the server and is now locally present
  fileSynced: (path: string) => void | Promise<void>;

  // Sync progress updated
  syncProgress: (
    syncStatus: SyncStatus,
    snapshot: SyncSnapshot,
  ) => void | Promise<void>;
};

export type SyncConfig = {
  syncDocuments?: boolean;
  syncIgnore?: string;
};

/**
 * Thin wrapper around SpaceSync, adds snapshot persistence and a few other things
 */
export class SyncEngine extends EventEmitter<SyncEngineEvents> {
  spaceSync!: SpaceSync;

  private syncConfig: SyncConfig = {
    syncDocuments: true,
  };

  stopping = false;
  syncAccepts: (path: string) => boolean = () => true;
  snapshot!: SyncSnapshot;

  private queue = new DirtyQueue();
  private realtimeHealthyUntil = 0;
  private baseStore!: BaseStore;

  constructor(
    private kv: KvPrimitives,
    readonly local: SpacePrimitives,
    readonly remote: HttpSpacePrimitives,
  ) {
    super();
  }

  listSafety(): Promise<{ hash: string; size: number; ts: number }[]> {
    return this.baseStore.listSafety();
  }

  getSafety(hash: string): Promise<Uint8Array | null> {
    return this.baseStore.getSafety(hash);
  }

  requestFileSync(path: string, origin: SyncOrigin) {
    this.queue.mark(path, origin);
  }

  /**
   * Queues one move (or an ordered batch of moves from a single drag/rename
   * gesture) as a single transaction. The two halves of every move are synced
   * together, in order, never as two independent path entries: two entries
   * left a window in which the old path was already gone remotely while the
   * new one had not arrived, so another client saw the file disappear.
   * Ordinary saves keep going through `requestFileSync`, one path at a time.
   */
  async requestRename(moves: Array<{ from: string; to: string }>) {
    // Capture the rollback snapshot now, before the local move lands: every
    // touched path still holds its pre-move bytes, so a failed sync can put
    // the replica back exactly as it was. Capturing at execution time would
    // already see the old path deleted and the new one in place.
    const touchedPaths = new Set<string>();
    for (const move of moves) {
      touchedPaths.add(move.from);
      touchedPaths.add(move.to);
    }
    const saved: Array<{ path: string; data: Uint8Array; meta: FileMeta }> =
      [];
    for (const path of touchedPaths) {
      try {
        const { data, meta } = await this.local.readFile(path);
        saved.push({ path, data, meta });
      } catch (e: any) {
        if (e.message !== notFoundError.message) {
          throw e;
        }
      }
    }
    this.queue.markRename(
      moves.map((move) => ({ ...move, origin: { type: "local" } })),
      { saved },
    );
  }

  requestSpaceSync() {
    this.queue.markFullScan();
  }

  /**
   * Records the revision an open editor's unsaved buffer descends from, ahead
   * of a write that is a sibling of what the local replica holds rather than a
   * descendant of it (the editor withheld an external update it could not
   * merge).
   *
   * Both the merge base and the expected remote revision move back to that
   * older revision, which is what routes the next push through three-way
   * reconciliation: stating it as the precondition makes the push fail, and
   * `tryReconcile` then submits base plus proposal to the server, which merges
   * against the revision the editor never saw instead of letting it be
   * overwritten. Nothing has to clear this again — the reconciliation writes
   * both entries itself.
   */
  async declareDivergentBase(path: string, baseText: string): Promise<void> {
    if (!this.baseStore || !this.snapshot) {
      console.warn("[sync] Not yet started, ignoring divergent base for", path);
      return;
    }
    const data = new TextEncoder().encode(baseText);
    // Same eligibility gate captureBase applies: an ineligible path has no
    // three-way merge to route into, so arming one would only trade a push
    // for a rejected reconcile attempt and a conflict copy.
    if (!isMergeEligible(path, data.byteLength)) {
      return;
    }
    const hash = await this.baseStore.putBase(data);
    console.log("[sync]", "Editor buffer diverged from", hash, path);
    this.snapshot.baseHashes.set(path, hash);
    // Only where this replica has seen the remote report revisions at all;
    // against a pre-revision remote the precondition would be ignored and the
    // recorded hash would just misrepresent what the remote holds.
    if (this.snapshot.remoteHashes.size > 0) {
      this.snapshot.remoteHashes.set(path, hash);
    }
    await this.saveSnapshot(this.snapshot);
  }

  notifyRealtimeStatus(connected: boolean) {
    this.realtimeHealthyUntil = connected
      ? Date.now() + realtimeHealthTtlMs
      : 0;
  }

  isRealtimeHealthy(): boolean {
    return Date.now() < this.realtimeHealthyUntil;
  }

  async start() {
    this.snapshot = await this.loadSnapshot();
    this.baseStore = new BaseStore(this.kv);

    this.spaceSync = new SpaceSync(this.local, this.remote, {
      conflictResolver: this.stdLibAwareConflictResolver.bind(this),
      isSyncCandidate: this.isSyncCandidate.bind(this),
      baseStore: this.baseStore,
      onScheduleResync: (path) => this.queue.mark(path, { type: "any" }),
    });

    let lastProgressSave = 0;
    this.spaceSync.on({
      syncProgress: async (status, snapshot) => {
        void this.emit("syncProgress", status, snapshot);
        if (Date.now() - lastProgressSave < progressSnapshotSaveIntervalMs) {
          return;
        }
        lastProgressSave = Date.now();
        await this.saveSnapshot(snapshot);
      },
      snapshotUpdated: this.saveSnapshot.bind(this),
      syncConflict: (path) => {
        void this.emit("syncConflict", path);
      },
      suppressedDeletion: (path) => {
        void this.emit("suppressedDeletion", path);
      },
      fileSynced: (path) => {
        void this.emit("fileSynced", path);
      },
    });

    void this.run();
  }

  stop() {
    this.stopping = true;
  }

  async run() {
    while (true) {
      if (this.stopping) {
        return;
      }
      try {
        await this.syncSpace();
      } catch (e: any) {
        // User error communication is happening in syncSpace
        console.error("Sync space error", e.message);
      }

      const interval = this.isRealtimeHealthy()
        ? syncIntervalRealtimeHealthy
        : syncInterval;
      const deadline = Date.now() + interval * 1000 + jitter();
      drain: while (Date.now() < deadline) {
        if (this.stopping) {
          return;
        }
        const taken = await this.queue.take(
          Math.min(deadline - Date.now(), 500),
        );
        switch (taken.kind) {
          case "timeout":
            continue;
          case "fullScan":
            break drain;
          case "rename": {
            try {
              const completed = await this.syncRenameTransaction(
                taken.transaction,
              );
              const requeued = this.queue.finishRename(
                taken.transaction,
                completed,
              );
              // A retry stays in this drain: it owns its paths and the next
              // attempt is ready immediately, so it must not wait for a full
              // scan cycle. Ordinary path entries remain independent FIFO
              // work, handled by the "path" case below.
              if (requeued) {
                continue;
              }
            } catch (e: any) {
              console.error(
                "Rename transaction error",
                `#${taken.transaction.id}`,
                e.message,
              );
              this.queue.finishRename(taken.transaction, false);
            }
            break;
          }
          case "path": {
            const { path, origin } = taken;
            const snapEntry = this.snapshot.files.get(path);
            const recordedHash = this.snapshot.remoteHashes.get(path);
            if (
              shouldSkip(
                origin,
                snapEntry,
                recordedHash,
                this.isRealtimeHealthy(),
              )
            ) {
              // Deduped/echo work still resolves performFileSync waiters
              void this.emit("fileSyncComplete", path, 0);
              continue;
            }
            if (origin.type === "local") {
              const localMtime = await this.local.getFileMeta(path).then(
                (m) => m.lastModified,
                () => undefined,
              );
              if (
                await localWriteIsEcho(
                  this.local,
                  path,
                  localMtime,
                  snapEntry,
                  recordedHash,
                )
              ) {
                void this.emit("fileSyncComplete", path, 0);
                continue;
              }
            }
            try {
              const operations = await this.syncSingleFile(
                path,
                signalFor(origin),
              );
              if (operations === -1) {
                this.queue.mark(path, origin);
              }
            } catch (e: any) {
              console.error("Single file sync error", path, e.message);
            }
          }
        }
      }
      // A transaction or path entry that landed while the scan above was
      // running would otherwise sleep through the whole interval. If anything
      // is queued already, begin the next cycle (and its scan) at once; an
      // empty queue keeps the normal polling cadence via the drain's own
      // blocking take.
      if (this.queue.hasPending()) {
        continue;
      }
    }
  }

  public setSyncConfig(config: SyncConfig) {
    this.syncConfig = config;
    this.syncAccepts = config.syncIgnore
      ? gitIgnoreCompiler(config.syncIgnore).accepts
      : () => true;
    console.log("[sync] Updated sync config:", this.syncConfig);
  }

  isSyncCandidate(path: string): boolean {
    if (path.endsWith(".plug.js")) {
      return true;
    }
    if (!this.syncAccepts(path)) {
      return false;
    }
    return this.syncConfig.syncDocuments || path.endsWith(".md");
  }

  async syncSpace(): Promise<number> {
    try {
      const operations = await this.spaceSync.syncFiles(this.snapshot);
      if (operations !== -1) {
        await this.baseStore.pruneSafety();
        await this.baseStore.pruneBases(
          new Set(this.snapshot.baseHashes.values()),
        );
        void this.emit("spaceSyncComplete", operations);
      }
      return operations;
    } catch (e) {
      void this.emit("syncError", e);
      throw e;
    }
  }

  async syncSingleFile(
    path: string,
    signal: SyncSignal = { type: "unknown" },
  ): Promise<number> {
    try {
      const operations = await this.spaceSync.syncSingleFile(
        path,
        this.snapshot,
        signal,
      );
      void this.emit("fileSyncComplete", path, operations);
      return operations;
    } catch (e) {
      void this.emit("syncError", e, path);
      throw e;
    }
  }

  /**
   * Applies one queued rename transaction: every move is pushed to the remote
   * as an ordered pair (new path first, old path second), so a peer listing
   * the space never observes a moment with neither path present. If any move
   * cannot be completed, the local replica is rolled back to the paths it had
   * before the transaction started — a half-applied rename would otherwise
   * leave a file only on the remote, under a name the local tree does not
   * know. Returns whether the whole transaction landed.
   */
  async syncRenameTransaction(
    transaction: RenameTransaction,
  ): Promise<boolean> {
    console.log(
      "[sync]",
      "Running rename transaction",
      `#${transaction.id}`,
      transaction.moves.map((move) => `${move.from} -> ${move.to}`).join(", "),
    );
    // The rollback snapshot was captured at request time, before the local
    // move landed, and is reused by every retry: re-capturing after a
    // rollback would mistake the restored old path for content worth keeping.
    type SavedFile = { path: string; data: Uint8Array; meta: FileMeta };
    const touchedPaths = new Set<string>();
    for (const move of transaction.moves) {
      touchedPaths.add(move.from);
      touchedPaths.add(move.to);
    }
    const saved: SavedFile[] = transaction.rollback?.saved ?? [];
    const savedByPath = new Map(saved.map((file) => [file.path, file]));
    // What a rollback must end with: every `from` restored to its captured
    // bytes, and every `to` either restored to its own pre-move content or
    // deleted when the move created it.
    const restoreTargets = new Map<string, SavedFile>();
    const removeAfter = new Set<string>();
    for (const move of transaction.moves) {
      const source = savedByPath.get(move.from);
      if (source) {
        restoreTargets.set(move.from, {
          path: move.from,
          data: source.data,
          meta: { ...source.meta, name: move.from },
        });
      }
      const originalTo = saved.find((file) => file.path === move.to);
      if (originalTo) {
        restoreTargets.set(move.to, originalTo);
      } else {
        removeAfter.add(move.to);
      }
    }

    const applied: Array<{ from: string; to: string }> = [];
    try {
      for (const move of transaction.moves) {
        // Push from the pre-move snapshot. It is the single source of truth
        // across attempts: the local replica's layout changes as the move
        // and rollbacks land, but the bytes being moved never do.
        const source = savedByPath.get(move.from);
        if (!source) {
          throw new Error(
            `rename source ${move.from} is missing from the rollback snapshot`,
          );
        }

        // 1. Publish the new path. Once this returns, every peer can read the
        //    content under its new name.
        await this.remote.writeFile(move.to, source.data, source.meta);
        // 2. Only then retire the old path. Between the two, both names
        //    resolve — a duplicate, never a disappearance.
        try {
          await this.remote.deleteFile(move.from);
        } catch (e: any) {
          if (e.message !== notFoundError.message) {
            throw e;
          }
          // Already gone (e.g. a retried transaction): the end state holds.
        }

        // The transaction deliberately does not guess the remote's new
        // timestamps: drop the old path's recorded state so the next ordinary
        // scan treats both halves as fresh paths and records their real
        // metadata, instead of "correcting" the move we just made.
        this.snapshot.files.delete(move.from);
        this.snapshot.remoteHashes.delete(move.from);
        this.snapshot.baseHashes.delete(move.from);
        applied.push({ from: move.from, to: move.to });
      }
    } catch (e: any) {
      console.error(
        "[sync]",
        "Rename transaction failed, rolling back",
        `#${transaction.id}`,
        e.message,
      );
      await this.rollbackRename(
        transaction,
        restoreTargets,
        removeAfter,
      );
      void this.emit("syncError", e);
      return false;
    }

    for (const move of applied) {
      void this.emit("fileSyncComplete", move.to, 1);
      void this.emit("fileSyncComplete", move.from, 1);
    }
    await this.saveSnapshot(this.snapshot);
    return true;
  }

  /**
   * Restores the local replica to the files captured before a rename
   * transaction started: recreates the old paths, removes new paths that did
   * not exist before, and puts back any new-path content the transaction
   * overwrote. Best-effort per file: one failed restore must not prevent the
   * remaining files from being put back.
   */
  private async rollbackRename(
    transaction: RenameTransaction,
    restoreTargets: Map<
      string,
      { path: string; data: Uint8Array; meta: FileMeta }
    >,
    removeAfter: Set<string>,
  ): Promise<void> {
    // Deletions first: on a case-only rename (Old.md -> old.md) the two
    // names address the same underlying entry, so restoring the old name
    // before removing the new one would have it swept away by the delete.
    for (const path of removeAfter) {
      try {
        await this.local.deleteFile(path);
      } catch (e: any) {
        if (e.message === notFoundError.message) {
          continue;
        }
        console.error(
          "[sync]",
          "Rename rollback could not restore",
          path,
          e.message,
        );
      }
    }
    for (const original of restoreTargets.values()) {
      try {
        await this.local.writeFile(
          original.path,
          original.data,
          original.meta,
        );
      } catch (e: any) {
        console.error(
          "[sync]",
          "Rename rollback could not restore",
          original.path,
          e.message,
        );
      }
    }
  }

  /**
   * Loads the sync snapshot from the data store.
   * @returns A map of sync status items.
   */
  async loadSnapshot(): Promise<SyncSnapshot> {
    const [snapshot] = await this.kv.batchGet([syncSnapshotKey]);
    return SyncSnapshot.fromJSON(snapshot);
  }

  /**
   * Saves the sync snapshot to the data store.
   * @param snapshot A map of sync status items.
   */
  saveSnapshot(snapshot: SyncSnapshot) {
    return this.kv.batchSet([
      {
        key: syncSnapshotKey,
        value: snapshot.toJSON(),
      },
    ]);
  }

  async wipe() {
    this.stop();
    console.log("Wiping sync database");
    await this.kv.clear();
    console.log("Done wiping");
  }

  async stdLibAwareConflictResolver(
    name: string,
    snapshot: SyncSnapshot,
    primary: SpacePrimitives,
    secondary: SpacePrimitives,
  ): Promise<number> {
    if (!isStdLibFile(name)) {
      const operations = await SpaceSync.primaryConflictResolver(
        name,
        snapshot,
        primary,
        secondary,
      );

      if (operations > 0) {
        void this.emit("syncConflict", name);
      }

      return operations;
    }
    console.log(
      "[sync]",
      "Conflict in bundled library",
      name,
      "will pick the version from secondary and be done with it.",
    );
    const { data, meta } = await secondary.readFile(name);
    const newMeta = await primary.writeFile(name, data, meta);
    snapshot.files.set(name, [newMeta.lastModified, meta.lastModified]);

    return 1;
  }
}
