// Unit tests for ChangeCoordinator: duplicate suppression, out-of-order resilience, coalescing, in-flight recheck, and sync-token reconciliation.
import { test } from "node:test";
import assert from "node:assert/strict";
import { QueryObserver } from "@tanstack/react-query";
import { createQueryClient } from "./client.ts";
import { ChangeCoordinator } from "./sync.ts";
import { vocabKeys } from "./vocab.ts";
import type { ChangeEnvelope, SyncToken } from "../bindings/index.ts";

function vocabChange(seq: number, data_version = 1): ChangeEnvelope {
  return { token: { data_version, seq }, changes: [{ kind: "vocab" }] };
}

/** Keeps one real active QueryObserver on `vocabKeys.list()` so `invalidateQueries({ refetchType: "active" })` refetches it. */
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

test("out-of-order events still trigger invalidation and keep maxToken monotonic", async () => {
  const qc = createQueryClient();
  let fetches = 0;
  const unsub = observeVocab(qc, () => {
    fetches += 1;
    return Promise.resolve([`v${fetches}`]);
  });
  await qc.query({ queryKey: vocabKeys.list(), queryFn: () => Promise.resolve(["v0"]) });
  fetches = 0;

  const coord = new ChangeCoordinator(qc, { coalesceMs: 0 });
  assert.equal(coord.applyChange(vocabChange(2)), true);
  assert.deepEqual(coord.currentToken(), { data_version: 1, seq: 2 });
  await new Promise((r) => setTimeout(r, 20));

  // Older seq arrives late: not a duplicate, still applied without moving maxToken backwards.
  assert.equal(coord.applyChange(vocabChange(1)), true);
  assert.deepEqual(coord.currentToken(), { data_version: 1, seq: 2 });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(fetches, 2);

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
  // First event fires immediately (leading edge), next three coalesce into one trailing invalidation.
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

test("change arriving during an in-flight read triggers one follow-up refetch after it settles", async () => {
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
  // While the initial read is in flight, a change arrives.
  assert.equal(qc.isFetching({ queryKey: vocabKeys.all }), 1);
  coord.applyChange(vocabChange(1), { immediate: true });

  releaseFirst();
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(fetches, 2);
  assert.deepEqual(qc.getQueryData(vocabKeys.list()), ["fresh"]);

  coord.dispose();
  unsub();
});

test("reconcile detects both missed seq and external-process data_version drift", async () => {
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

  // No drift: no refetch.
  assert.equal(await coord.reconcile(() => Promise.resolve<SyncToken>({ data_version: 1, seq: 3 })), false);
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(fetches, 0);

  // Missed in-process event (seq advanced): triggers refetch.
  assert.equal(await coord.reconcile(() => Promise.resolve<SyncToken>({ data_version: 1, seq: 5 })), true);
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(fetches, 1);

  // External process write (data_version changed, seq unchanged): triggers refetch.
  assert.equal(await coord.reconcile(() => Promise.resolve<SyncToken>({ data_version: 2, seq: 5 })), true);
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(fetches, 2);

  // A late event for a token already covered by reconcile is ignored without a redundant refetch.
  assert.equal(coord.applyChange(vocabChange(5, 2)), false);
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(fetches, 2);

  // Detach and re-attach (StrictMode mount -> unmount -> remount) keeps in-flight recheck active once.
  coord.detach();
  coord.attach();
  assert.equal(coord.applyChange(vocabChange(6, 2), { immediate: true }), true);
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(fetches, 3);

  coord.dispose();
  unsub();
});
