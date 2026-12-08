# 3. 翻訳slice(実装済み。Mazelingo方式)

翻訳アルゴリズムと表示はMazelingo(MIT, © 2026 Yeq6X)を移植した。移植したコードのファイル冒頭に出典を記載している。

```
末端 block の inline HTML 断片（属性は除去、a[href] は残す、画像などは ⟦n⟧）
 → LLM: 断片を「読みの単位」（文。長い文も節には分けない）に分割し、単位ごとに HTML を保ったまま翻訳
 → 1:1 で照合（重複・不正・範囲外は破棄）→ 欠けた断片は 1 件ずつ再試行
 → segment_translations（本文の正規化テキストの hash をキーとするキャッシュ）
```

| 対象 | ファイル |
|---|---|
| 読みの単位での翻訳(prompt・照合・再試行) | `crates/lattice-core/src/segments.rs` |
| Provider境界(汎用のstructured JSON補完) | `crates/lattice-core/src/llm.rs` |
| Claude CLI adapter | `crates/lattice-core/src/claude.rs` |
| 記事単位の翻訳job(Reader用の事前翻訳) | `crates/lattice-core/src/translate.rs`、`jobs.rs` |
| ページoverlay | `src/overlay/`(`dom.ts`、`logic.ts`、`index.ts`) |

