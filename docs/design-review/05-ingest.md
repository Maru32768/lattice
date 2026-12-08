# 5. 取り込みslice(実装済み)

```
URL 入力 → normalize（tracking param 除去）→ dedup → fetch（上限・タイムアウトあり）
 → snapshot 保存 → Readability 抽出 → block 化 → SQLite（1 transaction）→ Reader
```

| 対象 | ファイル |
|---|---|
| IR | `crates/lattice-core/src/ir.rs` |
| 抽出・block分割 | `crates/lattice-core/src/extract.rs` |
| fetch | `crates/lattice-core/src/fetch.rs` |
| URL正規化 | `crates/lattice-core/src/url_norm.rs` |
| スキーマ・リポジトリ | `crates/lattice-core/src/store.rs` |
| パイプライン | `crates/lattice-core/src/ingest.rs` |
| Tauri commands・アプリ内ブラウザ | `src-tauri/src/lib.rs`、`src-tauri/src/browser.rs` |
| Reader | `src/reader/Reader.tsx` |

## Bulk import

- 貼り付けたテキストか、読み込んだファイル(URL一覧、bookmarks HTML、CSV、JSON、Markdown)からhttp(s)のURLを抜き出す(`ingest::extract_urls`)。順序は保ち、正規化したURLで重複を除く。
- 各URLをpendingの記事として登録し、`ingest` jobを投入する。jobは4本のnetwork runnerが並列に処理する(翻訳やembeddingとは別のrunner)。
- 取得や抽出に失敗したURLは記事側に記録し(一覧に「失敗」と表示)、全体の処理は止めない。取得に成功した記事にはembed jobを投入する。
- `ingest` jobは、実行時にまだ取得が必要な記事だけを取得する(`Store::needs_fetch`。取得の後にももう一度確かめる)。同じホストの記事は1件ずつなので待ちが長くなり、その間に利用者がブラウザから保存すると、後から動いたjobがサーバーの薄い本文やエラーでその内容を置き換えていた。

## Markdownの取り込み(G48)

- **入口。** インポート画面の「Markdown」タブ(サイドバーの ＋、パレットの「Markdownを取り込む」、空のライブラリのカードからも開く)。ファイル(.md / .markdown)か貼り付けたテキストを1つの記事にし、取り込んだらReaderで開く。変換は`crates/lattice-core/src/markdown.rs`(pulldown-cmark)。
- **IRへの変換。** 見出し・段落・リスト(深さ・番号付き、タスクリストは ☑ / ☐)・引用・コード(fenceの言語)・表・画像・リンク・インラインコードを、HTMLの抽出と同じblockにする。強調は平文にする。リンクはhttp(s)だけ残し、相対リンクは平文。HTMLタグ(インライン・ブロックとも)とYAML front matterは捨てる(untrusted)。タイトルは最初のH1(文書の先頭なら本文からは除く)、なければファイル名、なければ最初の行。
- **URLのない記事。** `original_url` / `normalized_url`を`local:md/<本文の sha256>`(BOM・改行コードを揃え、前後の空白を除いた本文)、`domain`を空にする。同じ本文を取り込み直すと同じ記事を返す(重複しない)。snapshotにはMarkdownの原文を`content_type = 'text/markdown'`で保存し、再抽出は原文を変換し直す(タイトルがH1でなければ今のタイトルを保つ)。`thin`にはならない(短いメモはそれで全文)。UIは`isLocal`で見分け、Pageを無効にし(tooltipで理由)、「再試行」「描画して取り込み直す」を出さず、サイト名を「ローカル」と表示する。`openPage`にlocalのURLが来たらReaderを開く(`v`・一覧からPageで開く・引用のどれでも)。
- **画像。** http(s)の画像は通常の画像jobで保存する(Refererは送らない)。相対パスの画像は、ダイアログでファイルを選んだときだけ、そのファイルのフォルダから読む。ファイルはbackendが開くダイアログで選ぶので、webviewがパスを渡すことはない(`import_markdown_file`。`tauri-plugin-dialog`はRustからだけ使い、JSの権限は付けない)。ドロップと貼り付けは`File`の中身だけを受け取る(`import_markdown`の`name`がファイル名)ので、パスがなく、相対パスの画像は読まない。Tauriのネイティブドロップならパスを取れるが、webviewにパスが渡り、貼り付けとも経路が分かれるので使わない(`dragDropEnabled: false`、`useFileDrop`、遷移を止める`guardDrops`)。パスは`file:` URLとしてフォルダにjoinし(`%20`などを解く)、フォルダの外(`../`・絶対パス)は読まない。中身がラスター画像で、画像の上限(1枚・記事あたり)に収まるものだけを`article_images`に原文の相対パスで保存する。読めなかったものと貼り付けたときの相対パス、`data:` URLの画像は代替テキストを表示する。
- **取り込んだ後。** URLの記事と同じくembed・分類jobを積み、翻訳も同じように使える。

