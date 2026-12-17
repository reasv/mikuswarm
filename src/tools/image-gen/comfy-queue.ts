import { abortError } from "./shared.js";

/** Minimum virtual-time charge per executed job so fast/failed calls still advance turn order. */
const MIN_CHARGE_MS = 1_000;
/** Cap per-job virtual-time charge so a stalled/hung request cannot permanently starve a user. */
const MAX_CHARGE_MS = 300_000;
const PRUNE_THRESHOLD = 256;

interface QueuedEntry {
  userKey: string;
  seq: number;
  resolve: () => void;
  reject: (err: Error) => void;
  cleanup?: () => void;
}

/**
 * Per-endpoint Start-Time Fair Queue (SFQ) for serial local GPU backends (ComfyUI).
 *
 * Keeps at most `maxInFlight` (default 1) job inside ComfyUI at a time so the
 * waiting queue remains in-process where per-user identity is known:
 * - Idle GPU: dispatches immediately with zero wait overhead.
 * - Contended GPU: picks the waiting user with the lowest virtual start tag
 *   `max(virtualTime, virtualFinish[user])` (tie-broken by arrival order), and
 *   charges actual elapsed GPU milliseconds when the job finishes.
 * - No idle credit hoarding: a user returning after being idle starts at
 *   `virtualTime`, not `0`.
 * - Abort/timeout safety: waiting jobs canceled via `AbortSignal` or
 *   `maxWaitMs` are removed cleanly before ever reaching ComfyUI.
 */
export class ComfyFairQueue {
  private readonly maxInFlight: number;
  private readonly nowMs: () => number;
  private inFlight = 0;
  private seq = 0;
  private virtualTime = 0;
  private readonly queues = new Map<string, QueuedEntry[]>();
  private readonly virtualFinish = new Map<string, number>();

  constructor(maxInFlight = 1, nowMs: () => number = () => performance.now()) {
    this.maxInFlight = Math.max(1, Math.floor(maxInFlight));
    this.nowMs = nowMs;
  }

  /** Current queue depth across all users (for diagnostics/tests). */
  get pendingCount(): number {
    let total = 0;
    for (const q of this.queues.values()) total += q.length;
    return total;
  }

  get activeCount(): number {
    return this.inFlight;
  }

  /** Number of tracked per-user virtual finish entries (for diagnostics/tests). */
  get trackedUserCount(): number {
    return this.virtualFinish.size;
  }

  /**
   * Run `task` once a fair-queue GPU slot is granted for `userKey`.
   * Charges the task's actual wall duration (clamped to `[1s, 300s]`) to
   * `userKey`'s virtual finish time so heavy HQ jobs and lighter standard jobs
   * share GPU time proportionally.
   */
  async run<T>(
    userKey: string,
    task: () => Promise<T>,
    opts: { signal?: AbortSignal; maxWaitMs?: number } = {},
  ): Promise<T> {
    const key = userKey.trim() || "anonymous";
    const startTag = await this.acquire(key, opts.signal, opts.maxWaitMs);
    const t0 = this.nowMs();
    try {
      return await task();
    } finally {
      const elapsed = Math.max(MIN_CHARGE_MS, Math.min(MAX_CHARGE_MS, this.nowMs() - t0));
      const prevFinish = this.virtualFinish.get(key) ?? 0;
      this.virtualFinish.set(key, Math.max(prevFinish, startTag) + elapsed);
      this.inFlight = Math.max(0, this.inFlight - 1);
      this.dispatchNext();
      if (this.inFlight === 0 && this.queues.size === 0) {
        // Standard SFQ idle reset: when the system drains completely, reset
        // virtual time and clear all user debt so idle memory stays O(0) and
        // past sessions never penalize a user hours later.
        this.virtualTime = 0;
        this.virtualFinish.clear();
      } else if (this.virtualFinish.size > PRUNE_THRESHOLD) {
        this.pruneStaleFinishes();
      }
    }
  }

