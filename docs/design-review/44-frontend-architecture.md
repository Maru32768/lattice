# 44. フロントエンドの再設計(2026-12-08、暫定)

状態: **暫定**。裁定済みの設計で、スライス0から順に実装を進める。

Reactコンポーネント、スタイル、設計一般のベストプラクティスを調べ、フロントエンド(`src/`、約4万行)の設計を白紙から考え直した。全面的な書き直しはしない。欠けている3つの層(バックエンドのデータのキャッシュ、ワークスペースの状態のストア、コマンドの登録簿)を足し、古い経路を消していく。約920件のe2eが今の挙動を固定しているので、スライスごとにe2eを通したまま着地させる。

- 行番号は`6e240401`の時点のもの。
- 批判に渡した下書きと、2本の批判の全文は`docs/review-2026-12-frontend-redesign/`にある。D1〜D8とU1〜U8は、その下書きの番号。
- 数字は監査用スクリプトの集計で、自分で確かめた範囲は｢確かめていないこと｣に書いた。

## 決まったこと

- **TanStack Query v5を依存に足す**(決定)。自前で書くと、手書きのキャッシュ(付箋、メモ、パッド)に4つ目が増える。
- **独立した設計批判は1回で打ち切る**(決定)。Codex AstraとGemini Carbonが1回ずつ批判した。意見が割れた点は、コードで決着させるか、下の裁定で決めた。2回目は回さない。
- **スタイルの閉じ込め方にCSS Modulesを採る**(決定)。クラス名は`[name]_[local]`に固定する。スマホのページは17.4より前のiOSでも動かすので(`e2e/mobile.spec.ts:2416`)共有するCSSに`@scope`を使えず、`@scope`では詳細度が近さより先に効くため外側の文脈のセレクタによる上書きを仕組みで防げない。CSS Modulesなら親は子のクラス名を書けず、名前を読める形に固定すればe2eのロケータ(約200種類)も部品を移すたびに機械的に置換できる。
- **ワークスペースのストアにZustand v5を採る**(決定)。配列を作って返すセレクタの比較と、レイアウトの保存･閉じたタブのwebviewを閉じる処理をReactのeffectでなくストアの購読に置く仕組み(セレクタつきの購読)を備える。
- **この設計とスライス表で着手する**(決定)。スライス表は承認済みとして使い、スライス0からworktreeで順に着地させる。
- **変更の記述は`Mutated<T>`エンベロープと`data-changed`イベントで共有する**(決定、D2･スライス1a)。変更コマンドの戻り値を`Mutated<T> = { value: T, change: ChangeEnvelope }`にし、`ChangeEnvelope = { token: SyncToken, changes: DataChange[] }`をコマンド応答とブロードキャストイベント(`data-changed`)の両方で共有する。フロントエンドはどちらから来ても同じ1つの冪等な`ChangeCoordinator.applyChange`で適用し、自分の変更は応答で即座に反映して同一`SyncToken`のイベントを重複排除する(イベントが応答より先に届いて間引き待ちになっていた場合は、応答で即座に昇格して1回だけ読む)。第三者ページから呼ばれる`overlay_*`コマンド(`overlay_vocab`)は信頼境界(D6)のため内部トークンを返さず`VocabAdded`のままにし、アプリ側ウィンドウへは`data-changed`イベントのみで届ける。`SyncToken`はSQLiteの`PRAGMA data_version`とプロセス内の単調連番`seq`の組とし、イベント欠落や別プロセス(`lattice-cli`)の書き込みは`data_version`変化の検知と前面復帰時の`sync_token`照合で回復する。
- **TanStack Query v5とReact Compiler 1.0、StrictModeは規約つきで併用する**(決定、スライス1a)。既存の`scripts/react-compiler.ts`の検査をそのまま維持でき、`useQuery`･`useMutation`･`QueryClientProvider`を使う`VocabView`･`Reader`･`DataProvider`を含め全関数が0スキップでコンパイルされる。React Compiler 1.0では、(1)`const { data = [] } = useQuery(...)`や`const { data: x = [] } = useQuery(...)`のように既定値つきのオブジェクト分割代入(`AssignmentPattern`)が`BuildHIR::lowerAssignment`でスキップされるため、`const query = useQuery(...); const x = query.data ?? EMPTY;`の形(参照安定なモジュール定数フォールバック)を規約とし、(2)`useMutation(...)`の戻り値オブジェクト自体は毎レンダー新しく作られるため、メモ化を保てるよう`const { mutate: runX } = useMutation(...)`で参照安定な`mutate`をトップレベルで取り出す。StrictModeのmount→unmount→remountに対しては、`QueryClient`と`ChangeCoordinator`をウィンドウごとに1つ保ち、`DataProvider`のeffect内で`data-changed`購読(失敗時はバックオフ付き再試行)と`QueryCache`購読の開始･解除･再購読(`attach`/`detach`および`cancelled`フラグ)を行う。初回取得を購読成立まで待たせる処理は`src/queries/gate.ts`に閉じ、プロバイダの状態更新でアプリ全体を再描画しない。

