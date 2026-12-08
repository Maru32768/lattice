# 15. フィードの自動検出・ジャンル管理・サイドバーの絞り込み

| 対象 | ファイル |
|---|---|
| 自動検出(`discover`・`feed_links`)、entryの日付 | `crates/lattice-core/src/feeds.rs` |
| `feed_items.published_at`(migration 16)、抽出時の補完 | `crates/lattice-core/src/store.rs`(`save_fetched`) |
| ジャンルの改名・統合・削除 | `crates/lattice-core/src/classify.rs`(`rename_genre` / `delete_genre`)、`src/settings/GenreSettings.tsx`(設定画面) |
| Tauri commands(`discover_feeds` / `rename_genre` / `delete_genre`) | `src-tauri/src/lib.rs` |
| 登録UI・候補の選択 | `src/feeds/FeedsView.tsx` |
| サイドバーのジャンル・フィード絞り込み | `src/app/App.tsx` |

- **自動検出。** 「登録」はまず`discover_feeds`を呼ぶ。URLそのものがfeedとして読めればそれを使う。読めなければHTMLとして`<link rel="alternate" type="application/rss+xml | atom+xml | feed+json" href>`を探す(rel・typeは大文字小文字を区別しない。hrefはリダイレクト後のURLを基準に解決し、http(s)以外と重複は捨てる)。1つもなければ同じホストの`/feed`・`/rss.xml`・`/atom.xml`・`/index.xml`を順に試し、最初に読めたものを使う。取得はすべて`fetch::client()`と`check_public`を通る(privateアドレスには行かない)。
- **候補が複数なら選ばせる。** 1件ならそのまま登録し、複数なら一覧を出して1件ずつ「登録」できる(登録したものは一覧から消える)。0件ならそう表示する。`<link>`の候補は登録時に従来どおり取得し、読めなければ登録しない。feedのURLを直接入れた場合は検出と登録で2回取得する(登録時だけなので許容した)。OPMLの読み込みはfeedのURLなので検出を通さない。
- **entryの日付で`published_at`を補う。** entryの公開日時(なければ更新日時)をUTCのISO 8601で`feed_items.published_at`に記録する。抽出で`published_at`を決めるとき、ページに日付がなければ記事のfeed(`articles.feed_id`)のentryの日付を使う(`coalesce`)。ページの日付があればそちらを優先する。feedに載る前に抽出済みで日付のない記事は、取り込み時に埋める。再抽出してもentryの日付は残る。このsliceより前に記録した`feed_items`には日付がないので、既存の記事は補わない。
- **ジャンルの改名と統合は1つの操作。** 設定画面の「ジャンル」に全ジャンルと件数を並べ、名前を書き換えて「名前を変更」する。既存のジャンル名(大文字小文字を区別しない)にすると「統合」になり、記事をそのジャンルに移して元のジャンルを消す。記事の`genre_source`はそのまま(Readerで選んだジャンルは統合先で手動のまま固定され、自動のものは自動のまま)。分類のpromptは既存のジャンル一覧を渡すので、新しい名前は次の分類から使われる。`classifications`の履歴は当時の名前のまま残す。
- **削除は記事のないジャンルだけ。** 記事のあるジャンルは統合で片付ける。初期ジャンルも削除できる。
- **サイドバーの絞り込み。** 最近追加／未読／お気に入りの隣に「ジャンル・フィード…」のselectを置き、ジャンル(記事のあるもの・未分類)かフィード(手動追加・各feed)を1つ選んで一覧を絞る(`ArticleFilter::Genre` / `Feed`)。表示モード(一覧・フィード・ジャンル)とグループの開閉はそのまま使える。グループ見出しのクリックは開閉のままにした(見出しに2つの操作を載せない)。

## 未実装(意図的)

統合の取り消し、`<link>`の候補の事前検証、`<a href>`で張られたfeedの検出、改名で消えたジャンルを選んでいる絞り込みの自動解除(一覧が空になるので選び直す)。