  private acquire(userKey: string, signal?: AbortSignal, maxWaitMs?: number): Promise<number> {
    if (signal?.aborted) {
      return Promise.reject(abortError());
    }
    if (this.inFlight < this.maxInFlight && this.queues.size === 0) {
      const startTag = Math.max(this.virtualTime, this.virtualFinish.get(userKey) ?? 0);
      this.virtualTime = startTag;
      this.inFlight += 1;
      return Promise.resolve(startTag);
    }
    if (maxWaitMs !== undefined && Number.isFinite(maxWaitMs) && maxWaitMs <= 0) {
      return Promise.reject(new Error("ComfyUI queue wait timed out after 0s"));
    }

    return new Promise<number>((resolveStartTag, reject) => {
      let settled = false;
      const entry: QueuedEntry = {
        userKey,
        seq: ++this.seq,
        resolve: () => {
          if (settled) return;
          settled = true;
          entry.cleanup?.();
          const startTag = Math.max(this.virtualTime, this.virtualFinish.get(userKey) ?? 0);
          this.virtualTime = startTag;
          resolveStartTag(startTag);
        },
        reject: (err: Error) => {
          if (settled) return;
          settled = true;
          entry.cleanup?.();
          reject(err);
        },
      };

      const removeFromQueue = () => {
        const list = this.queues.get(userKey);
        if (!list) return;
        const idx = list.indexOf(entry);
        if (idx >= 0) list.splice(idx, 1);
        if (list.length === 0) this.queues.delete(userKey);
      };

      const onAbort = () => {
        removeFromQueue();
        entry.reject(abortError());
      };

      let timer: ReturnType<typeof setTimeout> | undefined;
      if (signal) {
        signal.addEventListener("abort", onAbort, { once: true });
      }
      if (maxWaitMs !== undefined && Number.isFinite(maxWaitMs) && maxWaitMs > 0) {
        timer = setTimeout(() => {
          removeFromQueue();
          entry.reject(new Error(`ComfyUI queue wait timed out after ${Math.round(maxWaitMs / 1000)}s`));
        }, maxWaitMs);
        timer.unref?.();
      }
      entry.cleanup = () => {
        if (signal) signal.removeEventListener("abort", onAbort);
        if (timer !== undefined) clearTimeout(timer);
      };

      let list = this.queues.get(userKey);
      if (!list) {
        list = [];
        this.queues.set(userKey, list);
      }
      list.push(entry);
    });
  }

  private dispatchNext(): void {
    while (this.inFlight < this.maxInFlight && this.queues.size > 0) {
      let bestKey: string | undefined;
      let bestStart = Infinity;
      let bestSeq = Infinity;

      for (const [userKey, list] of this.queues.entries()) {
        if (list.length === 0) continue;
        const head = list[0]!;
        const candidateStart = Math.max(this.virtualTime, this.virtualFinish.get(userKey) ?? 0);
        if (
          candidateStart < bestStart ||
          (candidateStart === bestStart && head.seq < bestSeq)
        ) {
          bestKey = userKey;
          bestStart = candidateStart;
          bestSeq = head.seq;
        }
      }

      if (bestKey === undefined) break;
      const list = this.queues.get(bestKey)!;
      const next = list.shift()!;
      if (list.length === 0) this.queues.delete(bestKey);
      this.inFlight += 1;
      next.resolve();
    }
  }

  /**
   * Any user with `virtualFinish <= virtualTime` is mathematically equivalent to
   * having no entry (since `max(virtualTime, finish) === virtualTime`), so
   * pruning them keeps memory strictly bounded without affecting fairness.
   */
  private pruneStaleFinishes(): void {
    for (const [k, fin] of this.virtualFinish.entries()) {
      if (fin <= this.virtualTime && !this.queues.has(k)) {
        this.virtualFinish.delete(k);
      }
    }
  }
}

/** Registry of per-endpoint fair queues shared across all sessions/agents. */
export class ComfyFairQueuePool {
  private readonly queues = new Map<string, ComfyFairQueue>();

  get(endpoint: string, maxInFlight = 1): ComfyFairQueue {
    const key = endpoint.trim().replace(/\/+$/, "").toLowerCase();
    let q = this.queues.get(key);
    if (!q) {
      q = new ComfyFairQueue(maxInFlight);
      this.queues.set(key, q);
    }
    return q;
  }
}
