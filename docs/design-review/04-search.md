# 4. 検索slice(実装済み)

```
保存 → embed job（ローカル runner）→ 見出しを付けた prose block を e5 で embedding → embeddings
Query → FTS5 trigram（原文 + 訳文、bm25）─┐
      → e5 query embedding → cosine top-50 ┴→ RRF → block 単位の結果 → クリックで該当 block へ移動
```

| 対象 | ファイル |
|---|---|
| Embedding境界・e5 adapter・embed job | `crates/lattice-core/src/embed.rs` |
| Hybrid search・RRF | `crates/lattice-core/src/search.rs` |
| FTS・vectorの永続化 | `crates/lattice-core/src/store.rs`(migration 3) |
| 結果表示 | `src/SearchResults.tsx`、`src/search/search.ts` |

- **全文検索。** 3文字以上の語はtrigramのindexでMATCHし、3文字未満の語(「索引」など)はLIKEで絞り込む。入力はすべてquoteするので、FTS5の構文として解釈されない。blockや翻訳を削除すると、triggerでindexからも消える。
- **意味検索。** prose blockに、そのblockが属する見出しを前置してembeddingする(短いlist itemの文脈を補うため)。e5の`query:` / `passage:` prefixはadapter側で付ける。
- **縮退。** モデルが未ダウンロード、オフライン、ロード失敗などで意味検索が使えないときは、全文検索だけで結果を返し、UIにその理由を出す(旧要件 §2.3 LLM／モデル非依存)。
- **Backfill。** 起動時に、現在のモデルのembeddingが欠けている記事へembed jobを投入する。既存記事の取り込みと、モデルを切り替えたときの再indexを兼ねる。
- **Metadata filter。** `lexical_search` / `scan_embeddings` / `search::search`は記事IDの集合(`Option<&[i64]>`)で絞り込める。`None`のときのSQLは従来と同じで、全体検索は遅くならない。今は対話ペインだけが使い、検索ボックスにはまだ出していない。