## 未決事項

### 実装の中で決めるもの

- **送信中の対話タブを別のウィンドウへ移すときの扱い。** 移動後も照会できる操作IDを用意するか、送信が終わるまで移動を保留する。スライス2で決める。
- **｢画面にある記事｣(`setArticlesOnScreen`)の定義。** 今はズームで隠れたペインの先頭タブも含む。スライス3で決める。
- **既読とお気に入りを楽観的に更新するか。** 確定した応答での反映から始め、測った待ち時間が目立てば足す。
- **ライブラリ全件をフロントエンドで絞り込む形をいつやめるか(U1)。** 今は続ける。D2の｢読み込みの量｣を参照。

## 現状の診断

| 領域 | 分かったこと |
|---|---|
| データ | `useEffect`での読み込みの手書きが37か所、保存用の`run`/`act`が18個、古い応答を捨てる連番カウンタが10個、握りつぶす`.catch(() => {})`が68個。`article-changed`のたびに、全ウィンドウがライブラリ全件を含む8つの読み取りをやり直す(`src/app/useLibrary.ts`、500msに間引く)。`set_read`や`set_favorite`などはイベントを出さず、`src/app/App.tsx:615`の`act`が変更のたびに全部を読み直して補う。フィードは`useLibrary`と`FeedsView`が別々に持ち、互いの変更で読み直し合う(`src/feeds/FeedsView.tsx:162-176,212`) |
| 状態 | `App.tsx`は1909行の1コンポーネントで、ほぼすべての状態と操作を持つ。propsは`ListPane`が36個、`SearchPane`が25個、`Reader`が23個と17メンバーの`DocActions`。手書きの購読ストアが約14個(`useSyncExternalStore`は23か所)、設定の持ち方が3通り。タブごとの状態は、コンポーネントの外のMapに逃がしてある(`sidePanel.ts`の`companions`、`ChatPane`の`keptByTab`) |
| 命令 | ｢このタブの要約を開け｣のような依頼を、連番のpropsで渡している(8種類)。その連番をイベントに戻すためだけのeffectが11個ある |
| スタイル | クラス616個がすべてグローバル。セレクタの53%が結合子を使い、79個が文脈から部品を上書きする(`.input`は16種類の親の下で変わる)。トークンは色だけで、文字サイズ24種類、角丸15種類、z-index 10種類が生の数値。ダークの配色は2回書いてある(`src/theme.css`)。PCのCSSは7ファイル1257行で、フォーマッタとlintの対象外。pdfviewにダークが無く、overlayのアクセント色が本体と違う |
| 部品 | `src/ui`にButton、Tabs、汎用のDialogが無い。生の`<button>`が258個、手書きのタブ列が3つ、手書きのダイアログが2つ |
| 境界 | `app`と`layout`、`app`と`reader`、`app`と`settings`、`reader`と`library`が互いをimportする。汎用のはずの`src/layout/layout.ts`が機能側の型をimportする(4〜8行目) |
| テスト | 単体テスト52ファイルの対象は、ほぼ純粋なモジュール(DOMやstorageを使うものが少しある)。コンポーネントの中のロジック(読了の判定、変更後の読み直し)には、Playwrightからしか届かない |

今の形のまま残すもの:

- 純粋関数とテストで書かれた`layout.ts`の操作
- `src/api.ts`とts-rsの型、コマンドの網羅を確かめるテスト
- i18nと、バックエンドのエラーコード
- React Compilerの強制と、`useEffectEvent`の使い方
- Radixを`src/ui`に閉じ込める方針
- overlayのclosed Shadow DOM
- 色のトークン
- モックバックエンド上のe2e
- ルーターを持たないこと(タブの木がルーターの役をしている)
- mobileの操作キュー(`src/mobile/client.ts`)

## D1: 状態は5種類に分け、種類ごとに置き場所を1つにする

| 種類 | 置き場所 | 置き換わるもの |
|---|---|---|
| バックエンドのデータ(確定した読み取り結果) | TanStack Queryのキャッシュ(D2) | `useLibrary`、読み込みeffect、`run`/`act`、連番カウンタ、`onChanged`系のprops |
| ワークスペース(ペインとタブの木、ドロワー、スコープと絞り込み) | 外部ストア(D3) | `App.tsx`の`useState`群、`useDocuments`の`layout` |
| 編集中のセッション(保存前の下書き、版の競合、進行中のLLM呼び出し) | 記事や机のIDをキーにしたストア(D3) | `NotePanel`、`padStore`、`useStickies`が別々に持つ仕組み |
| クライアント設定(UIが同期的に読むもの) | 1つの定義(D4) | `useSynced`、モジュールストアと`storage`リスナーの組、`as`で読む生のlocalStorage |
| その場のUI状態(入力中の文字、開閉) | そのコンポーネントの`useState` | なし |

