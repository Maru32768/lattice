// Idempotent change application, coalescing, in-flight recheck, and foreground sync-token reconciliation (design-review §44 D2).
import type { QueryClient, QueryKey } from "@tanstack/react-query";
import type { ChangeEnvelope, DataChange, SyncToken } from "../bindings/index.ts";
import { vocabKeys } from "./vocab.ts";

export type ChangeDomain = DataChange["kind"];

const DOMAIN_KEYS: Record<ChangeDomain, QueryKey> = {
  vocab: vocabKeys.all,
};

const ALL_DOMAINS: readonly ChangeDomain[] = ["vocab"];
const MAX_SEEN_TOKENS = 512;

export interface ChangeCoordinatorOptions {
  /** Leading-interval coalescing window in milliseconds for external broadcast events. */
  coalesceMs?: number;
  now?: () => number;
}

function tokenKey(token: SyncToken): string {
  return `${token.data_version}:${token.seq}`;
}

function domainForChange(change: DataChange): ChangeDomain {
  switch (change.kind) {
    case "vocab":
      return "vocab";
  }
}

function matchesPrefix(queryKey: readonly unknown[], prefix: readonly unknown[]): boolean {
  return prefix.length <= queryKey.length && prefix.every((part, i) => Object.is(queryKey[i], part));
}

export class ChangeCoordinator {
  private readonly queryClient: QueryClient;
  private readonly coalesceMs: number;
  private readonly now: () => number;
  private readonly seenTokens = new Set<string>();
  private readonly timers = new Map<ChangeDomain, ReturnType<typeof setTimeout>>();
  private readonly lastRunAt = new Map<ChangeDomain, number>();
  private readonly pendingAfterFetch = new Set<ChangeDomain>();
  private unsubCache: (() => void) | null = null;
  private maxToken: SyncToken | null = null;
  private reconciledToken: SyncToken | null = null;
  private reconciling = false;
  private disposed = false;

  constructor(queryClient: QueryClient, options: ChangeCoordinatorOptions = {}) {
    this.queryClient = queryClient;
    this.coalesceMs = options.coalesceMs ?? 350;
    this.now = options.now ?? (() => Date.now());
    this.attach();
  }

  /** Subscribes to QueryCache completions so changes arriving mid-fetch trigger one follow-up refetch. Safe across StrictMode remounts. */
  attach(): void {
    this.disposed = false;
    if (this.unsubCache !== null) {
      return;
    }
    this.unsubCache = this.queryClient.getQueryCache().subscribe((event) => {
      if (this.disposed || this.pendingAfterFetch.size === 0 || event.type !== "updated") {
        return;
      }
      if (event.action.type !== "success" && event.action.type !== "error") {
        return;
      }
      const queryKey: unknown = event.query.queryKey;
      if (!Array.isArray(queryKey)) {
        return;
      }
      for (const domain of this.pendingAfterFetch) {
        const prefix = DOMAIN_KEYS[domain];
        if (matchesPrefix(queryKey, prefix) && this.queryClient.isFetching({ queryKey: prefix }) === 0) {
          this.pendingAfterFetch.delete(domain);
          this.invalidateNow(domain);
        }
      }
    });
  }

  /** Detaches QueryCache subscription and clears pending timers (can be re-attached after StrictMode cleanup). */
  detach(): void {
    for (const timer of this.timers.values()) {
      clearTimeout(timer);
    }
    this.timers.clear();
    this.pendingAfterFetch.clear();
    this.unsubCache?.();
    this.unsubCache = null;
  }

  /** Records the initial or latest token observed from the backend without moving backwards. */
  seedToken(token: SyncToken): void {
    if (this.maxToken === null || token.data_version !== this.maxToken.data_version || token.seq > this.maxToken.seq) {
      this.maxToken = token;
    }
  }

  /** Last token observed by this coordinator, for diagnostics and tests. */
  currentToken(): SyncToken | null {
    return this.maxToken;
  }