- **キャッシュは本文のhash 1つで共有する。** hashは`segments::source_hash`(タグを除き、⟦n⟧ を除き、空白を正規化したテキストのsha256)で、`blocks.text_hash`と一致する。ページ上のoverlayで訳した段落は、Indexに追加した記事のReaderと全文検索にそのまま使われ、記事単位の翻訳jobの結果もoverlayで使われる(実機で確認済み)。記事から独立しているので、再抽出しても訳は失われない。
- **batchの答えは自分の段落のものだけ受け取る。** 番号を取り違えた訳は全記事共通のキャッシュに入り、訳済みと見なされて二度と聞き直されない。sourceの文字と数字が元の段落と一致しない答えは個別の再試行に回す。個別の呼び出しには取り違える相手がないので、そこではそのまま受け取る(sourceを少し言い換えるモデルで1回余計にかかるだけで済む)。
- **途中で失敗しても失われない。** batchごとに保存するので、再試行で送るのは未翻訳の分だけになる。providerが全滅したbatchはjobを失敗させてbackoffする。
- **表示中の記事の専用枠(J13)。** queueはid順なので、表示を切り替えて積んだ翻訳は待機中のjobの後ろに並び、実行中のjob (Opusだと記事1つに数分)が終わるまで始まらなかった。優先度で順番を変えても実行中のjobは待つので、表示中の記事だけを扱うrunner (`jobs::run_foreground`)をLLMのrunnerの横にもう1つ置いた。各ウィンドウが各ペインの手前のタブの記事(Readerと保存済みのPage)を`set_articles_on_screen`で知らせ(ウィンドウごとに持ち、閉じたウィンドウの分は再起動まで残る)、runnerはその記事のtranslate・summarize・quizのjobを`claim_article_job`で取って実行する。classifyは記事をまたいで20件ずつまとめるのでqueueに残す。同じqueueからclaimするので二重には走らず、backoff中のjobは待つ。表示中の記事がなければ眠り、あれば1秒ごとに見る(jobを積むcommandはLLMのrunnerしか起こさないため)。providerは同じchainなので、CLIのプロセスと使用量はその分増える(総量は同じで、順番が変わるだけ)。
- **記事をまたいで並列、上限は全体で1つ(J14)。** J10の並列は記事の中だけで、batchが1〜2個の短い記事では効かず、翻訳は要約・分類と同じrunnerに並んでいた。翻訳を専用のrunnerのpool (`jobs::run_translate_worker`、8個を起動し、並列実行数の数だけが記事を取る)に移し、要約・分類などは一般のLLM runner (`OTHER_LLM_JOBS`)が待たずに処理する。記事のbatchは送る前に共有の`translate::Gate`を通り、送っている呼び出しの数を全体で並列実行数までにする(長い記事1つならbatchを並列に、短い記事が多ければ記事を並列に。上限はbatchごとに読むので、設定の変更は次のbatchから効く)。表示中の記事の専用枠(J13)はgateを通らない(並列実行数とは別の枠)。CLIの`save --run`も通らない。呼び出しごとの時間(chainの各段: provider・model・成否・入力の文字数)とbatchごとの時間(段落数・文字数・gateで待った時間)をログに出し、batchの大きさと並列実行数の調整、自動調整(AIMD)の材料にする。
- **記事のbatchは同時に送る(J10)。** 1 batch (12段落か6000文字まで)ずつ順に待つと、長い記事ほど訳し終わるまでが長かった。`translate::run`は`buffered(n)`で同時にn個まで送り、記事の順に保存する(先頭から表示に出る)。nは 設定 › 翻訳 の「並列実行数」(1〜8、既定3。jobの開始時に読む)。既定の3は測ったものではなく控えめに選んだ値で、この時点のライブラリでは記事のbatch数の中央値が4、90パーセンタイルが9だった。(この時点ではLLMのrunnerが1つで、要約・分類などのjobや別の記事とは並行しなかった。J14で変えた。)CLIのproviderは呼び出しごとにプロセスなので最大n個(1つのbatchの個別の再試行が同時に2つまで加わる。一括の呼び出しが利用上限や障害で失敗したら個別には送らず、それ以外でも1つも答えないうちに個別の呼び出しが失敗したらそのbatchを止める。providerの障害がbatchの大きさの倍数の呼び出しにならないように)、APIはrate limitに早く当たりうる。全滅したbatchがあると、次にどれかのbatchが答えるまで新しいbatchを送らず、送った分は返るのを待って保存し、最後にjobを失敗させる(返ってきた訳は課金済みなので捨てない。後ろのbatchが答えたなら原因はそのbatchの本文なので、毎回失敗する段落があっても記事の残りは訳し終える)。
- **単位は文で、節に分けない。** 以前は長い文(日本語40字・英語20語ほど)を節に分け、それでも長い単位(CJK 45字・それ以外140字超)は再分割を依頼していた。日本語と英語は節の順が違うので、節の訳が自分の原文と対応せず(「LINE Sukimani is a spot work serviceスポットワークサービスです。」)、混在で意味が通らなかった。promptで節への分割を禁じ、再分割をやめた(`segments-v3`)。既存のcacheは使い続けるので、節で分けた訳は訳し直すまで残る。
- **単位の訳をつなぐ空白。** 文の間の空白は原文の単位に含まれ、訳には含まれない。英語の訳を並べると「key.An」のように詰まるので、ラテン文字どうしの境目に空白を入れる(`segments::joined_translation`が保存する訳文テキスト、overlayは訳文の単位の後ろ)。
- **表示言語の割り当て。** blockごとに、単位数 × 割合の数を訳文にし、均等に散らす(Bresenhamと同じ間引き)。ずらす位置はページURLと本文から作るseedで決める(同じページを開き直しても同じ混在になる)。以前のseedで並べ替える方式は、同じ言語の文が5つ以上続くことがあった。
- **操作。** 300ms hoverすると吹き出しにもう一方の言語を表示し、吹き出しをクリックするとその文を反転する。Reader(抽出テキスト)でも同じ操作にした(キーボードではEnterでblock全体を切り替える)。
- **Readerも文単位で混ぜる。** Readerは以前block単位で混ぜていた(blockを記事全体に均等に散らす)。同じ記事がReaderでは英語の段落がまるごと続き、Pageでは文が交互になり、読み味が違った。`get_article`がblockごとにcacheの単位(`units`、原文と訳のplain text)を返し、Readerは原文のtextの中で各単位の位置を探して文に切り(`blockPieces`)、Pageと同じ`assignTranslated`で選ぶ(seedは記事のURL)。textが単位を含まないblock(別の文面の訳)はblock全体を1文として扱う。原文の文のinline(リンク・code)は文の範囲で切り出して描く。訳文を並べるときは、原文の文の間の空白を落とす(日本語の文の間に空白が入らないように。英語の訳の後ろは`shownTranslation`が空白を足す)。
- **翻訳状況は記事一覧とタブに出す。** 記事一覧のラベルは開いている記事のjobしか分からず、ほかの記事の翻訳は見えなかった。`translation_status`が待機中・実行中(再試行待ちを除く)のtranslate jobごとに、訳したprose blockの数と残り(訳先の言語で書かれたblockを除く。Readerの数え方と同じ)を返し、記事一覧が「翻訳中n/m」か「翻訳待ち」を出す。`article-changed`の後と10秒ごとに読み直す。Indexにないページは一覧に行がないので、overlayが`overlay_progress`で送る数をタブに出す(訳し終えたら消える)。
- **翻訳対象。** 訳先の言語ですでに書かれているproseは送らない(日本語の訳なら日本語が優勢なblock、英語の訳ならそれ以外)。code / pre / nav / header / footer、`translate="no"`は対象外(asideは記事中の囲み記事が本文なので訳す)。訳先の言語は §16を参照。
- **訳し直す(G29)。** Readerの ⋯ と、全部訳し終えたときの翻訳状況の横に「訳し直す」を置く。`translate::retranslate`が、記事のprose blockのhashと今の訳先のkeyに一致する`segment_translations`の行を消し(FTSの行はtriggerで消える)、translate jobを積み直す。jobは全blockを未翻訳として見るのでcacheを通らない。providerはchainのまま(この実行だけ別のproviderを選ぶことはしない)。訳文が50 blockを超えるときだけ確認ダイアログを出す。
  - cacheは本文1つにつき1つなので、同じ段落を持つほかの記事とページ表示も新しい訳になる(記事ごとに訳を持たせると、ページ表示や検索と共有する今の設計が崩れる)。別の訳先(英訳、専門用語モード、追加の指示)の行は消さない。
  - 訳し直しの途中で失敗すると、その記事は訳のないblockが残る(古い訳には戻らない)。jobは従来どおりbackoffして再試行し、「続きを翻訳」も使える。翻訳jobの実行中は「訳し直す」を押せない(UIの制限。CLIなど別の経路から頼まれても、jobは終わったあとにもう一度走るので、消した分が訳されないまま終わることはない)。
