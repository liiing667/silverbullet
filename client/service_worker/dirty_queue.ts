import { hashSHA256 } from "@silverbulletmd/silverbullet/lib/crypto";
import type { FileMeta } from "@silverbulletmd/silverbullet/type/index";
import { notFoundError } from "@silverbulletmd/silverbullet/constants";
import type { SpacePrimitives } from "../spaces/space_primitives.ts";
import type { SyncSignal } from "../spaces/sync.ts";

export type SyncOrigin =
  | { type: "local" }
  // A remote change event, carrying the revision it reports when the remote
  // sends one.
  | { type: "remote"; lastModified: number; hash?: string }
  | { type: "probe" }
  // Merged/unknown provenance: never skipped. Keeps the revision the newest
  // merged-in remote event reported, because it is the only thing that can
  // catch a same-millisecond remote change.
  | { type: "any"; remoteHash?: string };

export type Taken =
  | { kind: "path"; path: string; origin: SyncOrigin }
  | { kind: "rename"; transaction: RenameTransaction }
  | { kind: "fullScan" }
  | { kind: "timeout" };

/**
 * One ordered move inside a rename transaction: `from` disappears and `to`
 * appears, as a single unit. Both halves share an origin because the move
 * was one local action; the engine never queues them as two independent
 * paths, which is what let a peer briefly read the file as deleted.
 */
export type RenameMove = {
  from: string;
  to: string;
  origin: SyncOrigin;
};

/**
 * A whole move (or a batch of moves from one drag/rename gesture) as one
 * ordered transaction. `moves` is applied in order; `attempt` counts how many
 * times the engine has picked it up, so a transaction that keeps failing is
 * dropped after a bounded number of retries instead of pinning the queue.
 */
export type RenameTransaction = {
  id: number;
  moves: RenameMove[];
  attempt: number;
  /**
   * Engine-owned rollback snapshot, captured when the move is queued (before
   * the local half lands) and reused by every retry.
   */
  rollback?: {
    saved: Array<{ path: string; data: Uint8Array; meta: FileMeta }>;
  };
};

/** How many times a failing rename transaction is retried before it is dropped. */
export const maxRenameAttempts = 3;

function reportedRevision(origin: SyncOrigin): string | undefined {
  switch (origin.type) {
    case "remote":
      return origin.hash;
    case "any":
      return origin.remoteHash;
    default:
      return undefined;
  }
}

export function mergeOrigins(a: SyncOrigin, b: SyncOrigin): SyncOrigin {
  // The newer entry decides what the merged one is, but never drops a
  // revision it doesn't carry itself: that revision is the only thing that can
  // catch a remote change made in the same millisecond as the last one this
  // replica recorded, and a hashless event is no evidence against it.
  const hash = reportedRevision(b) ?? reportedRevision(a);
  if (a.type === b.type) {
    switch (b.type) {
      case "remote":
        return { ...b, hash };
      case "any":
        return { type: "any", remoteHash: hash };
      default:
        return b;
    }
  }
  return { type: "any", remoteHash: hash };
}

/**
 * The signal a dirty-path entry hands the engine: what it claims happened, for
 * the engine to verify against content when its own classification comes out
 * "nothing changed".
 */
export function signalFor(origin: SyncOrigin): SyncSignal {
  const hash = reportedRevision(origin);
  // Something is known to have happened; only its revision may be missing.
  return hash ? { type: "remoteRevision", hash } : { type: "changed" };
}

/**
 * Whether a local write needs to be looked at at all, or is an echo of a write
 * the engine itself just made.
 *
 * A millisecond timestamp is not proof of an echo: two writes to one path in
 * the same millisecond are indistinguishable by it. So a matching timestamp
 * only raises the question, and the local content settles it — a copy that
 * still hashes to the revision recorded for the remote is one nothing needs to
 * happen for. Deciding it here rather than in the engine keeps an echo at one
 * local read instead of a round trip.
 */
export async function localWriteIsEcho(
  local: SpacePrimitives,
  path: string,
  localMtime: number | undefined,
  snapEntry: [number, number] | undefined,
  recordedRemoteHash: string | undefined,
): Promise<boolean> {
  if (
    localMtime === undefined ||
    snapEntry === undefined ||
    recordedRemoteHash === undefined ||
    localMtime !== snapEntry[0]
  ) {
    return false;
  }
  try {
    const { data } = await local.readFile(path);
    return (await hashSHA256(data)) === recordedRemoteHash;
  } catch (e: any) {
    if (e.message !== notFoundError.message) {
      throw e;
    }
    return false;
  }
}

/**
 * Decide whether a dirty-path entry is redundant (already covered by the
 * engine's own work, or by realtime coverage) and can be dropped without
 * touching the remote.
 *
 * Same reasoning as `localWriteIsEcho` on the remote side: a matching
 * timestamp settles nothing on its own, so an event reporting a revision other
 * than the recorded one is kept even when its timestamp repeats.
 */
