// Unit tests for ChangeCoordinator: duplicate suppression, event-before-response promotion, out-of-order resilience,
// external-process data_version drift, coalescing, in-flight & cancelQueries recheck, and concurrent reconciliation.
import { test } from "node:test";
import assert from "node:assert/strict";
import { QueryObserver } from "@tanstack/react-query";
import { createQueryClient } from "./client.ts";
import { ChangeCoordinator } from "./sync.ts";
import { feedKeys } from "./feeds.ts";
import { libraryKeys } from "./library.ts";
import { settingsKeys } from "./settings.ts";
import { vocabKeys } from "./vocab.ts";
import type { ChangeEnvelope, DataChange, SyncToken } from "../bindings/index.ts";

function vocabChange(seq: number, data_version = 1): ChangeEnvelope {
  return { token: { data_version, seq }, changes: [{ kind: "vocab" }] };
}

function envelope(seq: number, changes: DataChange[], data_version = 1): ChangeEnvelope {
  return { token: { data_version, seq }, changes };
}

/** Keeps one real active QueryObserver on `vocabKeys.list()` so active refetches fire. */
function observeVocab(qc: ReturnType<typeof createQueryClient>, queryFn: () => Promise<string[]>) {
  const observer = new QueryObserver(qc, { queryKey: vocabKeys.list(), queryFn });
  return observer.subscribe(() => {});
}

test("applyChange is idempotent across duplicate tokens (response followed by broadcast event)", async () => {
  const qc = createQueryClient();
  let fetches = 0;
  const unsub = observeVocab(qc, () => {
    fetches += 1;
    return Promise.resolve([`v${fetches}`]);
  });
  await qc.query({ queryKey: vocabKeys.list(), queryFn: () => Promise.resolve(["v0"]) });
  fetches = 0;

  const coord = new ChangeCoordinator(qc, { coalesceMs: 0 });
  assert.equal(coord.applyChange(vocabChange(1), { immediate: true }), true);
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(fetches, 1);

  // Same token arrives again via broadcast event: must be ignored.
  assert.equal(coord.applyChange(vocabChange(1)), false);
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(fetches, 1);

  coord.dispose();
  unsub();
});

test("event arriving before response promotes a queued coalesce timer to immediate refetch without duplicating", async () => {
  const qc = createQueryClient();
  let fetches = 0;
  const unsub = observeVocab(qc, () => {
    fetches += 1;
    return Promise.resolve([`v${fetches}`]);
  });
  await qc.query({ queryKey: vocabKeys.list(), queryFn: () => Promise.resolve(["v0"]) });
  fetches = 0;

  const coord = new ChangeCoordinator(qc, { coalesceMs: 350 });
  // First event triggers immediately (opens the 350ms window).
  coord.applyChange(vocabChange(1));
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(fetches, 1);

  // Second edit's broadcast event arrives before its command response: parked in the 350ms timer.
  assert.equal(coord.applyChange(vocabChange(2)), true);
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(fetches, 1, "still parked in coalesce timer before response arrives");

  // Matching immediate response promotes the parked timer right away (no 350ms wait, and no second refetch).
  assert.equal(coord.applyChange(vocabChange(2), { immediate: true }), true);
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(fetches, 2);

  coord.dispose();
  unsub();
});

test("out-of-order events keep maxToken monotonic across data_version changes and trigger invalidation", async () => {
  const qc = createQueryClient();
  let fetches = 0;
  const unsub = observeVocab(qc, () => {
    fetches += 1;
    return Promise.resolve([`v${fetches}`]);
  });
  await qc.query({ queryKey: vocabKeys.list(), queryFn: () => Promise.resolve(["v0"]) });
  fetches = 0;

  const coord = new ChangeCoordinator(qc, { coalesceMs: 0 });
  assert.equal(coord.applyChange(vocabChange(5, 2)), true);
  assert.deepEqual(coord.currentToken(), { data_version: 2, seq: 5 });
  await new Promise((r) => setTimeout(r, 20));

  // Older seq with an older data_version arrives late: maxToken must not rewind to {1, 3}.
  assert.equal(coord.applyChange(vocabChange(3, 1)), true);
  assert.deepEqual(coord.currentToken(), { data_version: 2, seq: 5 });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(fetches, 2);

  coord.dispose();
  unsub();
});