## 論文PDFの取り込み(G31)

- **入口。** インポート画面の「PDF」タブ(パレットの「PDF(論文)を取り込む」)で、ファイルを選ぶ(`<input type="file" multiple>`)か、ドロップ・貼り付けで渡す。どれも1ファイルずつ`import_pdf_bytes`で送る(50 MBまで。JSON配列では大きくなるので、バイト列をそのままrequest bodyで送る)。複数のファイルはファイル名の順(番号は数として比べる)に1つずつ取り込み、失敗したものは名前と理由を並べて、残りの取り込みは続ける。URLは専用の入口を作らず、`fetch_resource`が`application/pdf`(または`octet-stream`で中身が`%PDF-`)の応答をPDFとして受け取る。保存・一括インポート・フィードのjobはすべて`save_url`の経路なので、arXivの`…/pdf/…`もそのまま入る(PDFの上限はHTMLの20 MBではなく50 MB)。
- **エンジンとモデル。** Google PDFium(`pdfium-render` + 同梱の`pdfium.dll`、`crates/lattice-core/src/pdf_engine.rs`)と公式`PaddlePaddle/PP-DocLayoutV3_onnx`(`ort` + `hf-hub`、`crates/lattice-core/src/pdf_layout.rs`)の2段構成。PDFiumがページ描画(レイアウト推論は`150 DPI`、図の切り出しは`200 DPI`)と、回転とCropBoxを正規化した表示座標での抽出(グリフ･フォント属性･非テキスト図形`Path`/`Image`/`Form`/`Shading`･罫線)を担う。`PP-DocLayoutV3`のONNX重み(約125MB、Apache-2.0)はGUIの初回利用時に`models/`配下のhf-hubキャッシュへ自動でダウンロードし(直接配置用の`models/pp-doclayoutv3/inference.onnx`も参照)、`lattice-cli`はオフライン専用(`pdf.modelNotDownloaded`)とする。
- **1パス組み立てと`pdf_regions`キャッシュ。** `crates/lattice-core/src/pdf_assemble.rs`が全ページの`PageData`と`LayoutRegion`から1パスでReader用の`ArticleIr`、Page表示用の`Vec<Region>`、図仕様(`Vec<FigureSpec>`)を同時生成する。`PP-DocLayoutV3`の25クラスとネイティブ読み順を使い、図領域は非テキストオブジェクトの有無を確かめて装飾見出しの誤検知を防ぎつつ、重なる図の推移マージと端のラベル吸着を行う。受理した図領域内のグリフは本文･`Region`へ漏らさず、キャプション(`FigureTitle`)を優先して残す。表は罫線グリッド(3本以上の水平罫線+縦罫線で折り返しセルを保持)と縦罫線のない表やbooktabs(空白ガター投影と、水平罫線が4本以上ある場合のバンド再分割)の双方を`BlockKind::Table`へ復元し、1列だけになった誤検出の表は段落へフォールバックする。インライン数式は`InlineFormula`領域･数式フォント･数式記号から`TextRun { math, italic, script }`を構築し、複数トークンの数式を1つの連続スパンに保つ。あわせて、段やページを跨ぐ段落の結合と文境界での分割(`split_piece_texts`)、1行だけの領域で横を優先する余白拡張(`compute_region_room`)、全4回転での`display_to_region_box`による逆変換もこのパスで行う。計算した`Vec<Region>`は取り込み･再抽出時にSQLiteテーブル`pdf_regions`(migration 53、snapshotバイト列のSHA-256キー)へ保存し、Page表示(`/layout`)や再翻訳時はキャッシュから即座に返す。
- **元のPDF。** snapshotに原本を`content_type = 'application/pdf'`で保存する。再抽出はモデルを取得済みであればネットワークを使わず原本から組み立て直す。`ArticleRow.pdf`で見分け、`thin`にせず、描画jobも積まない。Readerは｢描画して取り込み直す｣を出さず、再抽出の表示を｢PDFから｣にする。
- **Page。** 保存済みのPDFのPageは、URLから来たものもファイルから来たものも、snapshotの原本を表示する(`http://lattice-pdf.localhost/<記事id>`)。元のURLを開くとオフラインやリンク切れで見られず、抽出した版とも違うことがある。URLバーは元のURL(ファイルなら｢保存したPDF｣)を出し、｢表示中のページで取り込み直す｣は出さない。
- **図。** ラスタ画像も線や図形で描かれたベクター図も、PDFiumでページを`200 DPI`で描画し、表示座標の矩形を切り出したPNGとしてReaderへ出す。URL形式は`pdf-figure:v2:<PDFのsha256先頭16桁>/p<ページ番号>/<x0>-<y0>-<x1>-<y1>`(座標は0.1pt単位の整数)。図の保存はWebページと同じ画像job(`images::enqueue`)が行い、ワーカー内でPDFiumを1回開いて同一ページのビットマップをキャッシュしつつ切り出す(図切り出しワーカーはONNX Runtimeを読み込まない)。読めない図はそのsrcにだけ`images.unsupported`を記録し、取り込みと再抽出は失敗しない。
- **pdf.js。** WebView2のPDF viewerは中身に触れないので、原本の上で翻訳できない。pdf.js(`src/pdfview`)でページを描き、Page用のwebviewで動かす。メインUIのwebviewには全コマンドのIPCがあるので、信頼できないPDFをそこでは処理しない。読み込みの範囲を画面の近くに絞り、遠いページのcanvasは捨てる(114ページの論文でも数枚)。失うものはviewerの文書内検索・全ページの印刷。
- **目次とリンク。** 目次はPDFのしおり(`getOutline`)、なければ抽出した見出しの階層から作る。見出しは推定なので、しおりを優先する。項目もPDF内リンクも同じ`jump`で移動し、移動ごとに履歴を積む(参考文献を見て元の文に戻るため)。位置はズームで変わるので文書に対する割合で持つ。外部リンクはhttp(s)だけで、新しいタブで開く(`target=_blank`から`on_new_window`)。リンクの要素は段落の要素の下に置く。訳文は原文と別の位置に文字が来るので、訳文で隠れた段落のリンクは押せない。目次の文字はPDFのデータなのでテキストとしてだけ描く。ラベルはoverlayと同じ`overlay_config`で受け取り、viewerに新しいコマンドは足さない。
- **原本の上の翻訳。** `pdf::regions`が抽出ブロックのページと位置を返し、viewerはその位置に段落の要素を重ねる。overlayはそれを普通の段落として翻訳するので、翻訳のcache・混在の選び方・tooltipでの切り替えがそのまま使える。要素は透明で、訳文の文が1つでも出ると(`:has`)原文を隠し、要素の中の文字を見せる。原文を隠す色は、ページを描いたcanvasのうち要素の範囲でいちばん多い色にする(`paintPaper`)。元の大きさのまま数えるとページごとに約60msかかるので、縦横1/4に縮めた写しで数える。白で隠すと、書籍のコラムの網掛けに白い箱ができる。いちばん多い色が暗ければ、訳文の文字が読めなくなるので白にする。段やページや図を跨ぐブロックは位置ごとに分けて別々に翻訳する。行の切れ目で分けると「To-」と「day these changes」が別の断片になって正しく訳せないので、文は多くを含む側にまとめて渡す(`piece_texts`)。そうすると片方が空になるときは、少ない側がその文の3分の1以上を持っていれば、少ない側に渡す。文の途中で分けた断片には、保存済みのブロックの訳を出せない(`translate::saved_units`は文の単位でしか返さない)。3分の1は、viewerのいちばん小さい文字(`FIT_STEPS`)で1文字の面積が約4分の1になることから決めた。それより少ない側に渡すと、文が箱に収まらない。少ない側に渡せないときは、語の切れ目で分ける。空の要素は原文を隠せないため。分け目は次の断片の終わりより手前に置き、次の断片を空にしない。図のラベル・表のセル・軸の目盛り・数式・コードは、段の幅に届く行がなく文末の句読点もない段落として抽出されるので、原本の上には重ねない(`laid_out_text`)。重ねると図を隠してしまう。ただし、大文字で始まり、空白を除く文字の4分の3以上が英字で、ピリオドで終わらない1行は、本文より大きければ、見出しにならなかった題(書籍のコラムの題や小見出し)なので重ねる。本文と同じ大きさなら、同じ段の横にほかの行(表のセルや図のラベル)がなく、語が3つ以上あって、語か`=`で終わるときだけ重ねる。表の行は段抜きの帯の幅いっぱいに広がることがあり、その1行で表全体が本文に見えていたので、語の間より広い隙間(フォントサイズの1.8倍超。Spannerの実測で本文は最大1.5倍、表は2.1倍から)でも見分ける。隙間が2つ以上ある行か、隙間が1つで段の右端に届かない行を表の行として独立させる。隙間が1つで右端に届く行は、段落の先頭に見出しを並べた組み方なので本文のまま。Readerの本文には検索のために残す。行内の添字は行の主な文字より小さく基線からずれた文字として見分け(`line`)、`pdf::regions`の`runs`で渡し、viewerが`sub`と`sup`の要素にする。overlayはこの2つのタグをそのままLLMに送り、訳文に流し込む。ブロックの翻訳は平文なので、添字のある段落には`saved_units`で使わない。縦に重なる添字は横に並ぶ。Readerは平文のまま。原文のままの段落も、翻訳中はポインターを受けてtooltipを出す。翻訳を切っているときは下のテキスト層で選択できるよう素通しにする(overlayの`data-lattice-on`)。訳文が長いときは文字を55%まで縮める。
- **分けた段落の翻訳。** 位置ごとに分けた段落はブロックと本文が違うのでハッシュが一致せず、自動翻訳があっても全部訳し直していた(Spannerの論文で同じ段落を3〜4回)。cacheに別の行を足すと 訳し直す で古い訳が残るので、問い合わせのたびに、そのPDFの記事のブロックから段落を含むものを探し、その文の並びとちょうど重なる単位を返す(`translate::saved_units`)。モデルが文の間の空白を単位に含めないことがある(実データで3%)ので、空白は無視して比べる。文の途中で切れる部分は単位の一部を訳として切り出せないのでLLMに送る。Spannerで231個中218個が保存済みの翻訳で表示できる。
- **ページ単位の翻訳。** 全文の訳し直しは長いPDFではコストが高いので、ページの右上のボタンでそのページの段落だけを訳す。jobではなくoverlayの経路(`overlay_translate`)を使う。viewerの段落はもともとこの経路を通り、ブロックの翻訳で失う`sub`と`sup`を保ち、段落ごとの状態・tooltip・ツールバーの進み具合もそのまま使える。ブロックと本文が同じ段落は`source_hash`も同じなので、Readerにも同じ訳が出る。そのため、保存したら`article-changed`を出す。出さないと、Readerと ⋯ の「訳し直す」が開き直すまで古いままになる。jobの引数もコマンドも増やさない。ボタンの状態はページの段落の状態から決める(`pageAction`)。訳し直しは`fresh`で保存済みを飛ばすが、先に何も消さない。`cached_segments`も`get_article`も新しい行を使うので、プロバイダが失敗しても古い訳はDBに残る。失敗した段落は`failed`になって原文を出し、tooltipの再試行かボタンの「このページを翻訳」で、LLMを呼ばずに古い訳を出せる。`fresh`は保存済みPDFのページでだけ受け付ける。外部のページにcacheを飛ばさせないため。同じブロックの断片(`Region.block`が同じ)は、ほかのページにあっても一緒に送る。文は多くを含む側の断片にまとめて渡す(`piece_texts`)ので、片方だけ訳すと、次のページで終わる文が隠れたままになる。これがページの境界をはみ出す分。「訳し直す」(`translate::retranslate`)は`drop_translations`に加えて、`pdf::regions`の各段落のハッシュの行も消す。ブロックのハッシュでは消えず、Pageに古い訳が残るため。
- **記事ごとの自動翻訳のオフ。** `articles.translate_manual`。頼まれずに翻訳が始まる3か所を止める。`translate::enqueue_if_auto`(取り込み・再抽出・描画)、`translateOnPick`(Readerの「混在」「訳文」)、overlay(スクロールで見えた段落)。overlayにはページごとの`OverlayConfig.manual`で伝え、保存済みだけを表示して、残りの段落を`idle`にする。「翻訳する」「訳し直す」、パレットの翻訳は明示の依頼なので効く。オフにすると、その記事のtranslate jobの行を実行中のものも含めて消す。実行しているのはCLIかもしれず、プロセスをまたいで伝わるのはDBの行だけなので、`jobs::run_job`は`translate::run`と、1秒ごとに行の有無を見るループを`select!`で競わせる。保存済みのバッチは残り、消えた行への`finish_job`は何もしない。オンに戻しても何も積まない。
- **数式。** 訳文の中の数式(`t_abs(e)`、`tt.earliest ≤ x`)は日本語の書体に混ざると読みにくいので、原本の組み方のまま出す。`PP-DocLayoutV3`の`InlineFormula`領域、PDFiumから得た数式用フォント(`CMMI`･`CMSY`等)、数式記号から`is_math_glyph`で数式ランを判定し、`TextRun { math, italic, script }`として`Region`へ載せる。`<i>`のタグでLLMに渡すと、語順が変わってタグの並びが原文と変わり、`renderVariant`が流し込めずに文全体を平文にする。そこで数式は`math`要素にする。overlayは`math`を原子として`⟦n⟧`で送り、実物の要素を訳文に戻すので、LLMは数式の中身に触れない。`⟦n⟧`を失った訳はその文を原文のままにする(`keepsAtoms`)。消えた数式に気づけないため。tooltipでは`⟦n⟧`を数式の文字に戻す。ハッシュは`⟦n⟧`を除くので、数式のある段落はブロックの訳と一致しない。書体は`Times New Roman`で近似する。埋め込みフォントはpdf.jsが文字コードを付け替えるので、Unicodeの文字列には使えない。
- **余白への拡張。** 文を丸ごと移された段落(`piece_texts`)は箱より長くなり、周囲より小さく表示されていた(Spannerの2ページ目の最初と最後)。そういう段落は段の端にあり、外側は余白である。文書の本文の上端・下端に届く段落は`room_up`・`room_down`を持ち、viewerは縮める前に箱を余白へ広げる。印刷されたヘッダーやページ番号の手前で止める。端に届いていない段落の先には、グリフに現れない図があるかもしれないので広げない。1行だけの領域は`room_left`・`room_right`を持つ。それぞれ段の端までか、同じ行に印刷された別の文字までの幅である。viewerは上下へ広げる前に、訳文が1行に収まる分だけ箱を横へ広げる。先に横へ広げるのは、囲み記事の枠線がグリフに現れないため、上の余白へ広げると枠の先頭にある見出しの訳文が枠線を跨いでいたからである。左右の余地がほぼ等しい行は中央揃えとみなして両側へ同じだけ広げ、それ以外は左端を保って右へ広げる。訳文の白い縁取り(2px)が段の端の枠線を隠さないように、端の3px手前で止める。それでも収まらなければ、これまでどおり上下へ広げてから縮める。
- **行間。** 日本語は英語の論文に合わせた1.25だと詰まって見えるので、1.5にする。ただ一律に1.5にすると、同じ箱に収めるために文字が小さくなる(保存済みの訳で実測すると、0.8倍以下の段落がSpannerで13から37に、Memoryの論文で35から216に増える)。そこで、文字が0.9倍で収まらない段落は先に行間を1.25まで詰め、それでも収まらないときだけ文字をさらに縮める(`FIT_STEPS`)。0.8倍以下の段落は増えず、行間は平均1.43〜1.46になる。「混在」も同じ順で決める。英語の多い段落は場所を取るので、必要な段落だけ行間が詰まる。
- **overlayの問い合わせは2段階。** LLMの1回の応答は、レート制限に当たると入力36文字でも1分近くかかる。1回のバッチに翻訳のない段落(サイドバーなど)が混ざると、訳のある本文まで応答を待っていた。先に`cached_only`で保存済みだけを聞いて表示し、残りだけをLLMに送る。LLMの枠(3)を待つ間に完了した翻訳を見ずに同じ文を送り直していたので、枠を得たら保存済みを聞き直し、ページが閉じたり移動していたら送らない。裏のタブの呼び出しと表のタブの呼び出しは同じ順番で待つ。
- **配信の境界。** custom protocolは全webviewに登録され、外部のページも`lattice-pdf.localhost`へ移動できる。そこで`saved_pdf`は、`browser_open`(UIだけが呼べる)がそのタブで開いたPDFだけを返し、ほかは403にする。外部のページが`window.open`で開かせることもできない(`on_new_window`で拒否)。PDFからリンクで移った先のページは同じタブにいるが、同一オリジンポリシーで中身を読めない。Tauriはこのオリジンをlocalとして扱うので、`browser-overlay`のremoteの規則に当たらない。overlayのコマンドだけを許す`browser-pdf`を`browser-*`に足した。アプリのコマンドはcapabilityがwebviewのラベルで絞っているので渡らない。応答のCSPは同じオリジンのスクリプトとIPCだけを許す。
- **保存していないPDF。** Pageで開いた未保存のPDFのURLは、これまでどおりWebView2のPDF viewerで見る。「保存」したときoverlayはPDFの文書(`document.contentType`)には空のDOMを返し、appはサーバーからPDFを取り直す。
- **別プロセスでの隔離。** PDFの解析･描画･レイアウト推論は`pdf_worker`が`LATTICE_PDF_WORKER`を付けて同じバイナリを子プロセスとして起動して行う。Windowsのjob objectでコミット上限を2GiB(`MEMORY`)に制限し、親がワーカーの返事を待つ時間にも上限を設けて、壊れたPDFによるクラッシュや過剰なメモリ消費をそのPDFのエラー(`pdf.parseFailed`/`pdf.tooSlow`)に留める。抽出(`Extract`と`Regions`)の返事を待つ時間は、5分(`TIME`、debugビルドでは20分)に1ページにつき3秒(`PAGE_TIME`)を足した長さで、1時間(`MOST_TIME`)を超えない。ページの数に応じて延ばすのは、レイアウトの推論に16コアで1ページ約1秒、1コアで約3秒かかり、300ページの本が5分に収まらないため。推論は並列に実行しても速くならず(4つ同時に動かしても、全体で1ページにかかる時間は変わらなかった)、セッション1つで約1.2GBを使う。ページの数は、ワーカーが送る進捗から取る。1時間を上限にするのは、フィードから取り込む細工されたPDFが何十万ページを名乗っても、ワーカーが動き続けないようにするため。進捗が届かないまま1ページ分の時間(`TIME`と`PAGE_TIME`の和)が過ぎたら、残りのページの数によらずワーカーを止める(`pdf.stalled`)。あるページで進まなくなったワーカーを、全体の締め切り(最長1時間)まで待たないようにするため。ワーカーの起動失敗(`pdf.workerFailed`)やモデルの未取得･取得失敗(`pdf.modelNotDownloaded`/`pdf.modelDownloadFailed`)はPDF自体の不良ではないため、再抽出では既存の記事をそのまま残してエラーを返し、URLからの取得ではjobを失敗させて再試行できるようにする。`Figures`は画像job内で1つのワーカーセッションを再利用する。アプリと`lattice-cli`は起動直後に`pdf_worker::init`を呼ぶ。

