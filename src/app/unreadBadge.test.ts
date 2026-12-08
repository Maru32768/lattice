import { test } from "node:test";
import assert from "node:assert/strict";
import { QueryClient, QueryObserver } from "@tanstack/react-query";
import type { ArticleRow } from "../api.ts";
import { libraryKeys } from "../queries/library.ts";
import { attachUnreadBadgeSubscription } from "./unreadBadge.ts";

function row(id: number, read_status: "unread" | "read", kind: ArticleRow["kind"] = "library"): ArticleRow {
  return {
    id,
    original_url: `https://example.com/${id}`,
    canonical_url: null,
    domain: "example.com",
    title: `Article ${id}`,
    author: null,
    site_name: null,
    published_at: null,
    language: "en",
    saved_at: "2026-01-01T00:00:00Z",
    fetch_status: "ok",
    extraction_status: "ok",
    last_error: null,
    read_status,
    favorite: false,
    tags: [],
    groups: [],
    feed_id: null,
    feed_title: null,
    folder_id: null,
    thin: false,
    from_feed: false,
    pdf: false,
    relevance: null,
    relevance_reason: null,
    relevance_stale: false,
    relevance_manual: false,
    relevance_ai: null,
    kind,
    study_site_id: null,
    translate_manual: false,
    auto_title: null,
  };
}

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

test("attachUnreadBadgeSubscription tracks initial load, active sort switch, unread updates, and unsubscribe", async () => {
  const queryClient = new QueryClient();
  const sent: number[] = [];
  const unsub = attachUnreadBadgeSubscription(queryClient, (n) => sent.push(n), 15);

  // Active observer on saved_desc: site_page entries are excluded from the unread badge.
  const obsSaved = new QueryObserver<ArticleRow[]>(queryClient, {
    queryKey: libraryKeys.articles("saved_desc"),
    queryFn: () => Promise.resolve([]),
    enabled: false,
  });
  const unsubSaved = obsSaved.subscribe(() => {});
  queryClient.setQueryData(libraryKeys.articles("saved_desc"), [row(1, "unread"), row(2, "read"), row(3, "unread", "site_page"), row(4, "unread")]);
  await wait(40);
  assert.deepEqual(sent, [2]);

  // Same unread count does not re-emit.
  queryClient.setQueryData(libraryKeys.articles("saved_desc"), [row(1, "unread"), row(2, "read"), row(4, "unread")]);
  await wait(40);
  assert.deepEqual(sent, [2]);

  // Switch active sort to oldest: even though saved_desc remains cached with 2 unread, the active sort wins.
  unsubSaved();
  const obsOldest = new QueryObserver<ArticleRow[]>(queryClient, {
    queryKey: libraryKeys.articles("saved_asc"),
    queryFn: () => Promise.resolve([]),
    enabled: false,
  });
  const unsubOldest = obsOldest.subscribe(() => {});
  queryClient.setQueryData(libraryKeys.articles("saved_asc"), [row(1, "read"), row(2, "read"), row(4, "unread")]);
  await wait(40);
  assert.deepEqual(sent, [2, 1]);

  // Marking the last unread article read sends 0.
  queryClient.setQueryData(libraryKeys.articles("saved_asc"), [row(1, "read"), row(2, "read"), row(4, "read")]);
  await wait(40);
  assert.deepEqual(sent, [2, 1, 0]);

  // Unsubscribing stops further notifications and cancels pending debounced sends.
  unsub();
  queryClient.setQueryData(libraryKeys.articles("saved_asc"), [row(1, "unread")]);
  await wait(40);
  assert.deepEqual(sent, [2, 1, 0]);

  unsubOldest();
  queryClient.clear();
});