export function shouldSkip(
  origin: SyncOrigin,
  snapEntry: [number, number] | undefined,
  recordedRemoteHash: string | undefined,
  realtimeHealthy: boolean,
): boolean {
  switch (origin.type) {
    // Decided by content in `localWriteIsEcho`, not here.
    case "local":
      return false;
    case "remote":
      if (snapEntry === undefined || snapEntry[1] !== origin.lastModified) {
        return false;
      }
      // Nothing to contradict the timestamp with.
      return (
        origin.hash === undefined ||
        recordedRemoteHash === undefined ||
        origin.hash === recordedRemoteHash
      );
    case "probe":
      return realtimeHealthy;
    case "any":
      return false;
  }
}

/**
 * Single-consumer dirty-path queue: the intake for every sync trigger.
 * `pending` is the membership authority for ordinary path entries; `renames`
 * holds move transactions. A single `order` array interleaves both so a
 * transaction stays behind whatever was queued before it, while the two
 * halves of a move can never be split into independent path entries.
 */
export class DirtyQueue {
  private order: Array<string | number> = [];
  private pending = new Map<string, SyncOrigin>();
  private renames = new Map<number, RenameTransaction>();
  private nextRenameId = 1;
  private fullScan = false;
  private waiter?: () => void;

  mark(path: string, origin: SyncOrigin) {
    // A queued or in-flight transaction owns these paths: recording either
    // half on its own would let the engine sync a deletion before the copy,
    // re-opening the read window the transaction exists to close.
    if (this.isRenamePath(path)) {
      return;
    }
    const existing = this.pending.get(path);
    if (existing === undefined) {
      this.order.push(path);
      this.pending.set(path, origin);
    } else {
      this.pending.set(path, mergeOrigins(existing, origin));
    }
    this.wake();
  }

  markFullScan() {
    this.fullScan = true;
    this.wake();
  }

  /**
   * Enqueues a whole move as one ordered transaction. The paths it covers are
   * refused to ordinary `mark` calls until the transaction leaves the queue.
   * Returns the transaction id the engine uses to settle or retry it.
   */
  markRename(
    moves: Array<Omit<RenameMove, "origin"> & { origin?: SyncOrigin }>,
    rollback?: RenameTransaction["rollback"],
  ): number {
    const id = this.nextRenameId++;
    this.renames.set(id, {
      id,
      moves: moves.map((move) => ({
        from: move.from,
        to: move.to,
        origin: move.origin ?? { type: "local" },
      })),
      attempt: 0,
      rollback,
    });
    this.order.push(id);
    this.wake();
    return id;
  }

  /** Whether a path is currently covered by a queued rename transaction. */
  isRenamePath(path: string): boolean {
    for (const transaction of this.renames.values()) {
      for (const move of transaction.moves) {
        if (move.from === path || move.to === path) {
          return true;
        }
      }
    }
    return false;
  }

  /**
   * Whether work is queued and would be handed out by a non-blocking `take`.
   * The engine uses this after a drain to start the next cycle immediately
   * instead of sleeping the full interval when a transaction or path entry
   * landed while a scan was running.
   */
  hasPending(): boolean {
    if (this.fullScan) {
      return true;
    }
    for (const entry of this.order) {
      if (typeof entry === "number") {
        if (this.renames.has(entry)) {
          return true;
        }
      } else if (this.pending.has(entry)) {
        return true;
      }
    }
    return false;
  }

  /**
   * Settles a taken transaction. On success (or once the retry budget is
   * exhausted) it leaves the queue and releases its paths; on failure it is
   * handed back at the front, still owning its paths, because anything behind
   * it touching those paths could not make progress anyway.
   */
  finishRename(transaction: RenameTransaction, succeeded: boolean): boolean {
    const current = this.renames.get(transaction.id);
    if (current === undefined) {
      return false;
    }
    if (succeeded || current.attempt + 1 >= maxRenameAttempts) {
      this.renames.delete(transaction.id);
      return false;
    }
    current.attempt++;
    this.order.unshift(transaction.id);
    this.wake();
    return true;
  }

  async take(timeoutMs: number): Promise<Taken> {
    const deadline = Date.now() + timeoutMs;
    while (true) {
      if (this.fullScan) {
        this.fullScan = false;
        return { kind: "fullScan" };
      }
      while (this.order.length > 0) {
        const entry = this.order.shift()!;
        if (typeof entry === "number") {
          const transaction = this.renames.get(entry);
          if (transaction !== undefined) {
            return { kind: "rename", transaction };
          }
          continue;
        }
        const origin = this.pending.get(entry);
        if (origin !== undefined) {
          this.pending.delete(entry);
          return { kind: "path", path: entry, origin };
        }
      }
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        return { kind: "timeout" };
      }
      await new Promise<void>((resolve) => {
        this.waiter = resolve;
        setTimeout(resolve, remaining);
      });
      this.waiter = undefined;
    }
  }

  private wake() {
    this.waiter?.();
  }
}