test("external data_version drift on an incoming event invalidates all managed keys and advances reconciledToken", async () => {
  const qc = createQueryClient();
  let fetches = 0;
  const unsub = observeVocab(qc, () => {
    fetches += 1;
    return Promise.resolve([`v${fetches}`]);
  });
  await qc.query({ queryKey: vocabKeys.list(), queryFn: () => Promise.resolve(["v0"]) });
  fetches = 0;

  const coord = new ChangeCoordinator(qc, { coalesceMs: 0 });
  coord.seedToken({ data_version: 1, seq: 3 });

  // An in-process change with an advanced data_version (lattice-cli wrote in between) triggers full invalidation.
  assert.equal(coord.applyChange({ token: { data_version: 2, seq: 4 }, changes: [] }), true);
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(fetches, 1);

  // Older token from before the reconciled point is dropped.
  assert.equal(coord.applyChange(vocabChange(3, 1)), false);
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(fetches, 1);

  coord.dispose();
  unsub();
});

test("burst of external events coalesces inside the window without starving updates", async () => {
  const qc = createQueryClient();
  let fetches = 0;
  const unsub = observeVocab(qc, () => {
    fetches += 1;
    return Promise.resolve([`v${fetches}`]);
  });
  await qc.query({ queryKey: vocabKeys.list(), queryFn: () => Promise.resolve(["v0"]) });
  fetches = 0;

  const coord = new ChangeCoordinator(qc, { coalesceMs: 60 });
  coord.applyChange(vocabChange(1));
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(fetches, 1);

  coord.applyChange(vocabChange(2));
  coord.applyChange(vocabChange(3));
  coord.applyChange(vocabChange(4));
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(fetches, 1, "still inside coalesce window");

  await new Promise((r) => setTimeout(r, 90));
  assert.equal(fetches, 2, "coalesced into one trailing refetch");

  coord.dispose();
  unsub();
});

test("change arriving during an in-flight read triggers one follow-up refetch after settle or cancelQueries", async () => {
  const qc = createQueryClient();
  let fetches = 0;
  let releaseFirst!: () => void;
  const firstPending = new Promise<void>((r) => {
    releaseFirst = r;
  });
  const queryFn = async () => {
    fetches += 1;
    if (fetches === 1) {
      await firstPending;
      return ["stale"];
    }
    return ["fresh"];
  };

  const coord = new ChangeCoordinator(qc, { coalesceMs: 0 });
  const unsub = observeVocab(qc, queryFn);
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(qc.isFetching({ queryKey: vocabKeys.all }), 1);
  coord.applyChange(vocabChange(1), { immediate: true });

  // Cancel the in-flight query (simulating optimistic cancelQueries): fetchStatus returns to idle and triggers follow-up.
  await qc.cancelQueries({ queryKey: vocabKeys.all });
  releaseFirst();
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(fetches, 2);
  assert.deepEqual(qc.getQueryData(vocabKeys.list()), ["fresh"]);

  coord.dispose();
  unsub();
});