編集中のセッションを独立させる理由: キャッシュに置くと、再取得で保存前の入力が消える。タブに置くと、同じ記事や机を2つのペインで開いたときに下書きが分かれ、版が競合する。`useState`に置くと、タブを切り替えたときに消える。画面は、キャッシュの保存値とセッションの下書きを合わせて描く。

## D2: バックエンドのデータ

### キャッシュ

- `QueryClient`はウィンドウごとに1つ。既定は`networkMode: "always"`、`staleTime: Infinity`、`gcTime: Infinity`、`retry: false`。
- クエリは`queryOptions`とキーの工場で定義する。`useXQuery`の1行ラッパーは作らない。
- キャッシュには確定した読み取り結果だけを置く。｢空｣｢未取得｣｢一度も成功していない｣｢編集中｣を区別する(保存した表示場所を捨てる判定は、該当する一覧が一度成功するまで待つ。`App.tsx:308`)。裏の再取得が失敗したら、直前の成功値を残す。

### 変更の届け方

- **変更の記述は1つ。** ｢何が変わったか｣の記述をRustで1つ作り、コマンドの応答とイベントの両方で届ける。フロントエンドは、どちらから来ても同じ1つの冪等な関数でキャッシュに反映する。応答とイベントの届く順は保証されないので、重複と逆順に耐える形にする。
- **形は`Op::effects()`に揃える。** `crates/lattice-server/src/ops.rs:350-372`に、操作ごとに変わる対象を返す網羅的な`match`がある。Tauriのコマンドも同じ形を使い、Tauri、HTTP、MCPが共通の変更処理から記述を受け取る。
- **自分の変更は成功応答で反映し、イベントはほかの経路のために使う。** ほかの経路とは、ほかのウィンドウ、ジョブ、MCP、スマホ。確定値と版を返せるもの(メモ、パッド)は、その値をキャッシュに入れる。
- **無効化の表は、変更の意味をキーにする。** コマンド名ではなく、所属の変更、翻訳設定の変更、一括の変更などに対応させる。所属の変更は、記事の行、グループの件数、机の件数に効く。今のイベントのID `0`は｢複数の一覧が変わった｣の意味なので(`src-tauri/src/mobile.rs:85`)、型で表す。
- **行の差し替えは、正しく直せる場合だけ。** 削除、並べ替え、絞り込みへの出入り、件数を正しく直せないなら、一覧を読み直す。1行だけ読むRustの関数は既にある(`crates/lattice-core/src/store.rs:899`の`article_row`)。
- **楽観的な更新は、今も先に表示を変えている操作に限る。** フィードとフォルダの並べ替え、遭遇の復習ボタン。古い失敗が後の成功まで巻き戻すような、一覧全体のrollbackはしない。
- **一括の操作は部分的に成功しうる。** 複数の削除は1記事1トランザクションなので、確定した分を通知し、失敗の後も読み直す。
- **イベントの型はRustから生成する。** 変更の通知は、1つのイベント名と判別共用体のペイロードにまとめる。全ウィンドウ向けと、ウィンドウ宛て(`browser-key`など)を別の型にし、購読の関数(`listen()`と`getCurrentWindow().listen()`)を型で取り違えられないようにする。
- **契約をテストする。** 実際の書き込みと、期待する通知を突き合わせる。網羅的な`match`でも、誤って｢変更なし｣を返す例が既にある(MCPからの概念の作成、変更、追記、削除)。

### 取りこぼしの回復

- 購読が成立してから初回の取得をする。取得中に変更が届いたら、完了の後に1回読み直す。
- ウィンドウが前面に戻ったときと、トレイから戻ったときに、Rustの同期トークンを照合する。トークンは、SQLiteの`PRAGMA data_version`と、プロセス内の変更の連番の組。`lattice-cli`は別のプロセスから同じDBに書き、Tauriのイベントを出せない(`crates/lattice-cli/src/main.rs:81,145`)。`data_version`は同じ接続の自分のコミットでは変わらないので、連番と併せて使う。
- ｢最近｣(過去7日)のように時刻で変わる表示は、前面に戻ったときに計算し直す。

### 読み込みの量

- 同じキーの無効化は、300〜500msの間でまとめる。読み込み中に変更が届いたら、最後にもう1回読む。大量の取り込みの間も更新が途切れないように、末尾だけを待つdebounceにはしない。翻訳は保存したバッチごとに通知を出す。
- 一覧は、一覧を描くコンポーネントだけが読む。pop-outは、開いている記事だけを読む。今は全ウィンドウが8つを読んでいる。
- ライブラリ全件をmainで読んで絞り込む形は続ける(U1)。3237記事で一覧は約3.5MB(§32の実測)。SQLite側へ移すと、ファセットの件数のSQLが複雑になり、チップの操作ごとにIPCを待つ。検索は表示対象の全記事のIDを渡すので(`src/app/useSearch.ts:28`)、1ページ分のIDに替えると結果が欠ける。先に減らすのは、pop-outの読み込みと、1件の変更での全件の読み直し。`site_page`が増えたら、`everything`から分けてサイト別に読む。

