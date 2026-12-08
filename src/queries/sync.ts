// Idempotent change application, key-level coalescing, in-flight recheck, and foreground sync-token reconciliation (design-review §44 D2).
import { hashKey, type QueryClient, type QueryKey } from "@tanstack/react-query";
import type { ChangeEnvelope, DataChange, SyncToken } from "../bindings/index.ts";
import { vocabKeys } from "./vocab.ts";

export interface ChangeDispatch {
  invalidate: readonly QueryKey[];
  patch?: (queryClient: QueryClient) => void;
}

/** Maps a semantic `DataChange` to the query keys (one or many, optionally ID-scoped) and optional direct patches it affects. */
function resolveChange(change: DataChange): ChangeDispatch {
  switch (change.kind) {
    case "vocab":
      return { invalidate: [vocabKeys.all] };
  }
}

/** Top-level managed query key prefixes invalidated on external-process drift or missed-event reconciliation. */
const ALL_MANAGED_KEYS: readonly QueryKey[] = [vocabKeys.all];
const MAX_SEEN_TOKENS = 512;

export interface ChangeCoordinatorOptions {
  /** Leading-interval coalescing window in milliseconds for external broadcast events. */
  coalesceMs?: number;
  now?: () => number;
}

function tokenKey(token: SyncToken): string {
  return `${token.data_version}:${token.seq}`;
}

function matchesPrefix(queryKey: readonly unknown[], prefix: readonly unknown[]): boolean {
  return prefix.length <= queryKey.length && prefix.every((part, i) => Object.is(queryKey[i], part));
}

export class ChangeCoordinator {
  private readonly queryClient: QueryClient;
  private readonly coalesceMs: number;
  private readonly now: () => number;
  private readonly seenTokens = new Set<string>();
  private readonly timers = new Map<string, { timer: ReturnType<typeof setTimeout>; queryKey: QueryKey }>();
  private readonly lastRunAt = new Map<string, number>();
  private readonly pendingAfterFetch = new Map<string, QueryKey>();
  private unsubCache: (() => void) | null = null;
  private maxToken: SyncToken | null = null;
  private reconciledToken: SyncToken | null = null;
  private reconciling = false;
  private reconcilePending = false;
  private disposed = false;

  constructor(queryClient: QueryClient, options: ChangeCoordinatorOptions = {}) {
    this.queryClient = queryClient;
    this.coalesceMs = options.coalesceMs ?? 350;
    this.now = options.now ?? (() => Date.now());
    this.attach();
  }

  /** Subscribes to QueryCache transitions so changes arriving mid-fetch trigger one follow-up refetch once idle (including after cancelQueries). */
  attach(): void {
    this.disposed = false;
    if (this.unsubCache !== null) {
      return;
    }
    this.unsubCache = this.queryClient.getQueryCache().subscribe((event) => {
      if (this.disposed || this.pendingAfterFetch.size === 0 || event.type !== "updated") {
        return;
      }
      // Checking `fetchStatus === "idle"` handles success, error, and `cancelQueries` (which emits `setState`).
      if (event.query.state.fetchStatus !== "idle") {
        return;
      }
      const queryKey: unknown = event.query.queryKey;
      if (!Array.isArray(queryKey)) {
        return;
      }
      for (const [keyHash, prefix] of this.pendingAfterFetch) {
        if (matchesPrefix(queryKey, prefix) && this.queryClient.isFetching({ queryKey: prefix }) === 0) {
          this.pendingAfterFetch.delete(keyHash);
          this.refetchActive(prefix);
        }
      }
    });
  }

  /** Detaches QueryCache subscription and clears pending timers (safe to re-attach after StrictMode cleanup). */
  detach(): void {
    for (const entry of this.timers.values()) {
      clearTimeout(entry.timer);
    }
    this.timers.clear();
    this.pendingAfterFetch.clear();
    this.unsubCache?.();
    this.unsubCache = null;
  }

  /**
   * Records the latest token observed from the backend without moving backwards.
   * Within one Store process `seq` increases monotonically across `data_version` changes,
   * so an older out-of-order token with a smaller `seq` never rewinds `maxToken`.
   */
  seedToken(token: SyncToken): void {
    if (this.maxToken === null || token.seq > this.maxToken.seq || (token.seq === this.maxToken.seq && token.data_version !== this.maxToken.data_version)) {
      this.maxToken = token;
    }
  }

  /** Last token observed by this coordinator, for diagnostics and tests. */
  currentToken(): SyncToken | null {
    return this.maxToken;
  }