test("reconcile detects drift, queues concurrent calls, and recovers when startup seed failed", async () => {
  const qc = createQueryClient();
  let fetches = 0;
  const unsub = observeVocab(qc, () => {
    fetches += 1;
    return Promise.resolve([`v${fetches}`]);
  });
  await qc.query({ queryKey: vocabKeys.list(), queryFn: () => Promise.resolve(["v0"]) });
  fetches = 0;

  const coord = new ChangeCoordinator(qc, { coalesceMs: 0 });
  // Startup seedToken failed (maxToken is null) while cache already exists: first reconcile must invalidate.
  assert.equal(await coord.reconcile(() => Promise.resolve<SyncToken>({ data_version: 1, seq: 3 })), true);
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(fetches, 1);

  // Concurrent reconcile during an in-flight check must trigger a follow-up check so new external commits are not dropped.
  let releaseCheck!: (t: SyncToken) => void;
  let checkCount = 0;
  const firstCheck = coord.reconcile(() => {
    checkCount += 1;
    if (checkCount === 1) {
      return new Promise<SyncToken>((r) => {
        releaseCheck = r;
      });
    }
    return Promise.resolve<SyncToken>({ data_version: 2, seq: 3 });
  });
  // Second focus arrives while first check is in flight.
  const secondCheck = coord.reconcile(() => Promise.resolve<SyncToken>({ data_version: 2, seq: 3 }));
  assert.equal(await secondCheck, false);
  // First check returns unchanged {1, 3}, then queued follow-up sees {2, 3}.
  releaseCheck({ data_version: 1, seq: 3 });
  assert.equal(await firstCheck, true);
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(fetches, 2);

  // Late event already covered by reconcile is ignored.
  assert.equal(coord.applyChange(vocabChange(3, 1)), false);
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(fetches, 2);

  // Detach and re-attach (StrictMode mount -> unmount -> remount).
  coord.detach();
  coord.attach();
  assert.equal(coord.applyChange(vocabChange(4, 2), { immediate: true }), true);
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(fetches, 3);

  coord.dispose();
  unsub();
});

test("multi-domain dispatch invalidates only the affected domain keys", async () => {
  const qc = createQueryClient();
  let vocabFetches = 0;
  let feedFetches = 0;
  let folderFetches = 0;
  const u1 = observeVocab(qc, () => {
    vocabFetches += 1;
    return Promise.resolve([`v${vocabFetches}`]);
  });
  const u2 = new QueryObserver(qc, {
    queryKey: feedKeys.list(),
    queryFn: () => {
      feedFetches += 1;
      return Promise.resolve([`f${feedFetches}`]);
    },
  }).subscribe(() => {});
  const u3 = new QueryObserver(qc, {
    queryKey: feedKeys.folders(),
    queryFn: () => {
      folderFetches += 1;
      return Promise.resolve([`d${folderFetches}`]);
    },
  }).subscribe(() => {});
  await Promise.all([
    qc.query({ queryKey: vocabKeys.list(), queryFn: () => Promise.resolve(["v0"]) }),
    qc.query({ queryKey: feedKeys.list(), queryFn: () => Promise.resolve(["f0"]) }),
    qc.query({ queryKey: feedKeys.folders(), queryFn: () => Promise.resolve(["d0"]) }),
  ]);
  vocabFetches = 0;
  feedFetches = 0;
  folderFetches = 0;

  const coord = new ChangeCoordinator(qc, { coalesceMs: 0 });
  coord.applyChange(envelope(1, [{ kind: "feed_folders" }]), { immediate: true });
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual({ vocabFetches, feedFetches, folderFetches }, { vocabFetches: 0, feedFetches: 0, folderFetches: 1 });

  coord.applyChange(envelope(2, [{ kind: "feeds" }]), { immediate: true });
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual({ vocabFetches, feedFetches, folderFetches }, { vocabFetches: 0, feedFetches: 1, folderFetches: 1 });

  coord.applyChange(envelope(3, [{ kind: "feeds" }, { kind: "feed_folders" }]), { immediate: true });
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual({ vocabFetches, feedFetches, folderFetches }, { vocabFetches: 0, feedFetches: 2, folderFetches: 2 });

  coord.dispose();
  u1();
  u2();
  u3();
});