## 運用(設定・バックアップ・ログ)

- **モデル選択。** 翻訳と要約に使うproviderとモデルを、最大3つのfallbackとして設定画面で選ぶ(§6)。`settings`テーブル(migration 8)に保存する。
- **バックアップ(旧要件 §17)。** `VACUUM INTO`で、稼働中でも整合したコピーを`app_data/backups/lattice-<unix秒>.db`に書き出す。`<名前>.part`に複製し、APIキーを消してsyncしてからrenameするので、この名前のファイルは必ず完成していてキーを含まない(途中で失敗した複製は世代に数えない)。強制終了で残った`.part`にはキーが残りうるので、次のバックアップの前に消す。重要なデータはすべてこの1ファイルに入っている。書き出しに成功したら、`lattice-<数字>.db`という名前の通常ファイルだけを対象に、新しい順に「残す世代数」(`backup.keep_generations`、既定30、設定画面で変更)を超えた分を削除する(`crates/lattice-core/src/backup.rs`)。同じフォルダにあるR2の一時ファイル(`r2-upload-*`)などには触れない。削除に失敗してもバックアップ自体は成功として返し、警告を表示する。
- **ログ(旧要件 §25 Observability)。** `tracing-subscriber`で`%LOCALAPPDATA%\Lattice\logs\lattice.YYYY-MM-DD.log`(1日1ファイル、14日分を残す。各行はローカル時刻だが、tracing-appenderはUTCの日付で切り替えて名前を付ける。ローカル時刻で切り替える設定はない)とstdoutに出力する。`tauri-plugin-log`は既定のまま40KBでローテートして古い方を消していたので、数分前のログも残らなかった。既存の`log::`は`tracing-log`経由で届き、jobの実行中は`job{id kind article}`のspanが付く(翻訳は並列に走るので、providerの失敗行がどのjobのものか分からなかった)。panic hookはjob以外のpanicもバックトレースつきで書き、UIで捕まえられなかったエラー(`error` / `unhandledrejection`)は`log_ui_error`で`ui` targetに書く。`RUST_LOG`でレベルを変えられる。開発版は`Lattice Dev\logs`、portable版は`data/logs`を使う。起動時に解決したパスをstateに保持し、設定画面も同じパスを返す。ライブラリを移動してもログは移動しない。旧識別子のログとブラウザのプロファイルはそのまま残り、新しい識別子は別のブラウザプロファイルを使う。jobの失敗はjob・記事・試行回数を記録し、`processing_jobs`にも`last_error` / `attempt_count` / 時刻が残る。
- **メモリ不足の終了。** Rustはメモリを確保できないと、標準エラーに`memory allocation of N bytes failed`と書いてabortし、panic hookを通らない。リリース版にはコンソールが無いので、コミットが尽きて落ちたとき(0xc0000409)、ログには何も残らなかった。そこで、`System`を包んだglobal allocatorが、確保に失敗したときだけ、同じフォルダの`out-of-memory.log`に1行書く(1回の起動で100行まで。`try_reserve`の失敗も書いて数えるので、それが先に100回あると、abortの行は残らない)。行はstackのバッファで組み立て、確保しない。起動のたびにpidを10進と16進で書いた行を足すので、Windows Error Reportingのイベント(`Faulting process id: 0x…`)と突き合わせられる。標準エラーそのものをファイルへ向けないのは、Tauriが誤った`__TAURI_INVOKE_KEY__`で届いたIPCを、ページが送った文字列と本物のkeyごと`eprintln!`するからで、どのページもファイルをいくらでも大きくできた。
- **リリース(G41)。** バージョンの置き場所を減らしてから同期する。2つのcrateは`[workspace.package]`を継承し、`tauri.conf.json`には書かない(Tauriは`Cargo.toml`を読む)。残る4ファイルは`scripts/version.ts`が書き換え、`npm test`とリリースworkflowが一致を確かめる。npm scriptを`version`にしないのは`npm version`のhookと衝突するため(`bump`)。updater用の成果物は署名鍵がないとビルドが失敗するので、`tauri.conf.json`では切り、鍵のsecretがあるときだけ`src-tauri/tauri.updater.conf.json`を`--config`で重ねる。依存ライセンス一覧はRustをcargo-about、npmをlockfileから読む小さなスクリプトで作り(本番依存は十数個なのでnpxのツールは足さない)、リポジトリにもcommitしてインストーラーのresourcesとzipに同梱する。
- **アップデート(G37)。** 確認とインストールはアプリのcommand(`update_info` / `update_check` / `update_install`)がRust側でpluginを呼び、pluginのJS commandの権限はどのwebviewにも付けない。公開鍵がplaceholder(`NOT_CONFIGURED`で始まる)ならcommandは通信せずにエラーを返し、UIは起動時の確認をしない。再起動に`tauri-plugin-process`は足さない(Windowsではpluginがインストーラーを起動してアプリを終了し、NSISが新しい版を起動する。それ以外は`AppHandle::restart`)。通知はタイトルバーの下の帯にする(右下のtoastはページ表示のnative webviewに隠れ、coverで隠すとページが消えるため)。`requireSignedVersion`は、今のCLIの署名が版を含むか確かめてから有効にする。
- **保存場所(G38)。** 解決は`location::resolve`(純粋関数)で、portableの目印 → 既定のフォルダの`data-location.json` → 既定、の順。DBは自分の場所を持てないので、記録は既定のフォルダ(Windowsではconfig dirと同じ)に置く。記録が壊れている・選んだフォルダが作れないときは起動を止めず既定の場所で開き、設定画面に理由を出す(空のライブラリに見えるのは、起動できないよりましと判断)。portableではWebView2のプロファイルも`data/webview`に移すため、main windowをconfigではなくsetupで作り(`create: false`)、ブラウザ・裏描画のwebviewにも同じ`data_directory`を渡す。ログ(`logging::init`)も保存場所が決まってから`start`で始める。選んだフォルダのDBを開けない(新しい版で書かれた、壊れている)ときも同じく既定の場所で開く。ロック中で開けないときだけは戻らない(すぐ解消するうえ、既定の場所には古いコピーしかないことがある)。既定の場所のDBを開けないなどsetup全体の失敗はネイティブのダイアログで原因を出して終わる(Tauriのpanicのままではコンソールのないリリース版で何も見えず、毎回無言で終わるため)。移動はbackups・exports・modelsのコピーのあと、`copy_to`(`VACUUM INTO`、バックアップと違いAPIキーを残す)を別の接続で実行する。これも`.part`を経由する。`lattice.db`があるフォルダは「Latticeのデータがある」と見なすので、途中で止まったコピーが`lattice.db`として残らないようにするため。webviewからはパスを受け取らず、Rustのダイアログで選んだフォルダをstateに保持して`set_data_dir`で使う。移動元のデータは消さない。コピー後・再起動前の書き込みは新しい場所に入らないので、UIはすぐの再起動を勧める。portable版はupdaterのインストーラーを使わない(インストーラーは別の場所に入り、データも`%APPDATA%`を使うため)。