### 失敗と、長い呼び出し

- 失敗の出し方は3つ。バナー(利用者が頼んだ変更の既定)、その場(フォームの中。`meta`で指定する)、黙る(頼まれていない裏の処理とウィンドウの制御。`useMutation`に載せず、`fireAndForget`のような1つのヘルパーを通す)。握りつぶしている箇所の多くは、Study Siteの自動スナップショットや`setArticlesOnScreen`など、裏の処理だった。
- `chat_ask`、`stickyAsk`、`comprehensionQuestion`などは、IPCの向こうで10〜60秒待つ。コンポーネントの素の`useMutation`に置くと、タブを切り替えて戻ったときに、進行中の表示と送った質問が消える。`mutationKey`と`useMutationState`で復元するか、編集中のセッションのストアに置く。

### mobile

mobileはTanStack Queryに載せない(U8)。端末に先に記録して順に送る操作キューと、3段の読み取り(PC、R2のスナップショット、Cache API)を持っていて、載せてもこのロジックは減らない。

## D3: ワークスペースと、編集中のセッション

### ストアの分け方

| ストア | 持つウィンドウ | 中身 |
|---|---|---|
| ペインとタブの木 | すべて | ペイン、タブ、フォーカス、ズーム |
| mainのドロワー | mainだけ | ドロワーの階層とピン、スコープ、ファセット、検索のモード、一覧のカーソル、選択中の机 |
| 編集中のセッション | すべて | 記事ごとのメモの下書きと版の競合、机ごとのパッド、記事ごとの付箋の未送信カードと進行中のLLM呼び出し |

- pop-outにはレールもドロワーも検索も無く、机の自動保存の対象でもない。検索やスコープの切り替えは、`toMain(...)`でmainに頼む作りになっている。
- 入力中の文字のように頻繁に変わるタブごとの値は、木の外に置く。木が変わるたびにlocalStorageへの保存が走り(`src/app/useDocuments.ts:30`)、mainでは800ms後にDBへも書くので、木に置くと1文字ごとに木全体を書くことになる。ウィンドウを移るときと終了時だけ、書き出す。
- MCP向けの画面の文脈(`useScreen`)、優先して翻訳する記事の通知、未読のバッジは、コンポーネントのeffectでなく、ストアとキャッシュの購読に置く。DOMの計測は、コミットの後(effect)に残す。

### ストアの合格条件

スナップショットの参照が安定していること、変更が無いときに通知しないこと、購読を解除できること、未読込のタブ(`lazy`と`Suspense fallback={null}`)を選んだときに中身が空にならないこと。外部ストアでは、`startTransition`が止めずに進むことは保証されない。

### タブの契約

- **型を3つに分ける。** 実行中のタブ、ウィンドウ間の転送用、保存用。用途ごとに往復のテストを置く。転送には、下書き、開いているパネル、Readerの表示言語を含める。DOMのノードやコールバックは含めない。今は`docOf`が記事のIDだけを渡し、`stripTab`がReaderの表示言語を落とす。
- **遷移を純粋にする。** 今の`open()`は、モジュールの変数を増やし(`layout.ts:252`の`jumps`)、時刻と乱数からキーを作る(`layout.ts:98`の`newKey`)。キーと依頼のIDは、コマンドを受け付けたときに作って遷移に渡す。机の切り替えの800msの保存待ち、切り替え前のflush、遅い応答を捨てる連番は、引き継ぐ。消してよいのは、propsを中継するための連番だけ。
- **移動は、宛先が受け取ってから送信元が手放す。** 今は先に閉じてから送る(`src/app/useWindows.ts:83-93`)。転送にIDを付け、受理は1つのIDにつき1回だけにする。新しいウィンドウのラベルは、今は各ウィンドウがlocalStorageを列挙して選ぶので、Rustでの予約に替える。ドラッグには既存の`tab_drag_held`を使える。
- **副作用は、明示的な遷移にする。** 閉じる(`browser.close`)、移す(`forgetPage`)、起動時に残す(`browser.retain`)は、意味が違う。`browser_close`はキーでwebviewを閉じるので、遅れて届いた｢閉じる｣が、移動先のページを閉じうる。webviewを手放すときは、所有するウィンドウを確かめる。レイアウトの保存は、保存する形が変わったときだけにする。
- **保存したレイアウトの検証を足す。** 正のサイズ、重複しないID、`active`と`focused`の参照の整合。

### `<Activity>`

主な手段にしない。タブはウィンドウ間を移動し、JSのヒープが別だからである。同じウィンドウの中で、エディタの履歴やスクロール位置を保ちたい非表示のタブ(子webviewを持つものを除く)には、候補になる。

## D4: クライアント設定

