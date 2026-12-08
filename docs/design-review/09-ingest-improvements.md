# 9. 取り込みの改善(F1・F11・同一ホスト制限・再抽出)

| 対象 | ファイル |
|---|---|
| storeを触るcommandをmain threadから外す | `src-tauri/src/lib.rs` |
| 読み込み中の表示・即時の選択状態 | `src-tauri/src/browser.rs`(`Visibility`)、`src/app/App.tsx`、`src/browser/BrowserView.tsx` |
| 描画後のDOMの保存 | `src/overlay/index.ts`(`snapshot`)、`browser.rs`(`snapshot` / `overlay_snapshot`)、`ingest::save_rendered` |
| 同一ホストの並列制限 | `Store::claim_next_job` |
| 再抽出とblock IDの再利用 | `ingest::reextract`、`store::replace_blocks`、`src/reader/Reader.tsx` |

§5「未実装(意図的)」のうち、JSで描画するページのIndex追加、bulk importの同一ホスト宛て並列数の制限、re-extractコマンド(block IDの再利用を含む)はこの節で実装した。

- **記事一覧クリックで固まる(F1)の原因。** Tauri 2では`async`でないcommandはmain(UI)threadで実行される。`list_articles`・`get_article`・`article_for_url`などは同期commandで、storeの唯一の`Mutex<Connection>`を取る。このlockはbulk importの4本のrunner(snapshotのdeflateとblockの挿入を含むtransaction)、embed runner、検索の`scan_embeddings`、`VACUUM INTO`も取るので、その間main threadが待ち、ウィンドウ全体(ページのwebviewも)が止まっていた。→ storeを触るcommandはすべて`async`か`#[tauri::command(async)]`にした(tokioのthreadでlockを待つ)。`browser_hide` / `browser_set_bounds`は順序を保つために同期のまま(どちらもstoreを触らない)。`set_claude_model`はF3の設定UIで作り直されるので、このsliceでは触っていない。
- **体感の原因(F1)。** クリックしてから新しいページの`ContentLoading`までイベントがなく、前のページが表示されたままだった。一覧の選択状態も、読み込み完了後の`article_for_url`で初めて変わっていた。→ クリックした行をその場で選択状態にする。読み込み中は、ツールバーの下に細いプログレスバーを出す(Chromeと同じく、次のページが描画されるまで前のページを出したままにする)。webviewを表示するかは`Visibility { wanted }`(UIがbrowser viewを表示しているか)で決める。
- **描画後のDOMの保存(F11)。** 「Indexに追加」は`save_page`になった。Rustがnonceを作ってbrowser webviewで`window.__lattice.snapshot(nonce)`をevalし、overlayが`document.documentElement.outerHTML`を`overlay_snapshot`で返す。訳文を表示中の文は、取得の間だけ原文に戻す(訳文が本文として保存されないように)。`overlay_snapshot`は、呼び出し元がbrowser webviewであること、未処理の要求のnonceと一致すること、サイズが20MB(`fetch::MAX_BODY`)以下であることを確認する。URLはページの申告ではなくwebviewの現在のURLを使う。5秒以内に返らなければ、従来どおりサーバーから取得する。snapshotは`content_type = 'text/html; source=webview'`で保存し、以降は通常の抽出・block化と同じ経路を通る。
  - nonceはページから読めるので秘密ではない(要求と応答の対応付けにだけ使う)。ページは自分のDOMを自由に書き換えられるので、偽のHTMLを返されても影響はそのページの保存内容に限られる。要求していない保存は受け付けない。
- **本文が短い記事の表示。** 抽出した文字数を`articles.text_length`に保存し(migration 12。既存行はblocksからbackfillする)、300文字未満を`thin`とする。一覧に「本文が短い」、Readerに案内を出し、ブラウザでは「描画後のページで保存」ボタンで保存し直せる。取得・抽出に失敗した記事も同じボタンで保存できる(botを拒否するサイトにも使える)。bulk import・RSSの記事は §13の裏描画で自動的に描画し直す。
- **同一ホストの並列制限。** `claim_next_job`は、同じ`articles.domain`のingest jobがrunningの間、そのホストのingest jobを飛ばして別ホストのjobを取る。1つのUPDATE文なのでrunner間で競合しない。ホストは正規化後のhostそのもので、`www.`の有無は別ホストとして扱う。
- **再抽出とblock IDの再利用。** `reextract_article`は最新のsnapshotから抽出し直す(ネットワークを使わず、snapshotを増やさず、canonicalによる記事の統合もしない)。`save_fetched`はblocksを全置換せず、`text_hash`が一致する旧blockのidを出現順に再利用する(重複テキストは順に対応付ける)。旧行を負のordinalに退避してから並べ替えるので、`UNIQUE (article_id, ordinal)`に衝突しない。`heading_id`は新しい並びで付け直し、使われなかった旧blockは削除する(embeddingはcascadeで消える)。再利用したblockのembeddingと検索結果はそのまま有効。見出しだけが変わったblockのembedding(見出しを前置している)は古いままになるが、本文のhashが同じなので再計算しない。