## R2への自動バックアップ(F10)

§1の表ではCloudflareを不採用としたが、バックアップ先としてのR2だけはユーザーの要望で採用した。ローカルのSQLiteがsystem of recordである点は変わらない(R2にはgzip済みのコピーを置くだけで、読み戻しは手動)。

| 対象 | ファイル |
|---|---|
| bucket・lifecycle(Terraform) | `infra/r2/`(手順と復元方法は`infra/r2/README.md`) |
| アップロード・SigV4・設定・スケジューラ | `crates/lattice-core/src/r2.rs` |
| 世代の選択(ローカルと共通) | `crates/lattice-core/src/backup.rs` |
| Tauri commands(`r2_status` / `r2_save` / `r2_clear_secret` / `r2_backup_now`) | `src-tauri/src/lib.rs` |
| 設定画面 | `src/settings/R2BackupSection.tsx` |

- **流れ。** 専用の接続で`Store::backup_to`(`VACUUM INTO` → `secret.*`を削除)→ gzip → R2にアップロード → 一時ファイルを削除 → 古い世代を削除。コピーは別接続で取るので、数GBのDBでもアプリのstoreのlockを握らない。コピーと圧縮は`spawn_blocking`で行う。
- **アップロード。** S3互換API(`https://<account_id>.r2.cloudflarestorage.com`、path-style、region `auto`)。64 MiB以下は1回のPUT、それより大きければmultipart upload(64 MiBのpartを順に読み、ファイル全体はメモリに載せない)。失敗時はabortを試み、取り残しはlifecycle ruleが7日で破棄する。
- **SigV4は手書き。** AWS SDKは入れない。HMAC-SHA256も既存の`sha2`で数行で書いた。AWSのS3ドキュメントのテストベクタ3件で検証している。
- **object key。** `lattice/<端末名>/lattice-<UTC 時刻>.db.gz`。端末名は`COMPUTERNAME` / `HOSTNAME`から英数字だけを取る。複数台から同じbucketに置ける。時刻は固定幅の`YYYYMMDDTHHMMSSZ`なので、keyを文字列で並べると時系列順になる。
- **設定。** `settings`テーブルの`r2.*`(有効・Account ID・bucket・Access Key ID・間隔・残す世代数・最終成功時刻・最終エラー・最終の世代削除エラー)と`secret.r2_secret_access_key`。Account ID・bucket・Access Key ID・Secret・間隔・世代数はすべて設定画面から変更できる。UIにはSecretの値を返さず`has_secret`だけを返す。Secretは「削除」で消せ、消すと自動バックアップも無効にする(Secretなしでは動かないため)。Account ID(32桁hex)とbucket名はURLに入るので保存時に検証する。
- **スケジュール。** 起動時にspawnしたタスクが15分ごとに確認し、最終成功から間隔(既定24時間)が過ぎていれば実行する。時刻はDBに保存するので再起動をまたいでも続く。失敗したら1時間は再試行しない。同時に2本は走らない(手動実行と重なったらエラーを返す)。
- **フォールバック中は止める。** 選んだデータフォルダが使えず既定の場所で起動した(`Location.warning`がある)ときは、スケジューラを起動せず、手動の実行も断る。移動元に残る古いDBはR2の設定も残しており、そのまま動くと端末ごとの世代を古いデータで置き換えていく。ドライブが壊れたときは、R2が最後のコピーになる。
- **保持は世代数。** 日数で消すと、しばらくアプリを動かさなかっただけで全部消えうる(ECRのlifecycle policyの「イメージ数」と同じ考え方を採った)。R2のlifecycle ruleは経過日数でしか消せないので、アプリが消す。アップロードに成功したあと、ListObjectsV2(SigV4、`continuation-token`でページを辿る)で`lattice/<端末名>/`を一覧し、`object_key`と同じ形のkeyだけを残して文字列の降順に並べ、今回のkeyを1世代目として数えたうえで「残す世代数」(`r2.keep_generations`、既定30、最小1)を超えた分をDeleteObjectで1件ずつ消す(DeleteObjectsはContent-MD5が要るので使わない)。今回のkeyは時計がずれていても消さない。他の端末のprefixや別の名前のオブジェクトには触れない。一覧・削除に失敗してもバックアップは成功のままで、`r2.last_prune_error`に記録して設定画面に警告を出し、次回成功時に消える。XMLは要素の切り出しを手で行い、文字参照の解決だけ既存の依存(feed-rs経由で入っている`quick-xml`)の`unescape`を使う。lifecycle ruleは止まったmultipart uploadの破棄(7日)だけを残す。
- **APIキー。** アプリ用のR2アクセスキーはdashboardで作る(SecretをTerraformのstateに残さないため)。手順は`infra/r2/README.md`。