- 対象は、UIが同期的に読むクライアント設定に限る。範囲は、ウィンドウ、端末、DBに同期の3つ。1つの定義(キー、検証、既定値、範囲)から、読み書きのフックと、ウィンドウ間の追従を得る。
- `src/lib/prefs.ts`が持つ仕組み(起動時の3方向のマージ`planSync`、`""`の墓標、送信の直列化)は、定義の中に引き継ぐ。同じウィンドウにはメモリの購読で知らせ、ほかのウィンドウは`storage`イベントで追う(`storage`イベントは、書いたウィンドウ自身には届かない)。
- Rust側の副作用を伴う運用の設定(`llmSettings`、`translateEngine`、`mcp`、`mobileServer`、`closeToTray`など)は、D2のキャッシュに置く。
- 定義には、正本、書き込みの担当、初回の読み込み中に編集された値の扱いを持たせる。Pageの表示言語は全ウィンドウで1つで、mainだけが全ページへ送る。Readerの表示言語はタブごと。UIの表示言語は、Rust側のトレイの更新を伴う。
- 読んだ位置の共有JSON(`src/lib/places.ts`)には、ウィンドウをまたぐ排他が無い。記事とウィンドウごとのキーに分けるか、書き込みの担当を1つにする。

## D5: コマンド

- **宣言と実行を分ける。** コマンドとキーの宣言は、静的なデータの表にする。overlay、設定、パレット、キーの一覧が、いつでも読める。管理系の画面は遅延チャンクなので、実行時に登録する形だと、読み込む前のコマンドがパレットから消える。実行のハンドラは、別に登録する。
- **呼び方は`execute(id, 対象, 引数)`。** 右クリックメニューは開いた時点の対象、ツールバーは自分のタブ、キーはイベントの出どころから、対象を決める。対象を省いたときだけ、フォーカスのあるものに効く。実行の直前に、対象がまだあり、操作できることを確かめる。
- **条件はキーの状態機械で判定する。** `stepKeys`(`src/lib/keymap.ts`)に、直列化できる文脈(ドロワーの開閉、前面のタブの種別、検索中か、演習のキー保護など)を渡す。条件が偽のときに、キーを握りつぶさず次の候補へ進めるようにする。IME、Vimの挿入モード、入力欄、開いたメニュー、Study Siteのキー保護の優先は、今のまま保つ。
- **overlayには、純粋なキーの表と、許可済みのキーだけを配る。** Rustによる可視性の検査と、送信元のwebviewの識別は保つ。
- **pop-outでは、一覧と検索のコマンドをmainに委ねる。** ハンドラがウィンドウの種別を見て、`toMain(...)`に渡す。
- **連番のpropsは、3通りに分ける。**

| 種類 | 届け方 | 今の連番 |
|---|---|---|
| 開閉 | タブの状態を書き換える | `summaryRequest` |
| タブを開いてから行う依頼(スクロール、引用の挿入) | タブのレコードに一度きりの依頼を置き、表示した側が処理してから消す。再マウントやウィンドウの移動では、もう一度は起きない | `focus.seq`、設定の`ask`、`ChatPane`の`request.seq` |
| その場のDOMの操作(フォーカス、選択、選択文字列の取得、ポップオーバーの起動) | 表示中のタブが登録する、型つきのハンドルを呼ぶ。Reactの状態とeffectを通さない | `focusSeq`、`editAt`、`saveWordSeq`、`groupRequest` |

連打をまとめてよいフォーカスと、2回押せば元に戻る要約の切り替えは、区別する。

## D6: 層と依存の向き

層は、実行環境の境界で切る。上の層だけが下の層をimportする。

| 層 | 中身 | 使えるバンドル |
|---|---|---|
| 型 | ts-rsが生成した型 | すべて |
| 純粋なロジック | ReactもIPCも使わない。キーの表、ページ内の移動、混在表示の判定、読んだ位置 | すべて |
| 共有の部品 | propsだけで動くReactの部品(`ui`、記事の表示) | PC、mobile |
| IPC | Tauriのapiと、クエリの定義 | PCだけ |
| シェル | ワークスペース、コマンド、ウィンドウ | PCだけ |
| 機能 | reader、browser、library、chat、search、feeds、settingsなど | PCだけ |
| `app` | 組み立てだけ(プロバイダ、シェルの配置、タブ種別の表) | PCだけ |

