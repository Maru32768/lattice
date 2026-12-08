# フロントエンド再設計ドラフト(v1)

## 背景

Latticeは、技術記事を集めて読み、翻訳し、検索し、学ぶための、ローカルで動くWindowsデスクトップアプリ(Tauri 2、React 19.3.1、React Compiler 1.0、TypeScript 6、Vite 8)。リポジトリの`CLAUDE.md`と`docs/development.md`に構成の説明がある。フロントエンドは`src/`(約4万行)。別の監査で数えた事実は次のとおり。

- **根のコンポーネント:** `src/app/App.tsx`は1909行の1コンポーネントで、ほぼすべての状態と操作を持ち、propsで配る。propsは`ListPane`が36個、`SearchPane`が25個、`Reader`が23個と、17メンバーの`DocActions`。
- **バックエンドのデータ:** 読み込みを`useEffect`で手書きしている箇所が37、保存用の`run`/`act`ラッパーが18、古い応答を捨てる連番カウンタが10、`.catch(() => {})`が68。`src/app/useLibrary.ts`は`article-changed`のたびに(500msに間引いて)8つの一覧を読み直す。その1つは`listArticles({kind:"everything"})`でライブラリ全件。これは全ウィンドウで動く。`set_read`、`set_favorite`、`add_tag`、`set_relevance`、`vocab_delete`などはイベントを出さず、`App.tsx:615`の`act`が変更のたびに全部を読み直して補う。フィードは`useLibrary`と`FeedsView`が別々に持つ(`src/feeds/FeedsView.tsx:162-176,212`)。
- **状態:** 手書きの購読ストアが約14個(`useSyncExternalStore`は23か所)。設定の持ち方が3通りある(`src/lib/prefs.ts`の`useSynced`、モジュールストアと`storage`リスナーの組、表示言語の独自経路)。`as`で読む生のlocalStorageもある。タブごとの状態をモジュールのMapに置いている(`src/reader/sidePanel.ts:15`の`companions`、`ChatPane`の`keptByTab`)。
- **命令:** ｢このタブの要約を開け｣のような依頼を連番のpropsで渡す(`groupRequest`、`summaryRequest`、`saveWordSeq`、`focusSeq`、`request.seq`、`editAt`、`focus.seq`、`asked`/`onAsked`)。その連番をイベントに戻すためだけのeffectが11個ある。
- **スタイル:** 手書きのグローバルCSSが8ファイル1456行(1146ルール)、クラスは616個。セレクタの53%が結合子を使い、79個が文脈から部品を上書きする。トークンは色だけで(`src/theme.css`)、ダークの配色は2回書いてある。文字サイズ24種類、角丸15種類、z-index 10種類が生の数値。CSSはPrettierの対象外でlintも無い。pdfview(`src-tauri/src/pdfview.html`)とoverlay(`src/overlay/index.ts`)は色を写して持ち、pdfviewにはダークが無い。
- **部品:** `src/ui`にButton、Tabs、汎用のDialogが無い。Radix(`radix-ui`)は`src/ui`の中だけで使う。アプリ内ブラウザの子webviewはDOMの上に描かれるので、オーバーレイは`src/ui/Popover.tsx`のcover登録を通して子webviewを隠す。
- **境界:** `app`と`layout`、`app`と`reader`、`app`と`settings`、`reader`と`library`が互いをimportする。`src/layout/layout.ts:4-8`が機能側の型をimportする。
- **テスト:** `node:test`の単体テストが52ファイルで、対象は純粋なモジュールだけ。Playwrightのe2eが59ファイル約920件で、モックのIPC(`e2e/mock.ts`)の上で動く。e2eのロケータは、クラス指定が約1410、`getByRole`などが約2966。

## 制約

- UIはWebView2(Chromium)だけで動く。
- すべてのコンポーネントをReact Compilerがコンパイルすることを、lintで強制している(`scripts/react-compiler.ts`)。try/finallyなど、コンパイラが飛ばす構文は使えない。
- pop-outウィンドウは、同じバンドルを別のwebviewで動かす(JSのヒープは別)。タブはウィンドウ間を移動する。
- 別バンドルが3つある。overlay(第三者のページに注入する。closed Shadow DOM)、pdfview、mobile(スマホ向けのページ。HTTP越しで、独自の`src/mobile/client.ts`とオフラインの操作キューを持つ)。
- 記事の本文は未信頼で、テキストとしてだけ描画する(`dangerouslySetInnerHTML`は禁止)。
- UIの文言は`src/i18n`のカタログに置き、バックエンドのエラーはコードで届く。
- 後方互換は要らない(形式の変わった設定は捨ててよい)。DBのマイグレーションは追記だけ。
- 開発者は1人。全面的な書き直しはせず、スライスごとにe2eを通したまま着地させる。
- 決定済み: TanStack Query v5を依存に足す。

