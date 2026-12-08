# 1. 技術選定

| 候補 | 判定 | 理由 |
|---|---|---|
| **Tauri 2** | 採用 | Electronに比べて軽量。capabilityによるIPC権限制御が 旧要件 §25 Security(記事HTMLからnative APIを呼ばせない)に直接効く。 |
| **Rust** | 採用 | fetch・抽出・SQLite・job runnerをUIプロセスから分離できる。ドメインロジックは`crates/lattice-core`に置き、Tauriには依存させない(CLIやbulk importから再利用できる)。 |
| **React + TypeScript** | 採用 | ReaderはIRのblock列をコンポーネントとして描画するだけなので、どのUIフレームワークでも成立する。慣れたものを使えばよい。 |
| **SQLite** | 採用 | 要件どおり。`rusqlite`(bundled)を使い、FTS5は同梱ビルドに含まれる。WALモードで動かす。アプリとCLIが同じファイルを開くので、transactionは既定で`IMMEDIATE`にする(読んでから書くDEFERREDのtransactionは、間に別のプロセスがcommitすると`busy_timeout`を待たずに失敗する)。 |
| **Cloudflare** | **MVPでは不採用** | 旧要件 §1「初期段階ではクラウドサービスを前提としない」、旧要件 §2.1と矛盾する。将来の候補としてR2は暗号化backup／同期先、Workers Cronはremote RSS collector(取得した記事をdesktopがpullする)。現時点ではコードも抽象化も入れない。 |

## 選定したライブラリ

| 用途 | 選定 | 状態 | 備考 |
|---|---|---|---|
| 本文抽出 | `dom_smoothie`(Mozilla Readability.jsのRust移植) | 決定 | 抽出をWebViewのJSで行うとuntrusted HTMLをUIプロセスで扱うことになるためRust側で行う。抽出後のHTMLは`dom_query`で走査してblock化する。 |
| HTTP | `reqwest` + native-tls | 決定 | WindowsではSChannelを使う。rustls/aws-lcはWindowsでビルド依存が増えるため避けた。bodyは20MBを上限にする。 |
| DBアクセス | `rusqlite`(ORMなし) | 決定 | `PRAGMA user_version`によるappend-only migration。 |
| LLM連携 | `claude -p --output-format json --json-schema`をsubprocessで起動する | 決定 | ユーザーの既存のCLIログインを使う。記事本文はuntrustedなので、`--tools ""`、`--strict-mcp-config`、`--setting-sources ""`でtool・MCP・設定をすべて無効にし、空の一時ディレクトリで実行する。`LLMProvider` traitは`llm.rs`(テスト用fakeと合わせて実装が2つある)。 |
| Job runner | SQLiteの`processing_jobs`を、アプリ内のtokio taskが直列に処理する。LLM系(translate)とローカル系(embed)でrunnerを分ける | 決定 | `running`のjobは、取ったプロセスが15秒ごとに`heartbeat_at`を更新する。heartbeatが1分途絶えた`running`は、どのプロセスも`pending`に戻す(アプリの起動中にCLIもjobを実行するので、起動時に一律には戻さない)。戻すときは失敗の1回として数え、backoffと回数の上限を効かせる(プロセスごと落とすjobは`finish_job`に届かないので、数えないと起動のたびに無制限に再実行される)。アプリを普通に閉じるときは、自分のjobを試行回数を戻して`pending`にするので、失敗に数えず次の起動ですぐ再開する。実行中に同じjobを頼まれると、再実行に費用のかからない種類(翻訳・取得・画像・埋め込み)は終わったあとにもう一度走る(`requeue`)。要約・分類・クイズは複数の出来事から頼まれるので、二重に課金しないよう捨てる。失敗時は指数backoff(2, 4, 8… 分)、5回で`failed`。手動の再実行でbackoffを解除する。 |
| Vector search | `embeddings`テーブル(f32 BLOB)をRustで総当たりしてcosineを計算する | 暫定 | 10^5〜10^6 block程度まではこれで足りる。それを超えたらsqlite-vecかANNに移す(`Store::scan_embeddings`の1箇所を差し替えればよい。`shortcut:`で記録済み)。 |
| Embedding model | multilingual-e5-small(fastembed／ONNX Runtime、384次元) | 決定 | ローカルで動き、日本語のqueryと英語の本文をまたいで検索できる。モデル(約470MB)は初回利用時に`app_data_dir/models`へダウンロードする。`EmbeddingProvider` traitの裏にあり、vectorはmodel IDごとに保存するので、モデルを替えても古いindexと混ざらない。**ビルドにはMSVC 14.4x(VS 2022 17.10以降)が必要**(ONNX Runtimeの配布バイナリの要件)。 |
| Hybrid ranking | Reciprocal Rank Fusion(k=60) | 決定 | bm25とcosineはスケールが違うので、weighted scoreにすると調整が必要になる。RRFは順位だけで統合できる。 |
| ツール管理 | mise(`mise.toml`でNode / Rustを固定し、`mise run dev` / `mise run test`を提供する) | 決定 | Vite 8はNode 20.19以上が必要。パッケージマネージャはnpm。 |

## 抽象化の方針(旧要件 §18への回答)

旧要件 §18が挙げる6つのinterfaceのうち、**今traitにするのは0個**。

- `ArticleFetcher` / `ContentExtractor` / `ArticleRepository`: 現時点で実装は1つだけ。モジュール境界(`fetch.rs` / `extract.rs` / `store.rs`)で十分で、関数シグネチャはすでに差し替えやすい形になっている。
- `LLMProvider`: 翻訳スライスでtraitにした(`llm.rs`)。
- `SearchIndex` / `EmbeddingProvider`: semantic searchスライスで導入する。

旧要件 §18の「交換可能性が実際に必要な境界だけ抽象化する」を、「2つ目の実装が現れた時点で抽象化する」と解釈した。