- **別バンドルは独立した入口。** overlay、pdfview、mobileは、上の3層までを使う。Tauriやクエリを引き込ませない。
- **信頼境界を層の規則にする。** 境界は4つある。本体のUI、第三者のページに入れるoverlay(`overlay_*`のコマンドだけ)、信頼できないPDFを描く別originのpdfview、HTTPで配るmobile。登録した語彙と概念を、overlayに渡さない。混在表示の判定は、語彙を使わない基底(overlay、Reader、mobileが共有)と、語彙を使う包み(Reader、mobileが共有)の2段に分ける。
- **機能間のimportは、許可表に書いた一方向だけ。** §30〜§43の画面の統合で、機能の合成が多く生じている。`knowledge`は`vocab`を含み、`library`は`feeds`と`workbench`と`reader`を使い、`settings`は多くの機能の設定画面を含む。`browser`が`reader`から使う右コンパニオンの一式(`CompanionPanel`、`NotePanel`、`StickyDeck`、`useStickies`、`LearnPane`、`useReadingPlace`)は、両方が使う別のモジュールに出す。
- **タブ種別は、閉じた共用体のまま。** シェルに、機能側の型をimportしない`Tab`の共用体と、その直列化を置く。`app`が`satisfies { [K in Tab["kind"]]: … }`の静的な表で、全種別の描画を束ねる。描画は遅延ロードのままにし、保存形式のデコーダは起動時に使えるようにする。
- **境界はテストで強制する。** `src/boundaries.test.ts`(`node:test`)が、相対パスを解決して、層の向きと、別バンドルの禁止された依存を検査する。`src/i18n/literals.test.ts`と同じ形。IPCのファイルを移すときは、`e2e/commands.test.ts`が読む入力も同じ差分で移す。

## D7: コンポーネント

- **`src/ui`に足す部品:** Button(`type="button"`が既定)、IconButton、Tabs、Dialog、Field、SegmentedControl(`.seg`)、Switch(`.tg`)、浮く要素の共通の土台。Dialogは、今フォーカスを閉じ込めていないパレットとキーの一覧の土台も兼ねる。
- **浮く要素は、子webviewを隠す処理を必ず通す。** アプリ内ブラウザの子webviewはDOMの上に描かれ、top layerでもその上には描けない。`src/ui/Popover.tsx`のcoverは、登録した時点と、下のwebviewが隠れた時点を区別している。この順序を受入条件に含める。
- **Radixは保つ。** ネイティブの`popover`、`<dialog>`、アンカーポジショニングには替えない。
- **propsの方針は、置き場所で変える。** PCの機能のコンテナは、IDを受け取って中でクエリを読み、操作はコマンドで呼ぶ。共有の部品は、データとコールバックをpropsで受ける。こうしないと、mobileに持ち込めない。
- **effectは、外部システムとの同期(購読、DOM)だけに使う。**
- **大きいコンポーネントを分ける。** `Reader.tsx`(1516行)は、ツールバー、遭遇のハイライトと選択バー、本文のブロックの描画に分ける。ほかの対象は、`StickyColumn`、`FeedsView`、`ListPane`、`Palette`、`BrowserView`、`ListDrawer`。DOMを直接扱う部分(付箋の配置、ハイライト、webviewの矩形の同期)は、`src/docnav/controller.ts`と同じ形でReactの外に出す。判断のロジック(読了の判定、反転のシグナル)は純粋関数にして単体テストを書き、mobileと共有する。

## D8: スタイル

- **素のCSSのままにする。** 密度の高い独自のデザインで、色のトークンが既に通っているので、TailwindやCSS-in-JSに替える利点が小さい。
- **レイヤーの順は`reset, tokens, base, ui, features, utilities, overrides`。** `.muted`や`.error-text`のような1クラスの上書きは、機能の後の`utilities`に置く。`!important`はレイヤーの順が逆になるので、`reset`と`base`では、動きを減らす設定と`:disabled`に限る。
- **既存のCSSは、順序を保って1つのレイヤーに包んでから、部品ごとに移す。** レイヤーの外の規則は、レイヤーの中の規則に必ず勝つ。1ファイルずつ入れると、途中で優先順位が変わる。包む差分では、セレクタも値も変えない。CodeMirrorは実行時にレイヤーの外へスタイルを足すので、その上書き(`src/app/App.css:533-549`)はレイヤーの外に残すか、`EditorView.theme()`に移す。
- **トークン:** 色は、意味と部品の2段。テーマの色は表面ごとの固有色で、素の値の段を足すと1対1の中継が増えるだけになる。間隔、コントロールの高さ、角丸、文字サイズ、z-index、時間は、段階の値をトークンにする。
- **テーマ:** 設定値は`system`、`paper`、`white`、`sepia`、`dark`の5つ。OSへの追従をJSで解決し、`data-theme`を常に付けて、ダークの配色の重複を消す。初回の描画の前に付ける。テーマごとに`color-scheme`を明示する。`light-dark()`は使わない(17.4より前のiOSで動かない)。
- **状態は、意味ごとの属性で書く。** `.on`は場所によって意味が違う。切り替えは`aria-pressed`、タブは`aria-selected`、現在地は`aria-current`、｢メモか付箋がある｣の印(`.qz-btn.on`)は`data-marked`、読み込み中は`data-loading`。e2eの`.on`の検査は、同じスライスで直す。
- **動的に作るクラス名は、`data-*`の属性に替える。** `is-${tone}`のような連結は、クラスの検査ができない。
- **文脈からの上書きは、部品のvariantと部品のトークン(`--control-h`など)に置き換える。**
- **別バンドルとは、トークンの値だけを共有する。** 適用は行き先ごとにする。PCとmobileは`:root`。overlayは単一のスクリプトで外部のCSSを読めないので、`:host`に変えた文字列を`adoptedStyleSheets`で入れ、テーマの名前を設定で渡す。pdfviewは枠だけにテーマを効かせ、紙面は紙の色のままにする。mobileは今`theme.css`の全体を読んでいるので、トークンだけにする。
- **道具:** CSSをフォーマットとlintの対象にする。CSS Modules(クラス名`[name]_[local]`)はスライス6で部品ごとに移す。名前衝突と外からの直書きを防ぐため、`.module.css`のbasenameの一意性検査と、`:global`および生成名(`[name]_[local]`)の直書きを禁じる検査を足す。クラスの検査(未使用と未定義)は、バンドルの入口ごとに行い、CodeMirrorのクラスだけを許可表に書く。全部品をテーマごとに並べたページのスクリーンショットを比べる。OSへの追従と、forced colorsでのフォーカスの輪も見る。