## 設計

### D1 状態を4種類に分け、種類ごとに置き場所を1つにする

| 種類 | 置き場所 |
|---|---|
| バックエンドのデータ(記事、フィード、グループ、設定、ジョブ、語彙など) | TanStack Queryのキャッシュ(D2) |
| ワークスペース(ペインとタブの木、スコープと絞り込み、ドロワー、タブごとの状態) | ウィンドウごとに1つの外部ストア(D3) |
| 設定(端末ごとのものと、DBに同期するもの) | 1つの定義(D4) |
| その場のUI状態(入力中の文字、開閉) | そのコンポーネントの`useState` |

### D2 バックエンドのデータ

- ウィンドウごとに`QueryClient`を1つ持つ。既定は`networkMode: "always"`、`staleTime: Infinity`、`retry: false`、フォーカス時の再取得なし。
- クエリは`queryOptions`とキーの工場で定義する。`useXQuery`の1行ラッパーは作らない。
- 再取得のきっかけは、バックエンドのイベントだけにする。変更するコマンドはすべて、変えた対象の種類とIDをイベントで知らせる。フロントエンドは1つの対応表(`ipc/invalidation.ts`)で、イベントをクエリキーに結びつける。画面側から`refresh()`を呼ばず、`onChanged`のpropsを無くす。
- 記事1件の変更では、その行だけを読み直してキャッシュに差し込み、全件の再読込を避ける(任意の最適化)。
- イベントのペイロードの型は、コマンドの型と同じくRustから生成する。イベント名も1か所で定義する。
- 変更は`useMutation`で呼び、失敗は既定で1つの経路(バナー)に出す。握りつぶす`.catch(() => {})`を無くす。
- 選択肢: (a) イベントだけで無効化する(この案)。(b) 変更の成功時に呼んだ側が無効化し、イベントは他のウィンドウのためだけに使う。(c) 変更コマンドが、変えた実体を返す。

### D3 ワークスペースのストア

- 依存を足さず、`useSyncExternalStore`の上に15行ほどの`createStore`を書く。今ある手書きの購読ストア約14個も、同じものに寄せる。
- 遷移は、今の`src/layout/layout.ts`と同じ純粋関数で書き、単体テストをする。コンポーネントはセレクタで必要な部分だけを読む。
- 今`App.tsx`の`useState`にあるもの(スコープ、絞り込み、ドロワー、開いているダイアログ、カーソル)と、`useDocuments.ts`の`layout`をここへ移す。
- タブごとの状態(開いているパネル、対話の下書き、表示言語、フォーカス先)は、タブのレコードに置く。タブはウィンドウ間を移動するので、非表示のタブをReactの状態ごと保つ`<Activity>`は主な手段にしない。
- 選択肢: Zustand v5、自前の`createStore`(この案)、`useReducer`とContext。

### D4 設定

- 1つの定義(キー、検証、既定値、範囲: ウィンドウ、端末、DBに同期)から、読み書きのフックと、ウィンドウ間の追従を得る。
- `useSynced`、モジュールストアと`storage`リスナーの組、表示言語の独自経路、`as`で読む生のlocalStorageを、これに寄せる。

### D5 コマンドの登録簿

- 今の`ACTIONS`表(`src/lib/keymap.ts`)を土台に、各機能が`{ id, 実行できる条件, 実行 }`を登録する。条件は、ワークスペースのストアから作る文脈(フォーカスのあるペイン、タブの種別など)で決まる。
- キー、パレット、右クリックメニュー、ツールバーは、どれもコマンドのIDを呼ぶだけにする。`App.tsx`の`ActionHandlers`、`DocActions`、`PaletteActions`を無くす。
- ｢パネルを開け｣という依頼は、タブの状態を書き換えるコマンドにする。これで連番のpropsが要らなくなる。

### D6 層と依存の向き

```
app       組み立てだけ(プロバイダ、シェルの配置、タブ種別の登録)
features  reader / browser / library / chat / search / feeds / settings / vocab / knowledge / jobs / import / workbench
shell     workspace(タブの木のストア) / commands / windows
shared    ui / ipc(api、bindings、イベント、クエリ定義) / article / lib / i18n
```

