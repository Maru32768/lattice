import { test } from "node:test";
import assert from "node:assert/strict";
import type { Note, NoteSave } from "../api.ts";
import { createNoteStore, previewNote } from "./noteStore.ts";

function note(articleId: number, body: string, revision: number): Note {
  return { article_id: articleId, body, revision };
}

test("noteStore serializes saves, drops stale saves after loadSaved, tracks remote conflicts, and keeps per-article snapshots stable", async () => {
  const sent: Array<{ id: number; body: string; revision: number }> = [];
  const releases: Array<(r: NoteSave) => void> = [];
  const started: Array<() => void> = [];
  const waitStarted = (n: number) =>
    new Promise<void>((resolve) => {
      if (releases.length >= n) {
        resolve();
      } else {
        started.push(() => {
          if (releases.length >= n) {
            resolve();
          }
        });
      }
    });

  const store = createNoteStore({
    setArticleNote: (id, body, revision) => {
      sent.push({ id, body, revision });
      return new Promise<NoteSave>((resolve) => {
        releases.push(resolve);
        started.forEach((f) => f());
      });
    },
    appendArticleNote: (id, text) => Promise.resolve(note(id, text, 1)),
  });

  let notifications = 0;
  const unsub = store.subscribe(() => {
    notifications += 1;
  });

  // Syncing the same view twice is a no-op on the second call.
  const base = note(1, "", 0);
  store.getState().syncView(base);
  assert.equal(notifications, 1);
  store.getState().syncView(base);
  assert.equal(notifications, 1);

  // Typing bumps textSeq and tags lastEditor so peer panels sync without remounting the originating editor.
  store.getState().setText(1, "mine", base, 11);
  assert.equal(store.getState().byArticle[1]?.textSeq, 1);
  assert.equal(store.getState().byArticle[1]?.lastEditor, 11);
  const save1 = store.getState().save(1, "mine");
  store.getState().setText(1, "mine 2", base, 11);
  const save2 = store.getState().save(1, "mine 2");
  store.getState().setText(1, "mine 3", base, 11);
  const save3 = store.getState().save(1, "mine 3");

  // Save 1 is refused with a newer remote memo -> conflict recorded, save 2 starts while save 3 waits behind it.
  await waitStarted(1);
  releases[0]({ kind: "newer", article_id: 1, body: "theirs", revision: 1 });
  await save1;
  await waitStarted(2);
  assert.equal(store.getState().byArticle[1]?.theirs?.body, "theirs");

  // Loading saved replaces the copy (new session), so save 3 waiting behind save 2 is skipped.
  store.getState().loadSaved(1);
  releases[1]({ kind: "newer", article_id: 1, body: "theirs", revision: 1 });
  await save2;
  await save3;
  assert.equal(sent.length, 2, "queued save from replaced session must not be sent");
  assert.equal(store.getState().byArticle[1]?.text, "theirs");
  assert.equal(store.getState().byArticle[1]?.theirs, null);

  // Updating article 2 keeps article 1's snapshot reference identical.
  const art1Ref = store.getState().byArticle[1];
  store.getState().syncView(note(2, "second", 0));
  assert.equal(store.getState().byArticle[1], art1Ref);
  assert.equal(previewNote(store.getState().byArticle[1], base).text, "theirs");

  // Remote note behind current revision is a no-op.
  const countBeforeStale = notifications;
  await store.getState().onRemoteNote(note(1, "old", 0));
  assert.equal(notifications, countBeforeStale);

  const countBeforeUnsub = notifications;
  unsub();
  store.getState().setText(2, "changed", note(2, "second", 0), 12);
  assert.equal(notifications, countBeforeUnsub);
});