test("reconcile catches a dropped cross-domain seq gap while ignoring resolved out-of-order delivery", async () => {
  const qc = createQueryClient();
  let vocabFetches = 0;
  let feedFetches = 0;
  const u1 = observeVocab(qc, () => {
    vocabFetches += 1;
    return Promise.resolve([`v${vocabFetches}`]);
  });
  const u2 = new QueryObserver(qc, {
    queryKey: feedKeys.list(),
    queryFn: () => {
      feedFetches += 1;
      return Promise.resolve([`f${feedFetches}`]);
    },
  }).subscribe(() => {});
  await Promise.all([
    qc.query({ queryKey: vocabKeys.list(), queryFn: () => Promise.resolve(["v0"]) }),
    qc.query({ queryKey: feedKeys.list(), queryFn: () => Promise.resolve(["f0"]) }),
  ]);
  vocabFetches = 0;
  feedFetches = 0;

  const coord = new ChangeCoordinator(qc, { coalesceMs: 0 });
  coord.seedToken({ data_version: 1, seq: 10 });

  // Out-of-order: seq 12 (feeds) arrives before seq 11 (vocab), then seq 11 arrives -> contiguous up to 12.
  coord.applyChange(envelope(12, [{ kind: "feeds" }]));
  coord.applyChange(envelope(11, [{ kind: "vocab" }]));
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual({ vocabFetches, feedFetches }, { vocabFetches: 1, feedFetches: 1 });
  assert.equal(await coord.reconcile(() => Promise.resolve<SyncToken>({ data_version: 1, seq: 12 })), false);

  // Drop: seq 13 (vocab) is dropped, seq 14 (feeds) arrives -> gap at 13 must be caught by reconcile.
  coord.applyChange(envelope(14, [{ kind: "feeds" }]));
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual({ vocabFetches, feedFetches }, { vocabFetches: 1, feedFetches: 2 });
  assert.equal(await coord.reconcile(() => Promise.resolve<SyncToken>({ data_version: 1, seq: 14 })), true);
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual({ vocabFetches, feedFetches }, { vocabFetches: 2, feedFetches: 3 });

  coord.dispose();
  u1();
  u2();
});

test("change arriving during an in-flight read leaves an unmounted query stale after settle", async () => {
  const qc = createQueryClient();
  let fetches = 0;
  let releaseFirst!: () => void;
  const firstPending = new Promise<void>((r) => {
    releaseFirst = r;
  });
  const queryFn = async () => {
    fetches += 1;
    if (fetches === 1) {
      await firstPending;
      return ["old"];
    }
    return ["fresh"];
  };

  const coord = new ChangeCoordinator(qc, { coalesceMs: 0 });
  const unsub1 = new QueryObserver(qc, { queryKey: feedKeys.filter(1), queryFn }).subscribe(() => {});
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(qc.isFetching({ queryKey: feedKeys.filter(1) }), 1);

  // Change arrives mid-fetch, then user closes the editor (observer unsubscribes) before the read completes.
  coord.applyChange(envelope(1, [{ kind: "feeds" }]), { immediate: true });
  unsub1();
  releaseFirst();
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(fetches, 1);
  assert.equal(qc.getQueryState(feedKeys.filter(1))?.isInvalidated, true);

  // Reopening the editor must refetch because the cached value is marked invalidated.
  const unsub2 = new QueryObserver(qc, { queryKey: feedKeys.filter(1), queryFn }).subscribe(() => {});
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(fetches, 2);
  assert.deepEqual(qc.getQueryData(feedKeys.filter(1)), ["fresh"]);

  coord.dispose();
  unsub2();
});

test("reconcile catches missed events when an isolated event arrives without a startup seed", async () => {
  const qc = createQueryClient();
  let folderFetches = 0;
  let feedFetches = 0;
  const u1 = new QueryObserver(qc, {
    queryKey: feedKeys.folders(),
    queryFn: () => {
      folderFetches += 1;
      return Promise.resolve([`d${folderFetches}`]);
    },
  }).subscribe(() => {});
  const u2 = new QueryObserver(qc, {
    queryKey: feedKeys.list(),
    queryFn: () => {
      feedFetches += 1;
      return Promise.resolve([`f${feedFetches}`]);
    },
  }).subscribe(() => {});
  await Promise.all([
    qc.query({ queryKey: feedKeys.folders(), queryFn: () => Promise.resolve(["d0"]) }),
    qc.query({ queryKey: feedKeys.list(), queryFn: () => Promise.resolve(["f0"]) }),
  ]);
  folderFetches = 0;
  feedFetches = 0;

  // Startup seedToken failed (never called); seq=1 (feed_folders) was missed; seq=2 (feeds) arrives.
  const coord = new ChangeCoordinator(qc, { coalesceMs: 0 });
  coord.applyChange(envelope(2, [{ kind: "feeds" }]));
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual({ folderFetches, feedFetches }, { folderFetches: 0, feedFetches: 1 });

  // Focus reconcile sees latest seq=2 while contiguousSeq is still unestablished -> must invalidate all managed keys.
  assert.equal(await coord.reconcile(() => Promise.resolve<SyncToken>({ data_version: 1, seq: 2 })), true);
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual({ folderFetches, feedFetches }, { folderFetches: 1, feedFetches: 2 });

  // Subsequent reconcile with no further changes is a no-op.
  assert.equal(await coord.reconcile(() => Promise.resolve<SyncToken>({ data_version: 1, seq: 2 })), false);

  coord.dispose();
  u1();
  u2();
});