  /**
   * Applies one `ChangeEnvelope` from either a command response (`immediate: true`) or a broadcast event.
   * Safe under duplicate delivery, event-before-response ordering, out-of-order arrival, and external-process drift.
   */
  applyChange(envelope: ChangeEnvelope, options: { immediate?: boolean } = {}): boolean {
    if (this.disposed) {
      return false;
    }
    const key = tokenKey(envelope.token);
    const keysToInvalidate = this.collectKeys(envelope.changes);

    if (this.seenTokens.has(key)) {
      // If the broadcast arrived before the caller's response and was parked in a coalesce timer,
      // promote it immediately so the caller's own edit never waits on the throttle window.
      if (options.immediate) {
        let promoted = false;
        for (const queryKey of keysToInvalidate.values()) {
          const keyHash = hashKey(queryKey);
          if (this.timers.has(keyHash)) {
            this.cancelTimer(keyHash);
            this.triggerKey(queryKey);
            promoted = true;
          }
        }
        return promoted;
      }
      return false;
    }

    // A full reconcile already invalidated all managed keys up to `reconciledToken`: drop late older events.
    // Every emitted envelope has a unique monotonic `seq` serialized with `sync_token`, so `seq <= reconciledToken.seq` is covered.
    if (this.reconciledToken !== null && envelope.token.seq <= this.reconciledToken.seq) {
      this.rememberToken(key, envelope.token);
      return false;
    }

    // If `data_version` changed on a non-older `seq`, another process (e.g. `lattice-cli`) committed to SQLite
    // in between; invalidate all managed keys so other domains are not masked by updating `maxToken.data_version`.
    const externalDrift = this.maxToken !== null && envelope.token.seq >= this.maxToken.seq && envelope.token.data_version !== this.maxToken.data_version;

    this.rememberToken(key, envelope.token);

    if (externalDrift) {
      this.reconciledToken = envelope.token;
      for (const queryKey of ALL_MANAGED_KEYS) {
        this.cancelTimer(hashKey(queryKey));
        this.triggerKey(queryKey);
      }
      return true;
    }

    for (const change of envelope.changes) {
      resolveChange(change).patch?.(this.queryClient);
    }

    for (const queryKey of keysToInvalidate.values()) {
      if (options.immediate) {
        this.cancelTimer(hashKey(queryKey));
        this.triggerKey(queryKey);
      } else {
        this.scheduleKey(queryKey);
      }
    }
    return true;
  }

  /**
   * Reconciles against the backend's current `SyncToken` (e.g. when returning to foreground or from tray).
   * Invalidates all managed keys if external writes (`data_version`) or missed events (`seq`) advanced it.
   * Coalesces concurrent calls by running one follow-up pass when another request arrives mid-reconcile.
   */
  async reconcile(fetchToken: () => Promise<SyncToken>): Promise<boolean> {
    if (this.disposed) {
      return false;
    }
    if (this.reconciling) {
      this.reconcilePending = true;
      return false;
    }
    this.reconciling = true;
    let invalidatedAny = false;
    try {
      do {
        this.reconcilePending = false;
        const latest = await fetchToken();
        if (this.disposed) {
          return invalidatedAny;
        }
        if (this.maxToken === null) {
          this.maxToken = latest;
          // If the startup token fetch failed earlier while cached queries already exist,
          // invalidate once so edits made in between cannot be silently skipped.
          if (this.hasManagedCache()) {
            this.reconciledToken = latest;
            this.invalidateAllManaged();
            invalidatedAny = true;
          }
          continue;
        }
        const drifted = latest.data_version !== this.maxToken.data_version || latest.seq > this.maxToken.seq;
        if (!drifted) {
          continue;
        }
        this.seedToken(latest);
        this.reconciledToken = latest;
        this.invalidateAllManaged();
        invalidatedAny = true;
      } while (this.reconcilePending && !this.disposed);
      return invalidatedAny;
    } finally {
      this.reconciling = false;
    }
  }

  dispose(): void {
    this.disposed = true;
    this.detach();
  }

  private collectKeys(changes: readonly DataChange[]): Map<string, QueryKey> {
    const unique = new Map<string, QueryKey>();
    for (const change of changes) {
      for (const queryKey of resolveChange(change).invalidate) {
        unique.set(hashKey(queryKey), queryKey);
      }
    }
    return unique;
  }

  private hasManagedCache(): boolean {
    return ALL_MANAGED_KEYS.some((queryKey) => this.queryClient.getQueryCache().findAll({ queryKey }).length > 0);
  }

  private invalidateAllManaged(): void {
    for (const queryKey of ALL_MANAGED_KEYS) {
      this.cancelTimer(hashKey(queryKey));
      this.triggerKey(queryKey);
    }
  }

  private rememberToken(key: string, token: SyncToken): void {
    this.seenTokens.add(key);
    if (this.seenTokens.size > MAX_SEEN_TOKENS) {
      const oldest = this.seenTokens.values().next().value;
      if (oldest !== undefined) {
        this.seenTokens.delete(oldest);
      }
    }
    this.seedToken(token);
  }

  private cancelTimer(keyHash: string): void {
    const entry = this.timers.get(keyHash);
    if (entry !== undefined) {
      clearTimeout(entry.timer);
      this.timers.delete(keyHash);
    }
  }

  private scheduleKey(queryKey: QueryKey): void {
    const keyHash = hashKey(queryKey);
    if (this.coalesceMs <= 0) {
      this.triggerKey(queryKey);
      return;
    }
    const last = this.lastRunAt.get(keyHash);
    const elapsed = last === undefined ? Infinity : this.now() - last;
    if (elapsed >= this.coalesceMs && !this.timers.has(keyHash)) {
      this.triggerKey(queryKey);
      return;
    }
    if (this.timers.has(keyHash)) {
      return;
    }
    const wait = Math.max(0, this.coalesceMs - elapsed);
    const timer = setTimeout(() => {
      this.timers.delete(keyHash);
      if (!this.disposed) {
        this.triggerKey(queryKey);
      }
    }, wait);
    this.timers.set(keyHash, { timer, queryKey });
  }

  private triggerKey(queryKey: QueryKey): void {
    const keyHash = hashKey(queryKey);
    this.lastRunAt.set(keyHash, this.now());
    // Always mark matching queries stale immediately (including inactive tabs under `staleTime: Infinity`).
    void this.queryClient.invalidateQueries({ queryKey, refetchType: "none" });
    if (this.queryClient.isFetching({ queryKey }) > 0) {
      // Wait for the in-flight read to settle, then refetch active queries once so no concurrent mutation is lost.
      this.pendingAfterFetch.set(keyHash, queryKey);
      return;
    }
    this.refetchActive(queryKey);
  }

  private refetchActive(queryKey: QueryKey): void {
    void this.queryClient.refetchQueries({ queryKey, type: "active" });
  }
}
