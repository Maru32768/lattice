import { blockPieces } from "../reader/mixed.ts";

/** The first-run screen's sample article and its translation: data, shown the same in every display language. */
export const SAMPLE: { en: string; ja: string }[] = [
  {
    en: "A write-ahead log records every change before it reaches the database file.",
    ja: "先行書き込みログは、変更がデータベースファイルに届く前に、すべての変更を記録します。",
  },
  {
    en: "If the process crashes, the database replays the log to recover committed transactions.",
    ja: "プロセスがクラッシュすると、データベースはログを再生して、コミット済みのトランザクションを復旧します。",
  },
  {
    en: "Because every write is an append, the log stays fast even on a slow disk.",
    ja: "書き込みはすべて追記なので、遅いディスクでもログは速いままです。",
  },
  {
    en: "A periodic checkpoint copies the logged pages back, so the log can be truncated.",
    ja: "定期的なチェックポイントがログのページを書き戻すので、ログを切り詰められます。",
  },
];

const text = SAMPLE.map((s) => s.en).join(" ");
/** The sample as one Reader block, cut into its sentences as a translated block is. */
export const SAMPLE_BLOCK = {
  id: 0,
  text,
  pieces: blockPieces({ text, translation: SAMPLE.map((s) => s.ja).join(""), units: SAMPLE.map((s) => ({ source: s.en, translation: s.ja })) }),
};