## スライス

| 順 | 内容 | その差分で確かめること |
|---|---|---|
| 0 | 土台。境界のテスト、部品のカタログ(基本プリミティブ)のスクリーンショット比較、CSSの機械的な整形(1コミットにして`.git-blame-ignore-revs`に足す)、2つのウィンドウのe2eのモック | モックで、通知の遅れ、逆順、重複、欠落を別々に起こせる。既存の1ウィンドウのテストは変えない |
| 1a | 語彙を縦に通す。Rustの変更の記述、クエリ、Readerの単語の印、語彙の画面 | 古い`vocab`の配列と購読を、同じ差分で外す。overlayとジョブからの変更も届く。React Compilerとの相性 |
| 1b | フィードとフォルダ | 2つのコピーを一緒に外す |
| 1c | 記事の行、詳細、件数 | `useLibrary`は、最後の読み取りを移してから消す。既存のコンポーネントへのpropsは、クエリの結果から作ってよい |
| 1d | 設定画面の運用の設定と、失敗の3つの出し方 | - |
| 2 | タブの契約。今の`Tab`のまま、保存、転送、机の復元の型を確定する | 既存のウィンドウ、新しいウィンドウ、送信の失敗、送信中の対話、ReaderからPageへ戻る場合 |
| 3 | ストア。木を1回で移し、次にmainのドロワー、編集中のセッション、タブごとのパネルを1種類ずつ | `useState`とストアの双方向の同期は作らない。古い`useDocuments`は、ストアへのアダプタにできる |
| 4 | コマンド。1つの操作を、キー、右クリック、パレット、ツールバーから呼ぶところから始める | フォーカスの無いタブ、複数の選択、子webview。その操作の古いpropsを外してから、次の操作へ進む |
| 5 | スタイルの土台。既存のCSSを1つのレイヤーに包む、段階のトークン、ダークの重複の解消(先にカタログへ一覧行･タブ列･ドロワー･本文･付箋･ダイアログを足して基準を広げる) | スクリーンショットの差が無いこと |
| 6 | `src/ui`の部品と、機能ごとのCSS。`.on`の置き換え | DOMの構造や状態の属性を変える部品は、コマンドの移行と別の差分にする |
| 7 | 大きいコンポーネントの分解と、mobileとの共有 | - |

- 0と5はCSSとテストが中心なので、早めに入れられる。6は4と同じTSXを触るので、4の後にする。
- 最初に移す機能は、批判で意見が割れた(語彙か、一覧とフィードか)。小さく端から端まで通せる語彙にした。
- 途中で、同じデータの持ち主を2つにしない。移した機能の古い配列と購読は、同じ差分で外す。

## 調査で見つかった既存の不具合

設計とは別に直せる。どれもコードを読んで見つけたもので、画面では再現していない。

- 本文の文字サイズを最大の22pxにすると、21pxに固定された見出しより大きくなる(`src/app/App.css:441`)。見出しとキャプションを`em`にすれば、本文に追従する。
- Readerの遭遇のポップアップ(`.enc-pop`)、選択バー(`.vw-cap`)、`InfoTip`は、子webviewを隠す処理を通らない。Pageのペインに重なると、下に隠れるはず。
- `set_read`、`set_favorite`、`add_tag`、`set_relevance`は、イベントを出さない。呼んだウィンドウは読み直すが、ほかのウィンドウは古いまま残る。
- MCPからの概念の作成、変更、追記、削除は、`Op::effects()`で｢変更なし｣に分類されている(`ops.rs:352`)。
- 新しいウィンドウのラベルは、各ウィンドウがlocalStorageを列挙して選ぶ。同時に開くと、同じラベルを選びうる。

批判が挙げ、自分では確かめていないもの:

