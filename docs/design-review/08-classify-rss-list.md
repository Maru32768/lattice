# 8. 自動分類・RSS・一覧表示(実装済み。roadmap F5〜F8)

```
保存（save_url / ingest job）→ 自動分類が ON なら classify job
classify job → 待機中の classify job を最大 20 件まとめて claim → 1 回の LLM 呼び出し → ジャンル 1 つ + タグ最大 3 つ
feed 登録 / 30 分ごと / 起動時 / 「すべて更新」→ 未見の entry URL → ingest::enqueue_urls → ingest job（記事に feed_id を付ける）
```

| 対象 | ファイル |
|---|---|
| 分類job(prompt・batch・手動ジャンルの保護) | `crates/lattice-core/src/classify.rs` |
| RSS / Atom collector(`feed-rs`で解析、条件付きGET、poll) | `crates/lattice-core/src/feeds.rs` |
| スキーマ(`genres`・`classifications`・`feeds`・`feed_items`、`articles.genre_id / genre_source / feed_id`)、並び順 | `crates/lattice-core/src/store.rs`(migration 10, 11) |
| 一覧(一覧／フィード／ジャンルの切替、並び順) | `src/ArticleList.tsx`、`src/library/groups.ts` |
| フィード管理・ジャンル編集・設定 | `src/feeds/FeedsView.tsx`、`src/GenreField.tsx`、`src/settings/ClassifySettings.tsx` |

- **ジャンルは記事に1つ。** 既定はDatabase / Distributed Systems / Linux / Networking / Programming Languages / Security / Web / AI/ML / DevOps / Hardware / Career / Other。promptに既存のジャンル一覧を渡し、合うものがなければ新しいジャンルを作らせる。名前は大文字小文字を区別せずに照合するので、「database」はDatabaseに統合される。
- **手動の選択は上書きしない。** Readerで選ぶと`genre_source = 'manual'`になり、自動分類はジャンルを変えない(タグの追加だけ行う)。Readerの「自動分類」を押すと固定を外して分類し直す。空にすると未分類に戻る。
- **タグは追加だけ。** 分類が提案したタグ(最大3つ)を付け、ユーザーのタグは消さない。
- **batchと再試行。** 1回の呼び出しの失敗はbatchの全員に返るので、providerが拒否する記事が1つあると全員が巻き込まれ、同じbackoffでまた同じbatchになる。そこで試行のたびにbatchを半分にする(20→10→5→2→1、`jobs::batch_size`。重要度も同じ)。問題の記事と別れた記事は先に済み、最後の試行ではどの記事も1件ずつになる。
- **batch。** jobは記事単位のまま(状態・再試行・backoffは従来どおり)だが、1回の実行で待機中のclassify jobを最大20件claimして1回のCLI呼び出しで分類し、それぞれのjobを個別に完了させる。数千件のbulk importでもCLIの起動は1/20になる。入力は記事ごとにタイトル・ドメイン・要約(なければ冒頭の本文1200字)。
- **派生データとして記録する。** 結果は毎回`classifications`にprovider / model / prompt_version付きで残す。
- **自動分類の設定**(`settings.auto_classify`、既定ON)と「未分類をすべて分類」は設定画面にある。
- **RSSの初回取り込みは最新20件。** 全記事を載せるfeedを登録しても数百件を取り込まないようにする。残りは取り込み済みとして`feed_items`に記録し、以降のpollでは新しく現れたentryだけを取り込む。entryは公開日時の新しい順に並べてから数える。
- **pollはUIから独立している。** 起動時と30分ごとに全feedを順に取得する(ETag / Last-Modifiedで条件付きGET)。失敗はfeedごとに`last_error`に記録し、他のfeedは続行する。pollはURLを登録するだけで、記事の取得は既存のnetwork runnerが行う。
- **登録時にすぐ取得する。** 新しく登録したURLがfeedとして読めなければ登録しない。OPMLは`xmlUrl`属性を抜き出して1件ずつ登録する。
- **feedを削除しても記事は残す**(`feed_id`がNULLになり「手動追加」に入る)。
- **一覧の表示モード。** 「一覧」(従来どおり)、「フィード」(手動追加 → 各feed → その中でジャンル → 記事)、「ジャンル」(ジャンル → 記事、未分類は最後)。最近追加／未読／お気に入り／タグの絞り込みはそのまま効き、絞り込んだ結果をグループ化する(件数も絞り込み後)。記事は1回のqueryで取り、グループ化はクライアントで行う。開いたグループの記事だけを描画する。
- **並び順。** 追加日時(新しい順／古い順)と公開日時(新しい順。日付のない記事は最後)。`articles_published_at` indexを追加した。
- **タグの絞り込みと、タグ・グループを選ぶポップオーバー。** タグが数千件あってもすべて選べるように、対話の範囲を選ぶのと同じ一覧(`src/ui/PickList.tsx`)を使い、見えている行だけを描く。絞り込み(`src/library/FacetPopover.tsx`)は、検索語がなければ今の集合のタグを件数順に並べる。検索語があれば集合内と集合外に分け、それぞれ前方一致、部分一致の順に並べる。検索語と同じ名前の選択肢があれば、最初はそれを強調する(`src/ui/pickRows.ts`の`defaultRow`)。`Tab`で名前を補った後の`Enter`が、集合外にあっても補ったタグを選ぶため。並びは開いたときと検索語を変えたときに決め、次に決めるまで行を動かさない。選んだタグも同じ行に残り、チェックと件数だけが変わる。「すべて含む」(AND)では選ぶたびにほかのタグの件数が変わるが、並べ直すと矢印キーとEnterが指す行がずれるので、並べ直さない。タグとグループを選ぶポップオーバー(`src/library/GroupPicker.tsx`)は、開いている間に作ったものを、検索語がないときの並びの先頭に出す。作ったタグはライブラリを読み直すまで呼び出し元の一覧になく、そのままでは検索語を消したときの並びに入らないため。ポップオーバーは、選んでもアンカーに付いて動かない。開いたときに、アンカーが一緒にスクロールする中身のどこにあるかを覚え(`src/ui/Popover.tsx`の`anchorPlace`)、スクロールにはその位置のまま付いていく。窓かペインの大きさが変わったときだけ、そのときのアンカーから位置を取り直す。アンカーのチップは、選ぶと先頭に移ったり、名前が伸びて折り返したりする。Readerでは、選んだグループのチップが「＋ グループ」の前に増える。ポップオーバーがアンカーに付いて動くと、次のクリックが別の行やポップオーバーの外に当たる。開いている間は、アンカーのスクローラでブラウザのスクロールアンカリングを止める。選んで中身が増えたり折り返したりすると、ブラウザは見えている行が動かないようにスクロールし、ポップオーバーは読み手のスクロールと同じくこのスクロールにも付いていくため。

## 未実装(意図的)

feed単位の取り込み件数・間隔の設定、表示モードと並び順の保存(再起動で既定に戻る)。feedの自動検出、ジャンルの改名・統合UI、entryの日付で`published_at`を補うことは §14で実装した。