test("noteStore keepMine saves over theirs from theirs.revision and failed saves recover on retry", async () => {
  let failNext = true;
  const calls: Array<{ body: string; revision: number }> = [];
  const store = createNoteStore({
    setArticleNote: (id, body, revision) => {
      calls.push({ body, revision });
      if (failNext) {
        failNext = false;
        return Promise.reject(new Error("disk full"));
      }
      if (calls.length === 2) {
        return Promise.resolve({ kind: "newer", article_id: id, body: "remote", revision: 5 });
      }
      return Promise.resolve({ kind: "saved", article_id: id, body, revision: revision + 1 });
    },
    appendArticleNote: (id, text) => Promise.resolve(note(id, text, 1)),
  });

  const base = note(1, "", 0);
  store.getState().syncView(base);
  store.getState().setText(1, "draft", base, 1);

  // First save fails -> records error and outcome.
  const err = await store.getState().save(1, "draft");
  assert.match(err ?? "", /disk full/);
  assert.match(store.getState().byArticle[1]?.error ?? "", /disk full/);
  assert.equal(store.getState().byArticle[1]?.lastSave?.body, "draft");

  // Retry is refused with a newer remote revision -> clears error, sets theirs.
  await store.getState().save(1, "draft");
  assert.equal(store.getState().byArticle[1]?.error, null);
  assert.equal(store.getState().byArticle[1]?.theirs?.revision, 5);

  // keepMine clears theirs and saves local text from revision 5 -> revision 6.
  await store.getState().keepMine(1);
  assert.equal(store.getState().byArticle[1]?.theirs, null);
  assert.equal(store.getState().byArticle[1]?.saved.revision, 6);
  assert.equal(store.getState().byArticle[1]?.text, "draft");
  assert.deepEqual(calls.at(-1), { body: "draft", revision: 5 });
});

test("noteStore addToNote covers direct append, behind-remote catch-up, and concurrent edit conflict", async () => {
  const appendQueue: Array<() => Promise<Note>> = [];
  const store = createNoteStore({
    setArticleNote: (id, body, revision) => Promise.resolve({ kind: "saved", article_id: id, body, revision: revision + 1 }),
    appendArticleNote: () => appendQueue.shift()!(),
  });

  // Branch 1: direct append onto current revision (base.revision + 1) after saving unsent local text.
  const base1 = note(1, "hello", 1);
  store.getState().syncView(base1);
  store.getState().setText(1, "hello!", base1, 1);
  appendQueue.push(() => Promise.resolve(note(1, "hello!\n\nfrom sticky", 3)));
  await store.getState().addToNote(base1, "from sticky");
  assert.equal(store.getState().byArticle[1]?.text, "hello!\n\nfrom sticky");
  assert.equal(store.getState().byArticle[1]?.saved.revision, 3);
  assert.equal(store.getState().byArticle[1]?.theirs, null);

  // Branch 2: copy was behind a remote save it hadn't heard of yet (based && text === shown) -> adopts stored note.
  const base2 = note(2, "old", 1);
  store.getState().syncView(base2);
  appendQueue.push(() => Promise.resolve(note(2, "remote\n\nextra", 4)));
  await store.getState().addToNote(base2, "extra");
  assert.equal(store.getState().byArticle[2]?.text, "remote\n\nextra");
  assert.equal(store.getState().byArticle[2]?.saved.revision, 4);
  assert.equal(store.getState().byArticle[2]?.theirs, null);

  // Branch 3: user types while append is in flight and another save landed in between -> falls back to take() conflict.
  const base3 = note(3, "start", 1);
  store.getState().syncView(base3);
  let releaseAppend!: (n: Note) => void;
  appendQueue.push(
    () =>
      new Promise<Note>((resolve) => {
        releaseAppend = resolve;
      }),
  );
  const appending = store.getState().addToNote(base3, "added");
  await Promise.resolve();
  store.getState().setText(3, "start\n\nadded + typed", base3, 2);
  releaseAppend(note(3, "other\n\nadded", 5));
  await appending;
  assert.equal(store.getState().byArticle[3]?.text, "start\n\nadded + typed");
  assert.equal(store.getState().byArticle[3]?.theirs?.body, "other\n\nadded");
});