- importは上から下へだけ許し、機能同士はimportしない。
- readerとbrowserとmobileが共有する記事の表示部品(`BlockView`、混在表示、記事のツールバー)は、`article`に出す。
- タブの種別は各機能が登録し(種別、タイトル、アイコン、描画)、`layout.ts`から機能側の型への依存を無くす。
- 境界は、oxlintの`no-restricted-imports`をフォルダごとのoverrideで使って強制する。

### D7 コンポーネント

- `src/ui`にButton(`type="button"`が既定)、IconButton、Tabs、Dialog、Fieldを足す。DialogとPopoverには、子webviewを隠すcoverの処理を内蔵させる。
- データはIDで渡して中でクエリを読み、操作はコマンドで呼ぶ。`Reader`のpropsは`tabId`と`articleId`程度にする。
- effectは、外部システムとの同期(購読、DOM)だけに使う。
- 大きいコンポーネント(`Reader` 868行、`StickyColumn`、`ListPane`、`FeedsView`、`ChatPane`)は、DOMを直接扱う部分(付箋の配置、ハイライト)を`src/docnav/controller.ts`と同じ形でReactの外のモジュールに出す。判断のロジック(読了の判定、反転シグナル)は純粋関数にして単体テストを書き、mobileと共有する。

### D8 スタイル

- 素のCSSのままにする。TailwindとCSS-in-JSは採らない。
- `@layer reset, tokens, base, ui, features, overrides;`で、カスケードの順序を1か所に決める。
- トークンを、素の値、意味、部品の3段にする。色に加えて、間隔、コントロールの高さ、角丸、文字サイズ、z-index、時間もトークンにする。色は`light-dark()`と`color-scheme`で1回だけ書き、白とセピア(`[data-theme]`)は意味のトークンだけを差し替える。
- 部品ごとにCSSを隣に置き、`@scope`で囲む。クラス名は変えないので、e2eのクラス指定のロケータがそのまま動く。
- 状態は`aria-pressed`、`aria-selected`、`data-state`で書き、`.on`との二重管理をやめる。
- 文脈から部品を上書きするセレクタは、部品のvariantと部品トークン(`--control-h`など)に置き換える。
- overlay、pdfview、mobileも同じトークンのファイルを読む。
- CSSをフォーマットとlintの対象にする。未使用と未定義のクラスを落とすテストと、全部品を4テーマで並べたページのスクリーンショット比較を足す。
- 選択肢: `@scope`(この案)、CSS Modules(クラス名を型で検査できるが、名前がハッシュになりe2eのロケータを書き直す)、Tailwind v4。

## スライス

| 順 | スライス | 消えるもの |
|---|---|---|
| 1 | データ層(クエリキャッシュ、型つきイベント、無効化の対応表)。Rust側では、変更するコマンドすべてがイベントを出すようにする | `useLibrary`、読み込みeffect、`onChanged`、フィードの二重コピー、連番カウンタ |
| 2 | ワークスペースのストアと、タブ種別の登録 | `App.tsx`の状態とpropsの受け渡し、モジュールのMap |
| 3 | コマンドの登録簿 | 操作の束、連番のprops |
| 4 | スタイルの土台(レイヤー、トークン、`light-dark()`、lint、スクリーンショット比較) | ダークの二重定義、死んだクラス |
| 5 | `src/ui`の部品と、機能ごとのCSSの分割 | 文脈からの上書き、手書きのタブ列とダイアログ |
| 6 | 大きいコンポーネントの分解と、mobileとの共有 | 重複している反転と選択のロジック |

4は1〜3と独立で、並行して進められる。

## 未決事項

- **U1:** ライブラリ全件をフロントエンドに読んで絞り込む今の形(`listArticles({kind:"everything"})`と`src/app/useLibraryView.ts`)を続けるか、SQLite側で絞るか。
- **U2:** 取りこぼしたイベントを、どう再同期するか。
- **U3:** 自分の変更をすぐ画面に出すために、楽観的更新が要るか、イベントを待てば足りるか。
- **U4:** フォーカスなど、状態に置けない命令的な依頼の届け方。
- **U5:** 既存のCSSを`@layer`に入れると優先順位が変わりうる。安全な移行の手順。
- **U6:** Radixがportalで`body`の下に出す要素(メニュー、ポップオーバー)は、部品の根の外にある。`@scope`でどう扱うか。
- **U7:** タブ種別の登録と、判別共用体の型安全の両立。
- **U8:** mobileをTanStack Queryに載せるか(独自のオフラインキューがある)。