test("feed_icon changes notify the icon callback once and reconcile clears all feed icons", async () => {
  const qc = createQueryClient();
  const seen: (number | null)[] = [];
  const coord = new ChangeCoordinator(qc, { coalesceMs: 0, onFeedIconChanged: (id) => seen.push(id) });
  coord.seedToken({ data_version: 1, seq: 0 });

  coord.applyChange(envelope(1, [{ kind: "feeds" }, { kind: "feed_icon", id: 7 }]), { immediate: true });
  // Duplicate broadcast for the same token must not fire the icon callback a second time.
  coord.applyChange(envelope(1, [{ kind: "feeds" }, { kind: "feed_icon", id: 7 }]));
  assert.deepEqual(seen, [7]);

  assert.equal(await coord.reconcile(() => Promise.resolve<SyncToken>({ data_version: 1, seq: 3 })), true);
  assert.deepEqual(seen, [7, null]);

  coord.dispose();
});

test("library dispatch scopes single-article and deletion changes without refetching unrelated open articles", async () => {
  const qc = createQueryClient();
  const counts = { list: 0, a1: 0, a2: 0, tags: 0, groups: 0, workbenches: 0, sites: 0, relevance: 0 };
  const observe = (queryKey: readonly unknown[], field: keyof typeof counts) =>
    new QueryObserver(qc, {
      queryKey,
      queryFn: () => {
        counts[field] += 1;
        return Promise.resolve([`${field}:${counts[field]}`]);
      },
    }).subscribe(() => {});

  const unsubs = [
    observe(libraryKeys.articles("saved_desc"), "list"),
    observe(libraryKeys.article(1), "a1"),
    observe(libraryKeys.article(2), "a2"),
    observe(libraryKeys.tags(), "tags"),
    observe(libraryKeys.groups(), "groups"),
    observe(libraryKeys.workbenches(), "workbenches"),
    observe(libraryKeys.studySites(), "sites"),
    observe(libraryKeys.relevance(), "relevance"),
  ];
  await new Promise((r) => setTimeout(r, 20));
  for (const k of Object.keys(counts) as (keyof typeof counts)[]) {
    counts[k] = 0;
  }

  const coord = new ChangeCoordinator(qc, { coalesceMs: 0 });
  coord.seedToken({ data_version: 1, seq: 0 });

  // Single-article change invalidates the list and ONLY article 1, leaving article 2 untouched.
  coord.applyChange(envelope(1, [{ kind: "article", id: 1 }]), { immediate: true });
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(counts, { list: 1, a1: 1, a2: 0, tags: 0, groups: 0, workbenches: 0, sites: 0, relevance: 0 });

  // Tag change on article 1 invalidates list, article 1, and tags.
  coord.applyChange(envelope(2, [{ kind: "article", id: 1 }, { kind: "tags" }]), { immediate: true });
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(counts, { list: 2, a1: 2, a2: 0, tags: 1, groups: 0, workbenches: 0, sites: 0, relevance: 0 });

  // Deletion of article 2 invalidates list and article 2, leaving article 1 untouched.
  coord.applyChange(
    envelope(3, [{ kind: "articles_deleted", ids: [2] }, { kind: "groups" }, { kind: "workbenches" }, { kind: "study_sites" }, { kind: "relevance" }]),
    {
      immediate: true,
    },
  );
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(counts, { list: 3, a1: 2, a2: 1, tags: 1, groups: 1, workbenches: 1, sites: 1, relevance: 1 });

  // Bulk `articles` invalidates the list and all open article detail views.
  coord.applyChange(envelope(4, [{ kind: "articles" }]), { immediate: true });
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(counts, { list: 4, a1: 3, a2: 2, tags: 1, groups: 1, workbenches: 1, sites: 1, relevance: 1 });

  coord.dispose();
  unsubs.forEach((u) => u());
});

