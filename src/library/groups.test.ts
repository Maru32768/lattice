import { test } from "node:test";
import assert from "node:assert/strict";
import { groupArticles } from "./groups.ts";
import { translatorFor } from "../i18n/index.ts";

const [ja, en] = [translatorFor("ja"), translatorFor("en")];

const a = (id: number, feed_id: number | null) => ({ id, feed_id, feed_title: feed_id ? `Feed ${feed_id}` : null });
const articles = [a(1, 2), a(2, 2), a(3, null), a(4, 1), a(5, 2)];

test("by feed: manual first, then feeds, order kept within", () => {
  const g = groupArticles(articles, ja);
  assert.deepEqual(
    g.map((x) => [x.label, x.articles.map((y) => y.id)]),
    [
      ["手動追加", [3]],
      ["Feed 1", [4]],
      ["Feed 2", [1, 2, 5]],
    ],
  );
  assert.deepEqual(
    groupArticles(articles, en).map((x) => x.label),
    ["Added by hand", "Feed 1", "Feed 2"],
  );
});

test("the user's feed order is followed; a feed not in it goes last", () => {
  const more = [...articles, a(6, 3)];
  assert.deepEqual(
    groupArticles(more, ja, [2, 1]).map((x) => x.label),
    ["手動追加", "Feed 2", "Feed 1", "Feed 3"],
  );
});