  /**
   * Applies one `ChangeEnvelope` from either a command response (`immediate: true`) or a broadcast event.
   * Safe under duplicate delivery and out-of-order arrival.
   */
  applyChange(envelope: ChangeEnvelope, options: { immediate?: boolean } = {}): boolean {
    if (this.disposed) {
      return false;
    }
    const key = tokenKey(envelope.token);
    if (this.seenTokens.has(key)) {
      return false;
    }
    // A full reconcile already invalidated all domains up to `reconciledToken`: drop late events already covered by it.
    if (this.reconciledToken !== null && envelope.token.data_version === this.reconciledToken.data_version && envelope.token.seq <= this.reconciledToken.seq) {
      this.rememberToken(key, envelope.token);
      return false;
    }
    this.rememberToken(key, envelope.token);

    const domains = new Set<ChangeDomain>();
    for (const change of envelope.changes) {
      domains.add(domainForChange(change));
    }

    for (const domain of domains) {
      if (options.immediate) {
        this.cancelTimer(domain);
        this.triggerDomain(domain);
      } else {
        this.scheduleDomain(domain);
      }
    }
    return true;
  }

  /**
   * Reconciles against the backend's current `SyncToken` (e.g. when returning to foreground or from tray).
   * Invalidates all managed domains if external writes (`data_version`) or missed events (`seq`) advanced it.
   */
  async reconcile(fetchToken: () => Promise<SyncToken>): Promise<boolean> {
    if (this.disposed || this.reconciling) {
      return false;
    }
    this.reconciling = true;
    try {
      const latest = await fetchToken();
      if (this.disposed) {
        return false;
      }
      if (this.maxToken === null) {
        this.maxToken = latest;
        return false;
      }
      const drifted = latest.data_version !== this.maxToken.data_version || latest.seq > this.maxToken.seq;
      if (!drifted) {
        return false;
      }
      this.maxToken = latest;
      this.reconciledToken = latest;
      for (const domain of ALL_DOMAINS) {
        this.cancelTimer(domain);
        this.triggerDomain(domain);
      }
      return true;
    } finally {
      this.reconciling = false;
    }
  }

  dispose(): void {
    this.disposed = true;
    this.detach();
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

  private cancelTimer(domain: ChangeDomain): void {
    const timer = this.timers.get(domain);
    if (timer !== undefined) {
      clearTimeout(timer);
      this.timers.delete(domain);
    }
  }

  private scheduleDomain(domain: ChangeDomain): void {
    if (this.coalesceMs <= 0) {
      this.triggerDomain(domain);
      return;
    }
    const last = this.lastRunAt.get(domain);
    const elapsed = last === undefined ? Infinity : this.now() - last;
    if (elapsed >= this.coalesceMs && !this.timers.has(domain)) {
      this.triggerDomain(domain);
      return;
    }
    if (this.timers.has(domain)) {
      return;
    }
    const wait = Math.max(0, this.coalesceMs - elapsed);
    const timer = setTimeout(() => {
      this.timers.delete(domain);
      if (!this.disposed) {
        this.triggerDomain(domain);
      }
    }, wait);
    this.timers.set(domain, timer);
  }

  private triggerDomain(domain: ChangeDomain): void {
    const queryKey = DOMAIN_KEYS[domain];
    this.lastRunAt.set(domain, this.now());
    if (this.queryClient.isFetching({ queryKey }) > 0) {
      // Wait for the in-flight read to settle, then invalidate once so no concurrent mutation is lost.
      this.pendingAfterFetch.add(domain);
      return;
    }
    this.invalidateNow(domain);
  }

  private invalidateNow(domain: ChangeDomain): void {
    const queryKey = DOMAIN_KEYS[domain];
    void this.queryClient.invalidateQueries({ queryKey, refetchType: "active" });
  }
}