- `font-variant-ligatures: none`が`:root`にあり、英文の本文の合字も消している。本文に`text-autospace`と`overflow-wrap`が無い。
- `LearnPane`の理解度チェックは、パネルを閉じて開くと、進行中の状態を失う。
- 保存したレイアウトの検証が、サイズ`[0,0]`と重複したIDを通す。
- ドロワーのピンは、コメントではウィンドウごとだが、全ウィンドウで1つのlocalStorageのキーを使う。

## 確かめていないこと

- **数字の出どころ。** 診断の数字は、監査用スクリプトの集計。2本の批判が数え直して一致したのは、`App.tsx`の行数、3つの部品のpropsの数、`DocActions`のメンバー数、`useSyncExternalStore`の数、テストのファイル数。
- **自分でコードを読んで確かめたこと。** イベントを出さないコマンド6個と`delete_articles`の対比、`lattice-cli`のDB接続と空の通知先、`Op::effects()`の形と概念の分類、mobileの旧iOSのテスト、`layout.ts`のキーの発行と`jumps`、`passTab`の順序、e2eのモックが`emit_to`を配らないこと、e2eのロケータの数(クラス指定が1410、使うクラスが約200種類)、テーマの5つの値、ダークの重複、`.qz-btn.on`の意味、cover処理を通らない3つの要素、`Reader.tsx`の行数。
- **そのまま受け取ったこと。** ｢通知を出さない変更コマンドが少なくとも84件｣などの批判の集計。oxlintに、パスを解決してimportを制限する規則が無いこと。
- **性能。** IPCの量、SQLiteの時間、イベントの頻度は測っていない。
- **Web調査。** 自分の知識より新しい事項(React 19.3の変更点、ブラウザの版番号、ライブラリの版)は、調査の報告のままで裏を取っていない。設計の骨子は、それらに依存しない。

## 採らなかったもの

- **全面的な書き直し。** e2eが固定している挙動を、スライスごとに保てなくなる。
- **イベントだけでの無効化。** 別プロセスの`lattice-cli`の書き込みが届かず、応答とイベントの順も保証されない。自分の操作の反映が、間引きに巻き込まれて遅れる。
- **タブ種別の動的な登録。** 網羅の検査が効かなくなり、起動時にまだ読み込んでいない種別のタブを復元できない。実行時に未知のタブを足す要件が出たら、考え直す。
- **`light-dark()`と、色の3段のトークン。** D8のとおり。
- **oxlintの`no-restricted-imports`での境界の強制。** importの文字列と照合する規則で、相対パスでは層を判定できない。
- **`package.json`の`imports`による別名(`#shared/*`)。** 境界のテストが相対パスを解決するので、要らない。全部のimportを書き換えることになる。
- **Base UIへの差し替え。** Radixの非公開の`onPlaced`への依存や、`ContextMenu`の回避策を消したくなったら、考え直す。
- **ネイティブの`popover`とアンカーポジショニング。** top layerでも子webviewの上には描けない。選択でアンカーの要素が差し替わっても位置を保つ`anchorPlace`の挙動を、再現できない。
- **`<Activity>`を主な手段にすること。** D3のとおり。
- **mobileをTanStack Queryに載せること。** D2のとおり。
- **スタイルの閉じ込め方としての`@scope`。** 共有CSSの旧iOS互換と、詳細度による文脈上書きを防げない点からCSS Modulesを採った。
- **自前のワークスペースストア。** 比較つきセレクタとセレクタつき購読を自前保守するよりZustand v5を採った。

## 主な出典

- [You Might Not Need an Effect](https://react.dev/learn/you-might-not-need-an-effect)
- [useSyncExternalStore](https://react.dev/reference/react/useSyncExternalStore)
- [TanStack Query: Network Mode](https://tanstack.com/query/latest/docs/framework/react/guides/network-mode)
- [TanStack Query: Important Defaults](https://tanstack.com/query/v5/docs/framework/react/guides/important-defaults)
- [Using WebSockets with React Query](https://tkdodo.eu/blog/using-web-sockets-with-react-query)
- [Tauri: Calling the Frontend from Rust](https://v2.tauri.app/develop/calling-frontend/)
- [SQLite: PRAGMA data_version](https://sqlite.org/pragma.html#pragma_data_version)
- [VS Code: when clause contexts](https://code.visualstudio.com/api/references/when-clause-contexts)
- [bulletproof-react: project structure](https://github.com/alan2207/bulletproof-react/blob/master/docs/project-structure.md)
- [MDN: @layer](https://developer.mozilla.org/en-US/docs/Web/CSS/Reference/At-rules/@layer)
- [MDN: @scope](https://developer.mozilla.org/en-US/docs/Web/CSS/Reference/At-rules/@scope)
- [CSS Cascading and Inheritance Level 6: cascade sorting](https://drafts.csswg.org/css-cascade-6/#cascade-sort)
- [Vite: CSS Modulesの設定](https://vite.dev/config/shared-options#css-modules)