test("settings dispatch isolates domains and reconcile skips expensive probes", async () => {
  const qc = createQueryClient();
  const counts = { general: 0, llm: 0, health: 0, translation: 0, r2: 0, mobile: 0, tailscale: 0, mcp: 0, unused: 0, clis: 0 };
  const observe = (queryKey: readonly unknown[], field: keyof typeof counts) =>
    new QueryObserver(qc, {
      queryKey,
      queryFn: () => {
        counts[field] += 1;
        return Promise.resolve(`${field}:${counts[field]}`);
      },
    }).subscribe(() => {});

  const unsubs = [
    observe(settingsKeys.autoRender(), "general"),
    observe(settingsKeys.llm(), "llm"),
    observe(settingsKeys.llmHealth(), "health"),
    observe(settingsKeys.translateEngine(), "translation"),
    observe(settingsKeys.r2(), "r2"),
    observe(settingsKeys.mobile(), "mobile"),
    observe(settingsKeys.tailscale(), "tailscale"),
    observe(settingsKeys.mcp(), "mcp"),
    observe(settingsKeys.unusedTranslations(), "unused"),
    observe(settingsKeys.localClis(), "clis"),
  ];
  await new Promise((r) => setTimeout(r, 20));
  for (const k of Object.keys(counts) as (keyof typeof counts)[]) {
    counts[k] = 0;
  }

  const coord = new ChangeCoordinator(qc, { coalesceMs: 0 });
  coord.seedToken({ data_version: 1, seq: 0 });

  coord.applyChange(envelope(1, [{ kind: "settings" }]), { immediate: true });
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(counts, { general: 1, llm: 0, health: 0, translation: 0, r2: 0, mobile: 0, tailscale: 0, mcp: 0, unused: 0, clis: 0 });

  coord.applyChange(envelope(2, [{ kind: "llm_settings" }]), { immediate: true });
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(counts, { general: 1, llm: 1, health: 1, translation: 0, r2: 0, mobile: 0, tailscale: 0, mcp: 0, unused: 0, clis: 0 });

  coord.applyChange(envelope(3, [{ kind: "translation_settings" }]), { immediate: true });
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(counts, { general: 1, llm: 1, health: 1, translation: 1, r2: 0, mobile: 0, tailscale: 0, mcp: 0, unused: 0, clis: 0 });

  coord.applyChange(envelope(4, [{ kind: "r2" }]), { immediate: true });
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(counts, { general: 1, llm: 1, health: 1, translation: 1, r2: 1, mobile: 0, tailscale: 0, mcp: 0, unused: 0, clis: 0 });

  coord.applyChange(envelope(5, [{ kind: "mcp" }]), { immediate: true });
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(counts, { general: 1, llm: 1, health: 1, translation: 1, r2: 1, mobile: 0, tailscale: 0, mcp: 1, unused: 0, clis: 0 });

  coord.applyChange(envelope(6, [{ kind: "mobile" }]), { immediate: true });
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(counts, { general: 1, llm: 1, health: 1, translation: 1, r2: 1, mobile: 1, tailscale: 1, mcp: 1, unused: 0, clis: 0 });

  // Focus reconcile invalidates all DB-backed managed settings, never expensive OS/CLI/PDF probes.
  assert.equal(await coord.reconcile(() => Promise.resolve<SyncToken>({ data_version: 2, seq: 6 })), true);
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(counts, { general: 2, llm: 2, health: 2, translation: 2, r2: 2, mobile: 2, tailscale: 1, mcp: 2, unused: 0, clis: 0 });

  // External data_version drift accompanying an explicit `mobile` event still refreshes its `tailscale` probe without triggering unrelated probes.
  coord.applyChange(envelope(7, [{ kind: "mobile" }], 3), { immediate: true });
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(counts, { general: 3, llm: 3, health: 3, translation: 3, r2: 3, mobile: 3, tailscale: 2, mcp: 3, unused: 0, clis: 0 });

  coord.dispose();
  unsubs.forEach((u) => u());
});
