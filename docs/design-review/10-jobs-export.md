# 10. 処理状況とJSONエクスポート(旧要件 §4.6・§17・§25)

| 対象 | ファイル |
|---|---|
| ジョブの集計・一覧・再実行・取り消し | `crates/lattice-core/src/job_status.rs`、`src/jobs/JobsView.tsx` |
| runnerの起こし分け | `src-tauri/src/lib.rs`(`wake`) |
| `(status, type, next_run_at)` index | `crates/lattice-core/src/store.rs`(migration 13) |
| JSONエクスポート | `crates/lattice-core/src/export.rs`、`src/settings/SettingsView.tsx` |

- **状態は4つ。** 待機(pendingで実行可能)、再試行待ち(pendingで`next_run_at`が未来)、実行中、失敗(`MAX_ATTEMPTS`に達して自動再試行が止まったもの)。succeededは数えない。集計は`(status, type, next_run_at)`のcovering indexだけで済み、表の行を読まない。一覧は失敗と再試行待ちを終了時刻の新しい順に200件まで返す(件数は集計の方にある)。
- **再実行はenqueueと同じ操作。** `status = 'pending', next_run_at = NULL`(runningは除く)で、`attempt_count`は残す。`Store::enqueue_job`がdedup keyの既存jobに対して行うのと同じなので、再実行は1回だけ試し、失敗すればまた「失敗」に戻る(自動のbackoffを最初からやり直さない)。種類から`LLM_JOBS` / `LOCAL_JOBS` / `NET_JOBS`を引いて該当するrunnerを起こす。「失敗をすべて再実行」(種類ごとにも可)は失敗と再試行待ちの両方を対象にする。
- **classifyのbatchでも動く。** jobは記事単位なので、再実行したjobは通常どおりpendingになり、次のclassify実行が最大20件をまとめてclaimする(testで確認)。
- **取り消しはjobの削除。** pendingとfailedだけ消せる(runningは終わるのを待つ)。dedup keyごと消えるので、後で同じ処理を頼めば新しいjobができる。ingest jobを取り消すと記事は「取得中」のまま残る。
- **画面の更新。** `article-changed`(runnerがjobごとに送る)を1秒にまとめて読み直し、さらに表示中は10秒ごとに読み直す(backoffの期限切れはイベントにならないため)。
- **エクスポートの形式。** `app_data/exports/lattice-export-<UTC>.jsonl.gz`。1行1 JSONのgzipで、1行目が`{"format": "lattice-export/1", "exported_at"}`、続いて`feed`、`article`、`chat_thread`の行。記事はメタデータ(`ArticleRow`と同じ項目: タグ・ジャンル・`feed_id`を含む)、blocks(kind・text・inlines・attrs、blockごとにtarget languageごとの最新の訳をprovider / model / prompt_version付きで)、要約(履歴すべて、`stale`付き)、付箋(選んだ文・質問・回答・引用)。対話はthreadごとに、回答するAIの選択(`llm`)とmessages(引用・scope・providerを含む)。記事を1件ずつ読んで書くので、10^5件でもメモリに載せない。書き終えてからrenameするので、途中で失敗しても壊れたファイルは残らない。
- **含めないもの。** settings全体(APIキー・R2のsecretのほか、LLMの設定も)、取得したHTMLのsnapshot、embedding、jobs、分類の履歴。snapshotとembeddingはDBのバックアップにある。
- **一貫性。** storeのlockは記事ごとに取り直す(エクスポート中もUIとjobが止まらない)。そのためエクスポート中に変わったデータは半端に入りうる。

## 未実装(意図的)

エクスポートからのimport(復元はDBバックアップで行う)、一覧の種類での絞り込みとページング、succeededの履歴表示、エクスポートの進捗表示と保存先の選択、エクスポートの自動実行。