## セキュリティ境界

- **アプリUI(main webview)には記事のHTMLを一切入れない。** Readerが受け取るのはIR(JSON)だけで、Reactのtext nodeとして描画する。
- **元ページは別のchild webview(`browser`)に表示する。** これはリモートoriginなので、capability `browser-overlay`で許可しているのは`overlay_config`・`overlay_translate`・`overlay_snapshot`・`overlay_history`・`overlay_key`・`overlay_vocab`・`overlay_print`だけ(`build.rs`で全コマンドのpermissionを生成している)。ほかのコマンドはページ側から呼べないことを実機で確認した(例: `db_path not allowed on ... webview "browser"`)。app UI用のcapabilityは`webviews: ["main"]`かつlocal originに限定している。
- `overlay_translate`は、ユーザーが翻訳をONにしている間だけ、browser webviewからの呼び出しにだけ応答する。件数(24件まで)とサイズ(1断片20KBまで)にも上限がある。ページ側のscriptが呼べてしまう点は許容しており、その影響はLLMの使用量に限られる(CLIはtoolなしで実行する)。
- **LLMの出力はuntrusted HTMLとして扱う。** overlayはsanitize(許可したinlineタグ、http(s)のlink、イベントハンドラの除去)してから差し込む。
- **browser webviewはhttp(s)以外に遷移しない**(`on_navigation`)。新しいウィンドウを開くリンクは同じwebviewで開く。
- main webviewのCSPは`default-src 'self'`で、Readerはリモート画像を読み込まない(保存した画像は`data:` URLで表示する。§14)。

## 未実装(意図的)

JSで描画するページのIndex追加(今はサーバーから再取得したHTMLを抽出する)、bulk importの同一ホスト宛て並列数の制限、検索のmetadata filter、reranker、re-extractコマンド(block IDの再利用も含む)、画像の保存。
