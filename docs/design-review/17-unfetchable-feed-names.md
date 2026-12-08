# 17. 取得できない記事とフィードの表示名・アイコン

| 対象 | ファイル |
|---|---|
| entryのtitle・本文の保存、失敗した記事の取り直し | `crates/lattice-core/src/feeds.rs`(`parse`・`import`) |
| フィードの本文での取り込み | `crates/lattice-core/src/ingest.rs`(`store_fetch_result`・`from_feed`) |
| 取得を拒否された記事の裏描画 | `crates/lattice-core/src/render.rs`(`enqueue_if_auto`) |
| スキーマ、URLの正規化のやり直し | `crates/lattice-core/src/store.rs`(migration 18, 19)、`url_norm.rs` |
| 表示名・アイコン | `crates/lattice-core/src/feeds.rs`(`rename`・`set_icon`・`icon`)、`src/feeds/FeedsView.tsx`(`FeedEditor`)、`src/ui/Favicon.tsx` |
| 表示 | `src/reader/Reader.tsx` |

- **きっかけ。** Mediumがホストするフィード(例: `techblog.netflix.com/feeds/posts/default` → `medium.com/feed/netflix-techblog`)の記事は、ブラウザ以外の取得に403を返す(bot対策。ブラウザのuser agentのcurlでも403)。記事はすべて「取得失敗」になり、タイトルもURLのままだった。フィードにはentryのtitleと、`content:encoded`に本文のHTML全体が入っている。
- **entryの保存。** `feed_items`に`title`と`content`(deflateしたHTML)を足した(migration 18)。本文はRSSの`content:encoded`・Atomの`content`と、HTMLの`description` / `summary`のうち長い方で、タグを除いた文字数が500未満なら抜粋として保存しない。pollのたびに、取り込み済みのentryも含めてtitleと本文を上書きする(フィードが本文を載せなくなっても、保存済みの本文は残す)。migration 18はすべてのフィードのETag / Last-Modifiedを消すので、更新後の最初のpollは304にならず、以前のentryにも本文が入る。
- **フィードの本文で取り込む。** 記事の取得に失敗したとき(HTTPのエラーも通信の失敗も)と、取得したページの抽出が失敗するか300文字未満(bot判定のページなど)だったときに、その記事のentryに本文があれば、それを`<title>`付きのHTMLに包んで通常の経路(抽出・block化・画像job)に通す。ページと同じくuntrustedな入力として扱う。snapshotは`content_type = 'text/html; source=feed'`で保存し、URLは記事の元のURLのまま。タイトルはentryのtitleをそのまま使う(Readabilityは「… — Part II」をダッシュで切ってサイト名とみなす)。取得のエラーは`last_error`に残す。`ArticleRow.from_feed`(最新snapshotがフィードの本文)でReaderが「フィードの本文から取り込みました」と理由を出し、「再試行」「描画して取り込み直す」を置く。
  - 既にページから十分な本文を取れている記事(最新snapshotがフィード以外で300文字以上)は上書きしない。フィードの本文は、現在の本文より長いときだけ保存する(最新snapshotがフィードなら取り直す)。
  - `upsert_pending`は、最新snapshotがフィードの本文なら「まだ取得が必要」と返す。そのためReaderの「再試行」やURLの保存し直しは元ページを取り直す。取り直しも失敗すれば同じ本文が入り直す(block IDは変わらない)。
- **本文がなければ裏描画。** `render::enqueue_if_auto`は、取得が401・403・429・5xxで失敗した記事にもrender jobを積む(404・410と通信の失敗は積まない)。WebView2ならbot判定を通ることがある。Readerの「描画して取り込み直す」は取得に失敗した記事でも押せる。
- **タイトル。** 抽出していない記事(取得中・失敗)の`title`はentryのtitleを表示する(`ARTICLE_COLS`のcoalesce。記事の行は書き換えない)。抽出してもページにtitleがなければentryのtitleを保存する(`published_at`と同じ扱い)。
- **既に失敗した記事。** pollでentryの本文が初めて保存されたとき、そのentryの記事が取得か抽出に失敗していればingest jobを積み直す。jobは取得をやり直し、失敗すればフィードの本文を使う。本文が初めて現れたときだけなので、何度pollしても積み直すのは1回だけ。
- **URLの正規化。** Mediumはフィードのリンクに`?source=rss----<id>---4`を付けるので、`source`の値が`rss`で始まるときは正規化で落とす(他の`source`は意味を持ちうるので残す)。保存済みの`articles.normalized_url` / `canonical_url`と`feed_items.normalized_url`はmigration 18の中でRustの`normalize`で付け直す(`RENORMALIZE_AT`)。新しい形が既に使われている行は`UPDATE OR IGNORE`で元のまま残る。
- **実際のデータで確認。** ユーザーのDBの読み取り専用の複製(`VACUUM INTO`)で、migrationの後にfeed 2をpollすると、取得に失敗していた10件(id 30〜39)のingest jobが積み直され、jobはすべて403の後にフィードの本文で取り込んだ(35〜145 block、entryのtitle)。記事は増えず、2回目のpollは何も積まなかった。
- **実際のフィードで確認。** `https://medium.com/feed/netflix-techblog`は10 entryで、すべてに本文があり(HTML 12〜36 KB、抽出後10,000〜30,000文字、35〜145 block)、記事ページは403を返した(使い捨てのexampleで取得・解析・抽出した)。

- **フィードの表示名。** フィード画面の各行の「編集」で、表示名(`feeds.custom_title`、migration 19、200文字まで)を付けられる。空にするか「元に戻す」でフィード本来の名前(`feeds.title`。pollで更新され続ける)に戻る。表示名は`ARTICLE_COLS`の`feed_title`(`coalesce(custom_title, title, url)`)とフィード一覧の並び順に入るので、記事の行・Reader・グループ・スコープ名・検索の絞り込みに効く。`FeedRow`を直接表示する箇所(サイドバー、パレット、対話と検索のスコープ選択)は`groups.ts`の`feedName`を通す。
- **フィードのアイコン。** 同じ編集欄で画像ファイル(1 MBまで)を選ぶと`feeds.icon` / `icon_mime`に保存する。形式は拡張子や申告ではなく中身で決める(ラスターは記事画像と同じmagic numberの判定、SVGはUTF-8で先頭4 KBに`<svg`があるもの)。SVGはscriptを持てるが、UIは`data:` URLの`<img>`でしか表示しない(`<img>`のSVGではscriptが動かない。harnessで確認)。`feed_icon(id)` commandが`data:` URLを返し、`Favicon`は`feed`を渡されるとそれを優先して、なければサイトのfaviconを出す。サイドバー・フィード画面の表・そのフィードの記事の行・Readerのmeta行で使う。変更後は`feedIconChanged`がそのフィードのcacheだけを消す。「サイトのアイコンに戻す」で消す。
  - サイドバーのフィードの右クリックのメニューでも名前を変えられる(§23)。アイコンとフィルタはフィード画面(サイドバーの「管理」)で編集する。

## 未実装(意図的)

pollとingest jobの競合: entryの本文はjobを積んだ後に保存するので、その間にjobが走ると(数ms)本文なしで失敗する。pollのたびに「本文があるのにフィード本文を使わずに失敗した記事」を積み直すので、次のpollで回復する。そのときjobがまだ実行中でも、終わったあとにもう一度走る(`jobs::RUN_AGAIN_IF_ASKED`)。これがないと積み直しが捨てられ、フィードが304を返し続ける間は`import`を通らないので、記事は失敗のまま残る。
