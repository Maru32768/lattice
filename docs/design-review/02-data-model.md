# 2. データモデルレビュー

## 指摘と変更

1. **生HTMLのsnapshotが欠けている(重要)。** 旧要件 §1「URL切れに耐える」と`extraction_version`による再抽出を両立するには、取得したHTMLを保持しておく必要がある。→ `snapshots`テーブルを追加した。再抽出はネットワークなしで行える。
   - 規模の見積もり: 1記事あたりHTMLは100KB〜1MBなので、10^5記事では数十GBになりうる。→ migration 4でdeflate圧縮した(pure Rustのflate2。技術記事のHTMLならおおよそ1/5〜1/8になる)。それ以前の行は無圧縮(`encoding = 'identity'`)のまま読める。
2. **`extraction_status`がArticleの定義にない。** 旧要件 §6では必要とされている。→ `fetch_status`と`extraction_status`(`pending` / `ok` / `failed`)を追加した。失敗した記事も行として残し、同じURLを再保存すると再試行になる。
3. **旧要件 §2.3の線形状態遷移(DISCOVERED→…→ENRICHED)は採用しない。** 翻訳・要約・embeddingは互いに独立していて、しかもblock単位で部分的に完了する。単一のstatus列では「翻訳60%完了、要約は失敗」を表せない。→ Articleが持つのは取り込みの状態(fetch / extraction)だけにする。LLM系の進捗は`processing_jobs`と派生テーブルの有無から導く。
4. **blockにインライン構造がない。** `original_text`だけではlinkとinline code(`pg_visibility`など、技術記事で重要なもの)が失われる。→ `text`(plain text。検索・翻訳・hashの単位)と`inlines`(JSON。`text` / `code` / `link`のrun)に分けた。emphasisは今はtextに潰す。
5. **heading levelとlistの深さがない。** → `attrs` JSONに`level` / `ordered` / `depth` / `lang` / `src` / `rows`を持たせる。kindごとに列を増やさずに済む。
6. **`normalized_text`列は不要。** 正規化はFTSのtokenizerとhashの計算時に行えば足りる。列として持つと、同じ内容のデータが2つになる。
7. **`parent_heading` → `heading_id`(直前のheading blockへのFK)。** 検索結果の「Section」表示とblock jumpにそのまま使える。
8. **block IDの安定性。** `id INTEGER PRIMARY KEY`(VACUUMで変わらない)と`text_hash`を持たせる。再抽出のときは`text_hash`が一致するblockのidを再利用し、それ以外は新規にする。`translations`も`source_hash`を持つので、原文が変わったことを検出できる。ID再利用は §6で実装した(`store::replace_blocks`)。
   - 同期を入れるときは端末間でIDが衝突するため、`uid TEXT`(UUIDv7)列を追加する。今は入れない。
9. **重複判定で`content_hash`を一意キーにしない。** paywallページや「記事が見つかりません」ページは同じhashになり、別々の記事が誤って統合される。→ `normalized_url`をUNIQUEにし、取得後に`canonical_url`で統合する。`content_hash`はindexを張るだけで、参考情報として使う。統合は、canonicalが指す記事と本文の文字数の半分以上が一致し、本文が短くない(`THIN_TEXT_CHARS`以上)ときだけ行う。すべてのページがトップページをcanonicalに指定するサイトや、どのURLでも同じ文面のスタブを返すJSアプリの記事が1件に潰れるため。残る行は重複になりうるが、重複は消せても消えた記事は戻らない。統合される行に利用者が付けたタグ・お気に入り・メモ・グループは残る記事へ移す(取得に失敗した行にも付けられる)。
10. **ProcessingJobに足りないもの。** 次スライスで以下を追加する。
    - `params` JSON(target_language、prompt_version)
    - `dedup_key UNIQUE`(enqueueを冪等にするため)
    - `next_run_at`(usage limitのときのbackoff)
    - `heartbeat_at` (crash後の復旧。heartbeatが途絶えた`running`を`pending`に戻す)
    - **jobの粒度はarticle単位にする。** block単位でCLIを起動すると、1記事100プロセスになり現実的でない。結果はblock単位で保存する。
11. **FTSのtokenizer。** `unicode61`は日本語を分かち書きできない。`trigram`は日英両方で部分一致でき、`pg_visibility`のような識別子にも強い。その代わり3文字未満のクエリ(「索引」など)はLIKEにフォールバックさせる必要がある。→ `trigram`を採用した(migration 3)。原文blockと翻訳文の両方をindexする。

## 追加スキーマ(translations / processing_jobsはmigration 2で実装済み。FTSとembeddingsはmigration 3、summariesはmigration 7)

```sql
CREATE TABLE translations (
  id INTEGER PRIMARY KEY,
  block_id INTEGER NOT NULL REFERENCES blocks(id) ON DELETE CASCADE,
  target_language TEXT NOT NULL,
  text TEXT NOT NULL,
  source_hash TEXT NOT NULL,          -- blocks.text_hash at translation time
  provider TEXT NOT NULL, model TEXT, prompt_version TEXT NOT NULL,
  created_at TEXT NOT NULL
);  -- 表示時は (block_id, target_language) ごとに最新かつ source_hash が一致するものを使う

CREATE TABLE summaries (
  id INTEGER PRIMARY KEY,
  article_id INTEGER NOT NULL REFERENCES articles(id) ON DELETE CASCADE,
  type TEXT NOT NULL, text TEXT NOT NULL, source_hash TEXT NOT NULL,
  provider TEXT NOT NULL, model TEXT, prompt_version TEXT NOT NULL, created_at TEXT NOT NULL
);

CREATE TABLE processing_jobs (
  id INTEGER PRIMARY KEY,
  type TEXT NOT NULL, article_id INTEGER REFERENCES articles(id) ON DELETE CASCADE,
  params TEXT, dedup_key TEXT NOT NULL UNIQUE,
  status TEXT NOT NULL CHECK (status IN ('pending','running','succeeded','failed')),
  attempt_count INTEGER NOT NULL DEFAULT 0, last_error TEXT,
  next_run_at TEXT, locked_at TEXT,
  created_at TEXT NOT NULL, started_at TEXT, completed_at TEXT
);

CREATE VIRTUAL TABLE blocks_fts USING fts5(text, content='blocks', content_rowid='id', tokenize='trigram');
```
