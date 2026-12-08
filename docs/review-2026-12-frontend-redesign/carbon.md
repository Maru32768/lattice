# Gemini Carbonの批判

## 指摘

### 1
- タグ: [技術的制約]
- 対象: D8
- 内容: ｢overlay、pdfview、mobileも同じトークンのファイルを読む｣は3つの別バンドルすべてで破綻する。(1)`overlay`は単一IIFE(`formats: ["iife"]`)として第三者ページへ注入されるため外部CSSを読めず、`:root`トークンをホスト文書に入れると外部サイトのCSS変数と`color-scheme`を汚染する。closed Shadow DOM内では`:root`が一致せず(`:host`が必要)、さらに外部ページのCSP(`style-src`)が`<style>`要素をブロックする。(2)`pdfview`は別origin(`http://lattice-pdf.localhost/<id>`)の子webviewに`include_str!("pdfview.html")`で静的配信され、ViteのCSS出力を配信する経路も`data-theme`の同期も無い。加えてPDF描画領域(`.page`･`.region`)は`paintPaper`と黒インク前提のためダークテーマでも紙面色を維持する必要がある。(3)`mobile`は既に`src/theme.css`をimportしており、約150行のPC専用クラスまで配信しているうえ、iOS Safari等で動くためドラフトの｢UIはWebView2だけで動く｣という前提が共有CSSには成り立たない。
- 根拠: [vite.overlay.config.ts:7](../../vite.overlay.config.ts#L7)、[src/overlay/index.ts:500-509](../../src/overlay/index.ts#L500-L509)、[src/docnav/ui.ts:2-3](../../src/docnav/ui.ts#L2-L3)、[src-tauri/src/lib.rs:1716-1721](../../src-tauri/src/lib.rs#L1716-L1721)、[src-tauri/src/pdfview.html:24](../../src-tauri/src/pdfview.html#L24)、[src-tauri/src/pdfview.html:324-331](../../src-tauri/src/pdfview.html#L324-L331)、[src/mobile/main.tsx:3](../../src/mobile/main.tsx#L3)、[vite.mobile.config.ts:29](../../vite.mobile.config.ts#L29)、https://developer.mozilla.org/en-US/docs/Web/API/ShadowRoot/adoptedStyleSheets
- 提案: `tokens.css`(変数定義のみ)とPC用基底スタイルを分離する。`overlay`と`docnav/ui.ts`は`:root`を`:host`に変換した文字列(`?inline`)を`new CSSStyleSheet()`+`replaceSync()`でclosed ShadowRootの`adoptedStyleSheets`に適用し(CSPの`style-src`制限を受けない)、`OverlayConfig`で現在のテーマ名を渡す。`pdfview`は`saved_pdf`から`/assets/tokens.css`を配信してクロム(`body`･`nav`･`.page-act`)だけにテーマを効かせ、`.page`と`.region`は紙面色に固定する。`mobile`は`tokens.css`のみを読み、Safari 17.4+ Baselineの範囲に限定する。

### 2
- タグ: [技術的制約]
- 対象: D2 / U2 / スライス1
- 内容: `lattice-cli`はアプリの起動中に別OSプロセスから同じSQLite(WAL)へ直接書き込む公式手段だが、`AppHandle`を持たないためTauriイベントを一切出せない。Rust側に`PRAGMA data_version`監視もファイル監視も無い状態で`staleTime: Infinity`･フォーカス時再取得なし･イベントのみの無効化(選択肢a)にすると、CLIからの保存･既読･タグ･Concept変更が再起動までUIに反映されない。またプロセス内でも、ジョブの状態遷移(投入･実行開始･backoff･失敗)はイベントを出さず10秒ポーリングに頼っており、MCP/スマホ経由の`on_applied`も`note-changed`や`stickies-changed`を出していない。さらに純粋な選択肢(a)は、(1)`invoke`応答と`emit`の到達順が保証されず`await mutateAsync()`直後にキャッシュが古い、(2)イベント間引き(500ms)に自分のクリックが巻き込まれて反応が遅れる、(3)`e2e/mock.ts`の全変更ハンドラ(約140コマンド)にイベント発火を再現させる負担が大きい。
- 根拠: [docs/design-review.md:715](../../docs/design-review.md#L715)、[src/app/useActivity.ts:29](../../src/app/useActivity.ts#L29)、[src/app/useActivity.ts:61](../../src/app/useActivity.ts#L61)、[src-tauri/src/mcp.rs:101](../../src-tauri/src/mcp.rs#L101)、[src-tauri/src/mobile.rs:86-112](../../src-tauri/src/mobile.rs#L86-L112)、[e2e/mock.ts:1-3](../../e2e/mock.ts#L1-L3)、https://www.sqlite.org/pragma.html#pragma_data_version
- 提案: D2は選択肢(a)単独ではなく**(b)+(c)の併用**(自分の変更は`useMutation`の戻り値または`onSuccess`で即時更新･無効化し、Tauriイベントは他ウィンドウ･裏ジョブ･MCP･スマホ同期に使う)を採る。(a)単独が優位になるのはバックエンドが単一プロセスに閉じイベント順序がRPC応答と直列化される環境だけで、別プロセスCLIを持つこのアプリでは(b)+(c)が優位になる。あわせてRustに`PRAGMA data_version`(別プロセス書込をO(1)検知)とプロセス内`mutation_seq`を返す軽量コマンドを足し、ウィンドウフォーカス時とトレイ復帰時に照合する。

### 3
- タグ: [事実]
- 対象: D1 / D3
- 内容: D1の4分類(Queryキャッシュ / ウィンドウ単位のワークスペースとタブ状態 / 設定 / コンポーネント内`useState`)には、現在のアプリが持つ**エンティティ単位の未保存ドラフト･版競合バッファ･画面跨ぎの進行中LLM呼び出し**が収まらない。実コードでは、(1)`NotePanel`が`articleId`単位で未保存テキスト･基底revision･他窓との競合(`theirs`)･直列保存キュー(`queue`)を持ち、同一記事を開く複数ペイン(ReaderとPageの右コンパニオン)と付箋の`addToNote`で共有している、(2)`padStore`が`workbenchId`単位でドロワーの`DeskHeader`と`PadView`タブの双方から同じ未保存Padを共有している、(3)`useStickies`が`articleId`単位で未送信カード･折りたたみ状態･ジョブ化しない対話型LLM呼び出し(`stickyAsk`等、最大数十秒)をアンマウント越しに保持している。これらをQueryキャッシュに置くとイベント再取得で未保存入力が消え、`tabId`に置くと2ペインで同一記事/机を開いたときに分裂して版競合を起こし、`useState`に置くとタブ切替で消える。
- 根拠: [src/reader/NotePanel.tsx:14-30](../../src/reader/NotePanel.tsx#L14-L30)、[src/reader/NotePanel.tsx:67-105](../../src/reader/NotePanel.tsx#L67-L105)、[src/workbench/padStore.ts:13-37](../../src/workbench/padStore.ts#L13-L37)、[src/reader/useStickies.ts:37-40](../../src/reader/useStickies.ts#L37-L40)、[src/reader/useStickies.ts:118-146](../../src/reader/useStickies.ts#L118-L146)、[docs/design-review.md:1417](../../docs/design-review.md#L1417)、[docs/design-review.md:1423](../../docs/design-review.md#L1423)
- 提案: D1に第5の状態区分(またはD3から独立した層)として**エンティティ編集･進行中セッションストア**(`articleId`･`workbenchId`キーのウィンドウメモリ状態＋FIFO保存調停)を設ける。Queryは確定した保存済みデータのみを持ち、画面表示は`Queryの保存値 + エンティティドラフト`を合成して描く。

### 4
- タグ: [技術的制約]
- 対象: D3
- 内容: D3の｢対話の下書き等をタブのレコードに置く｣をそのまま実装すると、`layout`が変わるたびに`useDocuments`が`serialize(layout)`で`localStorage`へ同期書込し(`stripTab`は`t.draft`を直列化対象に含む)、さらにメインウィンドウでは`useWorkbench`が800msデバウンスでSQLite(`set_workbench_layout`)へ書き戻すため、1文字打つたびに木全体の直列化･ストレージI/O･`layout`購読セレクタの再評価が走る(現行コードはこれを避けるため`keptByTab`を木の外に置き、`outgoing()`で別窓へ移す瞬間だけ`draftOf`を拾ってマウント直後に`draft: undefined`へ消している)。また、15行の素朴な`createStore`(`useSyncExternalStore`直巻き)は、`panes(s.root)`のように新しい配列やオブジェクトを返すセレクタを書いた瞬間に`Object.is`不一致で無限再描画ループを起こす(React Compiler 1.0も`getSnapshot`のストア通知またぎキャッシュは行わない)。
- 根拠: [src/app/useDocuments.ts:30-32](../../src/app/useDocuments.ts#L30-L32)、[src/layout/layout.ts:618](../../src/layout/layout.ts#L618)、[src/workbench/useWorkbench.ts:54-67](../../src/workbench/useWorkbench.ts#L54-L67)、[src/chat/ChatPane.tsx:88-93](../../src/chat/ChatPane.tsx#L88-L93)、[src/app/useWindows.ts:13-16](../../src/app/useWindows.ts#L13-L16)、[src/app/App.tsx:1547](../../src/app/App.tsx#L1547)、https://react.dev/reference/react/useSyncExternalStore
- 提案: ペイン構造木(`Workspace`)と高頻度で変わるタブ付随バッファ(`tabEphemeral`: 対話の入力中文字列･モデル選択･送信中状態)をストア内で分離し、後者は別窓移動(`outgoing`)と終了時のみ直列化する。ストア実装は、派生オブジェクト選択や`subscribeWithSelector`(ストレージ/SQLite同期をReactのeffect外へ出す)が必要になった時点で自前実装より**Zustand v5**(約1.2kB、`useShallow`標準装備)のほうが明確に優位になる。自前`createStore`を採る場合も、最低限フック側での前回スナップショット保持＋`equalityFn`(`shallow`)サポート(約35行＋単体テスト)を必須にする。なおReact 19の`<Activity mode="hidden">`は別窓移動の主手段にはならないものの、**同一ウィンドウ内の非アクティブタブ(子webviewを持つ`BrowserView`を除く)やアンピン時のドロワー**ではeffectを破棄しつつDOMスクロール位置とCodeMirrorのundo履歴を保てるため、タブ状態の外部退避と組み合わせると有効になる(https://react.dev/reference/react/Activity)。

### 5
- タグ: [事実]
- 対象: D6
- 内容: D6の4層構成(`app / features / shell / shared`)から5つの実ディレクトリ(`src/overlay`･`src/pdfview`･`src/mobile`･`src/docnav`･`src/vim`)が完全に抜け落ちており、また｢機能同士はimportしない｣｢readerとbrowserとmobileが共有する部品は`article`に出す｣も§43実装後の実コードと噛み合わない。(1)`shared/ipc`に`bindings`･Tauri `api`･TanStack Query定義を同居させると、ReactやTauri APIを持たない`overlay`･`pdfview`･`mobile`が型や定数を引く際に不要なランタイムを引き込む。(2)`browser`が`reader`からimportしている9モジュールは`BlockView`等ではなく、§43で共通化した**右コンパニオン一式**(`CompanionPanel`･`NotePanel`･`StickyDeck`･`useStickies`･`LearnPane`･`useReadingPlace`)である一方、`mobile`は記事ツールバーを共有しない。(3)ほかにも`knowledge -> vocab`(`VocabView`内包)、`library -> feeds / workbench / reader`(ドロワー内のフォルダ木･机ヘッダ･道筋ビューの未解決付箋数)、`settings -> feeds / browser / chat / reader / vim`、`chat / jobs -> settings`(`providers`･`ProviderHealth`)など、§30〜§43の画面統合に伴う機能間合成が多数存在する。
- 根拠: [src/browser/BrowserView.tsx:6-12](../../src/browser/BrowserView.tsx#L6-L12)、[src/browser/BrowserView.tsx:17](../../src/browser/BrowserView.tsx#L17)、[src/knowledge/KnowledgeView.tsx:3](../../src/knowledge/KnowledgeView.tsx#L3)、[src/library/ListDrawer.tsx:7](../../src/library/ListDrawer.tsx#L7)、[src/library/PathView.tsx:3](../../src/library/PathView.tsx#L3)、[src/settings/SettingsView.tsx:13](../../src/settings/SettingsView.tsx#L13)、[src/overlay/index.ts:37-41](../../src/overlay/index.ts#L37-L41)、[docs/design-review.md:1525](../../docs/design-review.md#L1525)、[docs/design-review.md:1547-1555](../../docs/design-review.md#L1547-L1555)
- 提案: 実行環境境界を軸に層を再定義する。①`bindings`(型のみ、全4バンドル可)→②`pure/domain`(React/IPC非依存の`keymap`･`docnav`･`mixed`･`places`･`vocab`解析、`overlay`･`mobile`共有可)→③`shared/ui`･`shared/article`(IPC･Query非依存の純粋React部品、`mobile`共有可)→④`shared/ipc`(Tauri API＋Query定義、PCアプリ専用)→⑤`shell`→⑥`features`(Reader/Page共通の右コンパニオン･学習･付箋は`companion`または`study`モジュールとして切り出すか、再利用されるドメインモデル層`entities/`を`features/`の下に分ける)→⑦`app`とし、`overlay`･`pdfview`･`mobile`を独立エントリ層として明記する。

### 6
- タグ: [技術的制約]
- 対象: D6
- 内容: ｢境界はoxlintの`no-restricted-imports`をフォルダごとのoverrideで使って強制する｣は、相対パスimportのままでは機能しない。導入済みの`oxlint 1.89.0`にはファイルシステム解決を行う`import/no-restricted-paths`が存在せず、`eslint/no-restricted-imports`は書かれた生の文字列リテラルに対してしか照合しない(現に`oxlint.config.ts:71`の`name: "../i18n"`も、階層が1段深くなるか`"../i18n/index.ts"`と書かれた瞬間にすり抜ける)。さらに`npm test`はNode 26ネイティブの型除去(`node --test`)で直接`.ts`を実行するため、Nodeが解釈しない`tsconfig.json`の`paths`エイリアス(`@/*`)も使えない。
- 根拠: [oxlint.config.ts:65-75](../../oxlint.config.ts#L65-L75)、[tsconfig.json:28-30](../../tsconfig.json#L28-L30)、[package.json:12](../../package.json#L12)、https://oxc.rs/docs/guide/usage/linter/rules/eslint/no-restricted-imports.html
- 提案: 2段構えにする。(1)`package.json`のNode標準Subpath Imports(`"imports": { "#shared/*": "./src/shared/*", "#shell/*": "./src/shell/*", "#features/*": "./src/features/*" }`)を導入する(Node 26 `node --test`･TypeScript `bundler`･Vite 8･`oxlint`のすべてでそのまま動き、`no-restricted-imports`の`patterns`で正確に層制限できる)。(2)加えて`src/i18n/literals.test.ts`と同様の40行ほどの`src/boundaries.test.ts`(`node:test`)を置き、相対パス解決後の層DAGと別バンドル(`overlay`･`pdfview`･`mobile`)の禁止依存を検査する。

### 7
- タグ: [技術的制約]
- 対象: D5 / U4
- 内容: D5のコマンド登録簿(`{ id, 実行できる条件, 実行 }`、フォーカス文脈で判定、IDだけで呼ぶ)には5つの欠陥がある。(1)**対象引数の欠落**: 分割ペインの**非フォーカス側ツールバー**のボタン押下、背面タブの右クリック、一覧での複数選択行の右クリックは、フォーカス中ペインではなく明示ターゲット(`articleIds`･`tabId`･`paneId`･`anchorEl`･`where`)に対して動く必要がある。(2)**`overlay`共有と遅延チャンク**: `keymap.ts`の`ACTIONS`は非Reactの`src/overlay`と共有されており、また管理系6画面は`React.lazy`でpop-outでは事前読込されない(`if (IS_MAIN)`のみ)ため、機能チャンク読込時に動的登録すると未読込タブのコマンドがパレットやキー表から消える。(3)**動的`when`と`stepKeys`**: `stepKeys`は静的な`scope: "list" | "doc"`と`inField`だけで最初の`ActionDef`を選ぶため、実行時の条件が偽のときキーを握りつぶすか次の候補へフォールスルーできない。(4)**子webviewフォーカス調停と演習キー保護**: `LEAVES_PAGE`、`copyUrl`の一時`focusApp()`、Study Siteの`passthrough_keys`、Vim挿入モードとの優先権がモデルに入っていない。(5)**連番props**: 8種の連番のうちタブ状態で消えるのは`summaryRequest`だけで、残り7種はDOM命令(フォーカス･選択･同一ブロックへの再スクロール･Vimバッファ初期化)である。
- 根拠: [src/app/App.tsx:142-148](../../src/app/App.tsx#L142-L148)、[src/app/App.tsx:822-857](../../src/app/App.tsx#L822-L857)、[src/app/App.tsx:1208-1216](../../src/app/App.tsx#L1208-L1216)、[src/app/App.tsx:1659-1681](../../src/app/App.tsx#L1659-L1681)、[src/lib/keymap.ts:1-3](../../src/lib/keymap.ts#L1-L3)、[src/lib/keymap.ts:411-448](../../src/lib/keymap.ts#L411-L448)、[src/app/useKeyboard.ts:15](../../src/app/useKeyboard.ts#L15)、[src/library/articleMenu.ts:45-88](../../src/library/articleMenu.ts#L45-L88)
- 提案: VS Codeにならい、**宣言的なコマンド定義･キーバインド表**(静的･純粋データ、`when`文脈キー式と`leavesPage`等のメタデータを含み`overlay`･設定･パレットが常時参照可能)と、**実行ハンドラ登録**(`execute(ctx, args?)`、引数省略時のみフォーカス文脈へフォールバックし、必要なら遅延チャンクを`await import()`で読む)を分離する。`stepKeys`にはシリアライズ可能な`ContextKeys`(`drawerOpen`･`activeTabKind`･`inSearch`･`passthroughKeys`等)を渡して`actionFor`段階で条件判定させる。

### 8
- タグ: [技術的制約]
- 対象: D8 / U5
- 内容: 既存CSSをD8の`@layer reset, tokens, base, ui, features, overrides;`へ移すと、3箇所でカスケード優先順位が壊れる。(1)`@codemirror/view`(`VimEditor`)が実行時に`<head>`へ注入する`<style>`は**レイヤー外(unlayered)**であり、CSS仕様上レイヤー外の通常ルールはすべての`@layer`内ルールに詳細度無関係で勝つため、`App.css:535-547`の`!important`無しCodeMirror上書き10個がすべて無効化される。(2)`theme.css:97-101`の`.muted`･`.error-text`･`.mono`･`.grow`･`.vh`を`base`や`ui`層に置くと、`<p className="qz-note error-text">`等で`features`層の単一クラスに負けて赤字や非表示が効かなくなる。(3)`@layer`では`!important`の優先順位が逆転し**先のレイヤーほど強く**なる(`reset`の`!important` > `overrides`の`!important` > レイヤー外の`!important`)ため、`@media print`の`display: none !important`等と干渉しうる。
- 根拠: [src/app/App.css:535-549](../../src/app/App.css#L535-L549)、[src/app/App.css:568-571](../../src/app/App.css#L568-L571)、[src/theme.css:89](../../src/theme.css#L89)、[src/theme.css:97-101](../../src/theme.css#L97-L101)、[src/theme.css:229-231](../../src/theme.css#L229-L231)、[src/reader/NotePanel.tsx:351](../../src/reader/NotePanel.tsx#L351)、https://drafts.csswg.org/css-cascade-6/#cascade-sort
- 提案: レイヤー順を`@layer reset, tokens, base, ui, features, utilities, overrides;`とし、`.muted`･`.error-text`･`.grow`･`.mono`･`.vh`は`utilities`層(`features`より後)へ置く。CodeMirrorの上書きは`EditorView.theme()`側へ移すか意図的にレイヤー外(または専用シート)に残す。`reset`/`base`の`!important`はa11yの`prefers-reduced-motion`と`:disabled`カーソルだけに限定し、`display`/`overflow`に`!important`を置かないことで印刷スタイルの逆転事故を防ぐ。

### 9
- タグ: [技術的制約]
- 対象: D8 / U6
- 内容: `@scope`の落とし穴はRadixのportalだけではない。(1)実コードではRadix(`Popover`･`Menu`･`SubMenu`･`ContextMenu`)以外に、`ConfirmDialog`(呼び出し側がchildrenで渡す`.delete-list`や`.mcp-target`を含む)･`InfoTip`(`.info-tip`)･Readerの遭遇ポップアップ(`.enc-pop`と内部の`.enc-card`)･Readerの選択バー(`.vw-cap`)が`createPortal(..., document.body)`で描画されており、`@scope (.reader)`や`@scope (.chat)`で囲むとDOMツリー外にあるため一切当たらなくなる。(2)下限`to (...)`無しの`@scope (.manage)`はサブツリー全体へ無制限に漏れるうえ、`css-cascade-6`仕様では`@scope`のルート指定は詳細度を加算せず**詳細度が近接度(proximity)より先に評価される**ため、外側の`@scope (.manage) { .add .input }` `(0,2,0)`は内側の部品スコープの`.input` `(0,1,0)`を依然として上書きする。
- 根拠: [src/ui/Popover.tsx:245](../../src/ui/Popover.tsx#L245)、[src/ui/ConfirmDialog.tsx:64](../../src/ui/ConfirmDialog.tsx#L64)、[src/app/App.tsx:1848](../../src/app/App.tsx#L1848)、[src/ui/InfoTip.tsx:44](../../src/ui/InfoTip.tsx#L44)、[src/reader/Reader.tsx:1462-1470](../../src/reader/Reader.tsx#L1462-L1470)、[src/app/App.css:499](../../src/app/App.css#L499)、https://drafts.csswg.org/css-cascade-6/#cascade-sort
- 提案: `@scope`を採るなら、(a)portal内に描かれる要素は親機能の`@scope`に含めずportal直下のルートクラス(`@scope (.enc-pop)`･`@scope (.vw-cap)`･`@scope (.facet-pv)`)で独立スコープにする、(b)内部セレクタは詳細度を`(0,1,0)`に揃えて近接度が効くようにする。**採らなかった選択肢(CSS Modules)が優位になる条件**: E2E全59ファイルで使われているクラスは616個中**194種類**にとどまる。JSX上のレキシカル結合でportal越えと子部品への漏れ込みを根絶し、かつTypeScriptコンパイル時に未定義クラスを検出したいなら、トークン＋`@layer`＋**CSS Modules**(E2E対象クラスのみ`:global`または段階的に`getByRole`/`data-*`へ移行)のほうが`@scope`＋自作クラス検査テストより堅牢になる。

### 10
- タグ: [事実]
- 対象: D8
- 内容: テーマの設定値は4つではなく`system`･`paper`･`white`･`sepia`･`dark`の**5値**(配色パレット4種＋OS追従)であり、`paper`明示選択時は`<html data-theme="paper">`が付く。また現行`theme.css`の`[data-theme="white"]`(14変数)と`[data-theme="sepia"]`(20変数)は差分トークンのみを上書きし、`--acc`･`--err`･`--tr`･`--shadow`等の残り約35変数を`:root`から継承している。そのため`:root`を`color-scheme: light dark`＋`light-dark()`に書き換える際、`paper`･`white`･`sepia`に`color-scheme: light`を明示しないと、OSがダークモードのときに白･セピア･既定(paper)テーマで継承トークンとスクロールバーがダーク配色に化ける。また4テーマの色は共通パレットの段階値ではなく表面ごとに調整された固有色なので、D8の｢素の値･意味･部品の3段｣を色に適用すると1対1の無意味な中間変数が約120個増える。
- 根拠: [src/reader/typography.ts:4](../../src/reader/typography.ts#L4)、[src/reader/typography.ts:48-53](../../src/reader/typography.ts#L48-L53)、[src/theme.css:24](../../src/theme.css#L24)、[src/theme.css:70-81](../../src/theme.css#L70-L81)、https://developer.mozilla.org/en-US/docs/Web/CSS/color_value/light-dark
- 提案: `:root { color-scheme: light dark; }`に対し、`:root[data-theme="paper"], :root[data-theme="white"], :root[data-theme="sepia"] { color-scheme: light; }`と`:root[data-theme="dark"] { color-scheme: dark; }`を必ず明記する。トークン階層は、**色は｢意味＋部品｣の2段**、**間隔･高さ･角丸･文字サイズ･z-index･時間は｢スケール(素の値)＋意味/部品｣**に分ける。

### 11
- タグ: [事実]
- 対象: D8
- 内容: D8の｢クラス名は変えないので、e2eのクラス指定のロケータがそのまま動く｣と｢状態は`aria-pressed`、`aria-selected`、`data-state`で書き、`.on`との二重管理をやめる｣は互いに矛盾している。E2Eテストは`.chip.on`･`.page-progress.on`･`toHaveClass(/\bon\b/)`を複数ファイルで直接検査している。さらにツールバーのサイドパネルボタン(`.qz-btn`)では、パネル開閉は`.qz-open`(`aria-pressed`)で表し、**`.on`は｢この記事にメモまたは付箋が存在する｣(青ドット表示)**という意味で使われており、`aria-pressed`へ統合すると意味が壊れる。
- 根拠: [src/reader/sidePanel.css:21-24](../../src/reader/sidePanel.css#L21-L24)、[e2e/note.spec.ts:22-25](../../e2e/note.spec.ts#L22-L25)、[e2e/note.spec.ts:282-284](../../e2e/note.spec.ts#L282-L284)、[e2e/companion.spec.ts:88](../../e2e/companion.spec.ts#L88)、[e2e/pageview.spec.ts:98](../../e2e/pageview.spec.ts#L98)、[e2e/tags.spec.ts:39](../../e2e/tags.spec.ts#L39)
- 提案: `.on`の置換は意味ごとに属性を分ける(トグルは`aria-pressed`、タブは`aria-selected`、ナビ現在地は`aria-current`、`.qz-btn`の内容有無ドットは`data-marked`、`.page-progress`は`data-loading`)。同時にE2E側の`.on`ロケータ(約40箇所)を同じスライス内で`toHaveAttribute`等へ更新する計画に改める。

### 12
- タグ: [技術的制約]
- 対象: D7
- 内容: 子webview(Win32ネイティブ子HWND)隠蔽の仕組みと`src/ui`の範囲に3点の問題がある。(1)現在`Reader.tsx`の遭遇ポップアップ(`.enc-pop`)と選択バー(`.vw-cap`)、および`InfoTip`(`.info-tip`)は`body`直下に`position: fixed`で描画されるのに`useCover`を呼んでおらず、隣にPageペインを分割表示するとネイティブwebviewの下に隠れる。(2)ネイティブ`<dialog>`や`[popover]`のTop Layerに移してもWin32の子webviewより上には描けないため、`opacity: 0`で待機し`browser_capture`静止画＋`browser_hide`完了(`pageDrawn(null)`)後に一括表示する`useSurface`/`useCover`連携と`[aria-haspopup]`ホバー先撮り(`warmUp`)は引き続き不可欠である。またCSS Anchor Positioningは、`FacetPopover`で選択によりアンカーのチップ要素が差し替わっても座標を固定し`[data-pane]`内に衝突制限する`anchorPlace`の挙動を再現できない。(3)一方で現行`radix-ui 1.7.0`は型に無い内部`onPlaced`＋`rAF`退避座標ポーリング、制御不能な`ContextMenu`、`AlertDialog.Portal`回避など3つの脆いハックを抱えている。また部品候補から最頻出の`.seg`(SegmentedControl、15箇所以上)と`.tg`(Switch、現在`.stg .tg`専用)が漏れている。
- 根拠: [src/reader/Reader.tsx:1462-1470](../../src/reader/Reader.tsx#L1462-L1470)、[src/ui/InfoTip.tsx:44](../../src/ui/InfoTip.tsx#L44)、[src/ui/Popover.tsx:95-129](../../src/ui/Popover.tsx#L95-L129)、[src/ui/Popover.tsx:150-241](../../src/ui/Popover.tsx#L150-L241)、[src/ui/Popover.tsx:465-492](../../src/ui/Popover.tsx#L465-L492)、[src/ui/ConfirmDialog.tsx:63](../../src/ui/ConfirmDialog.tsx#L63)、[src/ui/ConfirmDialog.tsx:93](../../src/ui/ConfirmDialog.tsx#L93)、[src/browser/BrowserView.tsx:394-400](../../src/browser/BrowserView.tsx#L394-L400)、[src/ui/manage.css:162](../../src/ui/manage.css#L162)、https://base-ui.com/react/overview/quick-start
- 提案: `src/ui`に`FloatingSurface`(すべてのportal浮遊要素に`useCover`を強制し、`.enc-pop`･`.vw-cap`･`InfoTip`の漏れも塞ぐ)、`SegmentedControl`、`Switch`を加え、`Dialog`は現在フォーカストラップが無い`Palette`と`KeyHelp`の土台も兼ねさせる。ネイティブ`popover`/CSS Anchor Positioningへの置換は不採用とし、スライス5ではRadixを維持して移行リスクを抑える。**Base UI(`@base-ui/react` 1.0+)が優位になる条件**: Radixの非公開`onPlaced`依存やアプリ全体を包む`ContextMenu`ハックを解消したい場合、Floating UI開発陣によるBase UI(`Positioner`分離･制御可能な`ContextMenu`･React 19対応)への差し替えがRadix維持より優位になる。

### 13
- タグ: [技術的制約]
- 対象: D2
- 内容: ｢変更は`useMutation`で呼び、失敗は既定で1つの経路(バナー)に出す。握りつぶす`.catch(() => {})`を無くす｣を一律に適用すると、裏で自動実行される処理やウィンドウ制御の失敗でエラーバナーが誤発火する。実コードの`.catch(() => {})` 67箇所には、Study Site閲覧時の自動裏スナップショット`api.captureSitePage`(コメントで`Unasked for, so it fails quietly`と明記)、`setArticlesOnScreen`、`setUnreadBadge`、`mcp.screen`、遅延チャンクのidle先読み、画像の遅延読込、`browser.focus`/`hide`/`close`、リモートページ内の`overlay_*`など、利用者が頼んでいない処理が多数含まれる。また`FeedsView`の追加欄(`addError`)や`NotePanel`･`StickyColumn`･`LearnPane`は全体バナーではなく操作箇所の直下にインラインでエラーを出している。
- 根拠: [src/browser/BrowserView.tsx:452-453](../../src/browser/BrowserView.tsx#L452-L453)、[src/app/useDocuments.ts:178](../../src/app/useDocuments.ts#L178)、[src/app/useActivity.ts:82](../../src/app/useActivity.ts#L82)、[src/app/useScreen.ts:47](../../src/app/useScreen.ts#L47)、[src/app/App.tsx:145](../../src/app/App.tsx#L145)、[src/feeds/FeedsView.tsx:156](../../src/feeds/FeedsView.tsx#L156)、[src/reader/NotePanel.tsx:350-354](../../src/reader/NotePanel.tsx#L350-L354)、https://tanstack.com/query/v5/docs/reference/MutationCache
- 提案: エラー経路を3段階(`banner` / `inline` / `silent`)に定義する。`MutationCache`のグローバル`onError`は`meta.errorPolicy`が未指定(既定`banner`)のユーザー起点変更だけをバナーに出し、フォーム内変更は`meta: { errorPolicy: "inline" }`、裏の自動同期･ウィンドウ制御は`useMutation`に載せず専用の`fireAndForget(promise, context)`ヘルパー(開発時ログのみ)に統一する。

### 14
- タグ: [技術的制約]
- 対象: D2
- 内容: `chat_ask`･`stickyAsk`･`stickyFollowUp`･`stickyNoteDraft`･`comprehensionQuestion`･`exerciseHint`はジョブキューではなくIPC越しに10〜60秒待つ対話型LLMコマンドである。これらをコンポーネント内の素の`useMutation()`に置き換えると、応答待ちの間に別タブへ切り替えてアンマウントした際、通信自体は`MutationCache`内で完走しても、再マウントしたコンポーネントの`useMutation()`は新しい初期状態(`idle`)で立ち上がるため、進行中スピナー･送信した質問文･失敗時の再試行状態が画面から失われる(現に`LearnPane`の`Check`は今でもパネル開閉で進行中状態を失い、`ChatPane`と`useStickies`はモジュールMapで回避している)。
- 根拠: [src/chat/ChatPane.tsx:88-105](../../src/chat/ChatPane.tsx#L88-L105)、[src/reader/useStickies.ts:118-146](../../src/reader/useStickies.ts#L118-L146)、[src/reader/LearnPane.tsx:238-250](../../src/reader/LearnPane.tsx#L238-L250)、https://tanstack.com/query/v5/docs/framework/react/guides/mutations
- 提案: 長時間対話型コマンドには一意な`mutationKey`(`["chat-ask", tabId]`･`["sticky-ask", articleId, askKey]`･`["comprehension", articleId]`)を付与し、結果の反映はコンポーネントのクロージャではなくキャッシュ層の`onSuccess`/`onError`で行い、再マウント時は`useMutationState({ filters: { mutationKey } })`(または指摘3のセッションストア)から進行中･失敗状態を復元する。

### 15
- タグ: [技術的制約]
- 対象: D3 / D5
- 内容: D3は｢ウィンドウごとに1つの外部ストア｣にスコープ･絞り込み･ドロワー･カーソル･ペイン木をすべて同居させているが、実アプリでは`main`ウィンドウとpop-out文書ウィンドウ(`doc-<n>`)で持つべき状態とコマンドの意味が非対称である。pop-outには左レールも一覧ドロワーも検索ペインも無く、机(`Workbench`)の自動保存対象外(`on: IS_MAIN`)であり、パレットやキーから検索･スコープ切替･ファセット変更を呼ぶと自分の状態を変えるのではなく`toMain(...)`イベントで`main`へ転送して`main`を前面に出す仕様(§26･§43)になっている。さらに`ListDrawer.tsx:37`の`lattice.drawer.pinned`はコメントで｢ウィンドウ単位｣としつつ単一の`localStorage`キーを全窓で共有している。
- 根拠: [src/app/App.tsx:250](../../src/app/App.tsx#L250)、[src/app/App.tsx:464-493](../../src/app/App.tsx#L464-L493)、[src/app/App.tsx:915-920](../../src/app/App.tsx#L915-L920)、[src/app/windows.ts:60-74](../../src/app/windows.ts#L60-L74)、[src/library/ListDrawer.tsx:37-52](../../src/library/ListDrawer.tsx#L37-L52)、[docs/design-review.md:1532](../../docs/design-review.md#L1532)
- 提案: ワークスペースストアを**`PaneTreeStore`(全ウィンドウ共通: ペイン･タブ木･フォーカス･ズーム)**と**`MainDrawerStore`(`main`専用: ドロワー階層･ピン･スコープ･ファセット･検索モード･一覧カーソル･アクティブWorkbench)**に分離する。pop-out側で一覧･検索系コマンドが呼ばれたときはコマンドハンドラが`!IS_MAIN`を見て自動的に`toMain(...)`へ委譲する設計にする。

### 16
- タグ: [事実]
- 対象: D1 / D4
- 内容:｢設定｣がD1の表でD2(｢バックエンドのデータ(…設定…)｣)とD4(｢設定(端末ごとのものと、DBに同期するもの)｣)の両方に重複して現れており、境界が曖昧になっている。実コードには2種類の全く性質の異なる設定がある。(A)`prefs.ts`の`ui.*`同期設定(現在10項目)＋端末専用`localStorage`状態: 初回描画やキー押下で同期的に読まれ、起動時の3方向マージ(`planSync`: 起動IPC中に変えた値を巻き戻さない)･`""`墓標値･FIFO直列書込(`sending`)を持つ。(B)バックエンド運用設定(`llmSettings`･`translateEngine`･`mcp`･`mobileServer`･`closeToTray`等)と`ui_language`: 保存時にRust側でHTTPサーバー再起動やOSトレイメニュー再構築の副作用を伴う。また`localStorage`の`StorageEvent`は書き込んだ自ウィンドウでは発火しないため、`typography.ts:72`のように合成イベントを手投げしている。
- 根拠: [src/lib/prefs.ts:7-18](../../src/lib/prefs.ts#L7-L18)、[src/lib/prefs.ts:47-100](../../src/lib/prefs.ts#L47-L100)、[src/reader/typography.ts:72](../../src/reader/typography.ts#L72)、[src/app/App.tsx:210-213](../../src/app/App.tsx#L210-L213)、[docs/design-review.md:1111-1117](../../docs/design-review.md#L1111-L1117)、[docs/design-review.md:1477](../../docs/design-review.md#L1477)
- 提案: D4の対象を**｢UIが同期的に読むクライアント設定(`device` / `window` / `db-ui-synced`)｣**に明確に限定し、`planSync`･`""`墓標･FIFO直列保存･同一窓内のメモリ購読＋他窓`storage`追従を1つの`definePref`に統合する(`ui_language`も`onSynced`フックで`set_ui_language`を呼ぶ形で統合可能)。Rust副作用を持つ運用設定はすべてD2(TanStack Query)に一本化する。

### 17
- タグ: [事実]
- 対象: D8
- 内容: Reader本文の組版(和欧混在)に3つの具体的な問題がある。(1)`.prose`は`font-size: var(--prose-size, 17px)`(Aaポップオーバーで14〜22pxに変更可)を使うのに、`.blk h2`(`21px`)･`.blk h3`(`18px`)･`.blk h4〜h6`(`17px`)･`.caption`(`14px`)が固定`px`のため、文字サイズを`22px`に上げると**本文が見出し(`h2`〜`h6`)より大きくなる**。(2)`:root`に`font-variant-ligatures: none`(URLのスラッシュ合字防止コメント付き)が指定されており、英文本文のShippori Minchoの標準欧文合字(`fi`･`fl`)まで全面的に殺している。(3)和欧混在本文に`text-autospace: normal`(Chromium 140+ / Safari 18.4+対応、DOMテキストを変えずに和欧境界へ約1/8字のアキを入れる)と長い識別子折り返し用の`overflow-wrap: break-word`が無い。
- 根拠: [src/app/App.css:382](../../src/app/App.css#L382)、[src/app/App.css:441-455](../../src/app/App.css#L441-L455)、[src/reader/typography.ts:18-19](../../src/reader/typography.ts#L18-L19)、[src/theme.css:31](../../src/theme.css#L31)、https://developer.mozilla.org/en-US/docs/Web/CSS/text-autospace
- 提案: `.blk`内の見出しとキャプションを`em`指定(`h2: 1.25em`･`h3: 1.1em`･`h4: 1em`･`.caption: 0.85em`)に変えて`--prose-size`に追従させる。`font-variant-ligatures: none`は`code, pre, .mono, .url-pill`のみに限定する。`.prose`に`text-autospace: normal`と`overflow-wrap: break-word`を足す(DOM文字列は不変なので`docnav`検索･`passageIn`引用照合･`::highlight()`の範囲計算を一切壊さない)。

### 18
- タグ: [技術的制約]
- 対象: D2 / スライス1
- 内容: ｢イベントのペイロードの型はRustから生成し、イベント名も1か所で定義する｣とあるが、現行の`ts-rs`(`scripts/bindings.ts`)は個別のRust構造体を独立した`.ts`型として吐くだけで、｢イベント名文字列とペイロード型の対応表｣や｢全体ブロードキャスト(`emit`)か特定ウィンドウ宛て(`emit_to`)かの区別｣を型付けできない。Tauri v2ではグローバルの`listen()`はターゲット`Any`のため、他ウィンドウ宛てに`emit_to`されたイベントまで全ウィンドウで受信してしまい、`getCurrentWindow().listen()`と取り違えるとバグになる(§26で実害あり)。
- 根拠: [scripts/bindings.ts:13-29](../../scripts/bindings.ts#L13-L29)、[src-tauri/src/browser.rs:596-608](../../src-tauri/src/browser.rs#L596-L608)、[src-tauri/src/tabdrag.rs:657-661](../../src-tauri/src/tabdrag.rs#L657-L661)、[docs/design-review.md:816](../../docs/design-review.md#L816)、https://v2.tauri.app/develop/calling-rust/#event-system
- 提案: Rust側で`BroadcastEvent`と`WindowEvent`の2つの`#[derive(Serialize, TS)] #[serde(tag = "event", content = "payload")]`判別共用体enumを定義し、Rustの発火ヘルパーをこの2型経由に一本化する。フロントエンドの購読ラッパーは`BroadcastEvent`には`listen()`、`WindowEvent`には`getCurrentWindow().listen()`を型レベルで強制する。

### 19
- タグ: [技術的制約]
- 対象: D2 / U1
- 内容: 現在`App.tsx`はウィンドウ種別を問わずマウント時に`useLibrary()`を呼び、一覧ドロワーを持たないpop-outウィンドウ(`doc-<n>`)でも全記事一覧を含む8クエリを購読している。また一括インポート(並列4ワーカー)や翻訳(並列8ワーカー、バッチ保存ごとに`article-changed`)の最中はイベントが秒間十数回飛ぶため、`ipc/invalidation.ts`でイベントのたびに即座に`queryClient.invalidateQueries()`を呼ぶと、現行`useLibrary.ts`の500ms間引きが失われて全件IPC再取得のキャンセル･再送嵐になる。
- 根拠: [src/app/App.tsx:222-241](../../src/app/App.tsx#L222-L241)、[src/app/useLibrary.ts:88-99](../../src/app/useLibrary.ts#L88-L99)、[src/app/useDocuments.ts:83-99](../../src/app/useDocuments.ts#L83-L99)、[docs/design-review.md:127](../../docs/design-review.md#L127)
- 提案: `App.tsx`根での一覧一括購読をやめ、`ListDrawer`や開いている`Palette`など実際に一覧を描画するコンポーネントだけが`useQuery`を購読する需要駆動にする(pop-outの通常読書時は`getArticle(id)`のみ購読)。さらに`ipc/invalidation.ts`にはクエリキー単位の300〜500msコアレッシング(汚れたキーをSetに溜めてまとめて`invalidateQueries`する)を組み込む。

### 20
- タグ: [技術的制約]
- 対象: D7
- 内容: D6･D7で｢`BlockView`や混在表示･反転シグナル等を`article`に出し`mobile`と共有する｣｢データはIDで渡して中でクエリを読み、操作はコマンドで呼ぶ｣としているが、この2つは両立しないし信頼境界とも衝突する。(1)`shared/article`内の部品が内部でTanStack Queryやデスクトップ用コマンド登録簿を呼ぶと、QueryもTauri IPCも持たない`mobile`(U8参照)から使えなくなる。(2)混在翻訳の比率･文分割ロジックは`Reader`･`mobile`だけでなく**外部ページの`overlay`**とも3者共有しているが、§43の信頼境界により、登録英単語(`Vocab`)を使った英語残し判定は`Reader`と`mobile`専用で、`overlay`へ私的語彙リストを渡すことは禁じられている。
- 根拠: [src/reader/BlockView.tsx:1-20](../../src/reader/BlockView.tsx#L1-L20)、[src/reader/mixed.ts:19](../../src/reader/mixed.ts#L19)、[src/overlay/index.ts:55](../../src/overlay/index.ts#L55)、[docs/design-review.md:1552](../../docs/design-review.md#L1552)、[docs/design-review.md:1592](../../docs/design-review.md#L1592)
- 提案: ｢IDを渡して中でクエリとコマンドを呼ぶ｣原則は`features/*`(PC画面コンテナ)だけに適用し、`shared/article`と`shared/ui`は**純粋なprops入力･コールバック出力**に保つ。混在ロジックは語彙非依存の基底関数(`overlay`･`Reader`･`mobile`共有)と、語彙連動ラッパー(`Reader`･`mobile`共有)の2段に分ける。

### 21
- タグ: [事実]
- 対象: D7 / 背景
- 内容: ドラフトの規模見積もりに§43(2026-12-07実装済)反映後の実態とのズレがある。(1)D7で｢`Reader` 868行｣としているが、現在の`src/reader/Reader.tsx`は**1516行**(`StickyColumn.tsx` 936行、`FeedsView.tsx` 707行、`ListPane.tsx` 693行)に膨らんでおり、同様に肥大化している`Palette.tsx`(634行)･`BrowserView.tsx`(620行)･`ListDrawer.tsx`(606行)が分解対象から漏れている。(2)背景の｢手書きのグローバルCSSが8ファイル1456行｣のうち1ファイル(`src/mobile/mobile.css` 199行)はスマホ用別バンドルのCSSであり、PCアプリ側は7ファイル1257行である。
- 根拠: [src/reader/Reader.tsx:1-1516](../../src/reader/Reader.tsx#L1-L1516)、[src/browser/BrowserView.tsx:1-620](../../src/browser/BrowserView.tsx#L1-L620)、[src/app/Palette.tsx:1-634](../../src/app/Palette.tsx#L1-L634)、[src/library/ListDrawer.tsx:1-606](../../src/library/ListDrawer.tsx#L1-L606)、[src/mobile/mobile.css:1-199](../../src/mobile/mobile.css#L1-L199)
- 提案: スライス6の分解対象に`BrowserView.tsx`(ネイティブwebview矩形同期･静止画先撮りコントローラの分離)と`Palette.tsx`(検索ソース別プロバイダの分離)を追加し、`Reader.tsx`(1516行)はツールバー群(`ViewSeg`･`LangSeg`･`ArticleTools`)･遭遇ハイライト/選択バー･本文ブロック描画の3モジュールへ先に分割する。

### 22
- タグ: [技術的制約]
- 対象: D8
- 内容: ｢未使用と未定義のクラスを落とすテスト｣は、現行コードにある動的クラス連結(`` `blk ${b.kind}${focused ? ` is-${focused.tone}` : ""}` ``、`` `mk ${translated ? "ja" : "en"}` ``、`mt ${source}`等)や、外部ライブラリが生成するDOMクラス(`.cm-editor`等のCodeMirrorクラス)、`desktop`と`mobile`のバンドル共有ファイルに対して単純な静的抽出では偽陽性･偽陰性を大量に出す。
- 根拠: [src/reader/Reader.tsx:145](../../src/reader/Reader.tsx#L145)、[src/reader/Reader.tsx:160](../../src/reader/Reader.tsx#L160)、[src/app/App.css:357-360](../../src/app/App.css#L357-L360)、[src/app/App.css:535-548](../../src/app/App.css#L535-L548)
- 提案: 動的文字列結合によるバリアントクラス(`is-${tone}`･`${b.kind}`)を禁止して`data-kind={b.kind}`･`data-tone={focused?.tone}`の属性セレクタへ置き換えたうえで、バンドルエントリ単位(`main.tsx`系と`mobile/main.tsx`系)で到達CSSと到達TSXのリテラルクラス集合を照合し、外部ライブラリ接頭辞(`.cm-*`)のみ明示allowlistにする。

---

## ドラフトに無い設計項目

1. **マルチウィンドウ連携と子webviewライフサイクル(`shell/windows`･`browser`コントローラ)**:
   - 予備の隠し文書ウィンドウ(`spare`の`window_adopted`待機、§29 H29)、ウィンドウ間タブD&D(`tab-drag-*`の状態遷移と`kept`フラグによる空窓クローズ抑止)、`Webview::reparent`による子webview付け替え、`main-request` / `open-docs` / `page-lang`によるウィンドウ間ブリッジ(`useWindows`･`useChatBridge`･`usePageLang`)が設計項目から抜けている。ここを整理しないとD3のストア設計とD5のpop-outコマンド委譲が定まらない。
2. **信頼境界と4バンドル間の共有ルール**:
   - メインUI(`capabilities/default.json`)、外部ページ注入`overlay`(`capabilities/browser.json`、`overlay_*`のみ許可、登録語彙`Vocab`/`Concepts`の注入禁止)、信頼できないPDFを描画する別originの`pdfview`、HTTP配信の`mobile`という4つの信頼境界がある。どのモジュールがどのバンドルに入ってよいかをD6の設計項目として明文化すべきである。
3. **MCPエージェント向け画面文脈同期(`useScreen`)とタスクトレイ常駐時の挙動**:
   - 各ウィンドウが現在表示中の記事と選択箇所をMCPサーバーへ知らせる`useScreen.ts`([src/app/useScreen.ts:28-48](../../src/app/useScreen.ts#L28-L48))、表示中記事の優先翻訳枠`set_articles_on_screen`([src/app/useDocuments.ts:167-179](../../src/app/useDocuments.ts#L167-L179))、未読タスクバーバッジ([src/app/useActivity.ts:77-84](../../src/app/useActivity.ts#L77-L84))を、Reactコンポーネントの`useEffect`ではなくワークスペースストア/Queryキャッシュの購読副作用(subscription)としてどこに置くかを決める項目が要る。
4. **`e2e/mock.ts`のイベント整合とテストハーネス設計**:
   - 920件のPlaywright E2Eを毎スライス通すには、`src/api.ts`と`e2e/mock.ts`のコマンド一致検査(`e2e/commands.test.ts`)だけでなく、**変更コマンドが発火するイベントの一致**を保証する仕組みが不可欠である。

---

## スライスの順番と切り方への意見

1. **スライス0(土台とガードレール)を最初に切るべき**:
   - コードを動かす前に、(a)層･バンドル境界の自動テスト(`src/boundaries.test.ts`と`package.json` `imports`)、(b)CSSの一括機械フォーマットコミット(`.prettierignore:8`の`*.css`除外を外す際、1行記述の1456行が約6000行に膨らむため、機能変更と混ぜず単一コミットにして既存の[.git-blame-ignore-revs](../../.git-blame-ignore-revs)へ登録する)＋CSS lint、(c)4テーマ部品カタログページのPlaywrightスクリーンショット比較ハーネスを先に入れる。
2. **スライス1が巨大すぎるため、3段階(1a / 1b / 1c)に割るべき**:
   - 約140個のTauriコマンド･Rust全変更イベント･`e2e/mock.ts`･37個の読み込みeffectを1スライスで同時に変えるのは1人開発では危険すぎる。
   - **1a**: `QueryClient`導入＋イベント無効化基盤(`PRAGMA data_version`再同期と300〜500msコアレッシング含む)＋`useLibrary`の8一覧と`FeedsView`のみ移行(この時点で8クエリ全窓再読込とフィード二重管理が消える。`act()`からの明示invalidateを残せば`e2e/mock.ts`を一度に全部書き換えずにE2Eが通る)。
   - **1b**: `ArticleView`(`useDocuments`の`views` Map)･`LearnPane`･`SearchPane`(`placeholderData: keepPreviousData`)･`Vocab`･`Knowledge`･`Jobs`(`jobs-changed`イベント追加)をQueryへ移行。
   - **1c**: 設定画面の運用系クエリ移行と、`MutationCache`の3段階エラー方針(`banner` / `inline` / `silent`)導入。
3. **スライス2とスライス3の依存関係**:
   - スライス2で状態だけをワークスペースストアへ移しても、`App.tsx`が`ActionHandlers`･`DocActions`･`PaletteActions`を組み立てる限り`App.tsx`がストア全体を購読し続け、propsバケツリレーも根の再描画も消えない。**2a(PaneTreeStore + MainDrawerStore + 静的TabDescriptor表)**→**2b(エンティティドラフト/セッションストア整理)**→**3(宣言的キー表＋コマンド登録簿＋各ペインからの直接購読化で`App.tsx`のpropsを剥がす)**の順に小さく着地させるのが安全である。
4. **スライス4の｢1〜3と並行進行｣は1人開発では避けるべき**:
   - スライス2〜3とスライス4〜5はどちらも同じ`.tsx`のJSXクラス･属性を広範囲に触るため、並行ブランチにするとコンフリクトが激しい。スライス0で視覚回帰ハーネスだけ先に入れ、スライス4(トークン･`@layer`一括ラップ･`light-dark()`)はスライス3完了後に直列で進めるほうが手戻りが少ない。

---

## 未決事項U1〜U8への答え

- **U1(全件取得＋フロント絞り込みを続けるか、SQLite側で絞るか)**:
  - **当面は`main`ウィンドウのみメモリ絞り込みを維持し、3つの無駄だけを先に潰すのがよい。** [docs/design-review.md:991](../../docs/design-review.md#L991)の実測で3237記事の一覧JSONは約3.5MBであり、[src/app/useLibraryView.ts:46-80](../../src/app/useLibraryView.ts#L46-L80)の1パス集計は数msで終わり、ファセット次元ごとのリアルタイム件数･閲覧中の未読維持(`kept`)･パレット横断絞り込みを即座に返せる。SQLite側へ移すとファセット集計SQLの複雑化とチップ操作ごとのIPC待ちが生じる。先に直すべき真のボトルネックは、(1)一覧を持たないpop-outウィンドウでの`listArticles`購読停止、(2)単一記事更新時の1行取得(`getArticleRow(id)`)による`setQueryData`差分差し替え、(3)今後自動保存で数万ページに増えうる`site_page`(`articles.kind === "site_page"`)を`everything`から分離してサイト別クエリにすること。記事数が約2万件を超えるか集計が16msを超えた時点でSQLite絞り込みへ移る。
- **U2(取りこぼしたイベントの再同期)**:
  - 別プロセス`lattice-cli`の書き込みと、マウント〜`listen()`完了間の取りこぼしの双方を拾うため、Rustに`db_sync_token() -> { data_version: i64, seq: u64 }`(SQLiteの`PRAGMA data_version`＋アプリ内変更の単調増加`AtomicU64`)を用意する。①初回`listen()`登録完了直後、②ウィンドウの`focus`/`visibilitychange`およびトレイからの復帰(`bring_back`)時にこれを呼び、前回値から進んでいれば`queryClient.invalidateQueries()`を走らせる。高頻度ジョブイベントは捨てずにdirtyキーのSetへ300〜500msコアレッシングする。
- **U3(楽観的更新が要るか、イベント待ちで足りるか)**:
  - **イベント待ちだけでは足りないが、全面的な楽観的更新(`onMutate`ロールバック)も不要。** SQLiteの`Store`ロックを裏の翻訳･抽出ジョブが保持している間はIPC応答が数十〜数百ms遅れうるうえ、イベント間引きが入るとクリック反応が鈍る。原則は**変更コマンドが更新後の軽量行(`ArticleRow`･`NoteSave`･`PadSave`･`Sticky`)を返し、`useMutation.onSuccess`で即座に`setQueryData`する**形にする。`onMutate`による楽観的更新は、現行も即座に動かしている**フィード/フォルダのD&D並べ替え**([src/app/App.tsx:711-715](../../src/app/App.tsx#L711-L715))、**遭遇復習ボタン**([src/reader/LearnPane.tsx:67](../../src/reader/LearnPane.tsx#L67))、**既読･お気に入り･受信箱整理トグル**の3種に限定する。
- **U4(状態に置けない命令的な依頼の届け方)**:
  - 現行8種の連番を用途別に3つへ分ける。(1)パネル開閉(`summaryRequest`)は純粋なタブ状態更新コマンドにする。(2)タブ遷移を伴うスクロール･引用挿入(`focus.seq`･`Settings`の`ask`･`ChatPane`の`request.seq`)は、タブレコードに`pendingIntent: { ..., token }`を置き、**マウント先が処理した直後にストアアクションで消費(クリア)する**(再マウントや別窓移動で再発火せず、同じ出典の2度押しでも確実に動く)。(3)その場のDOM操作(`focusSeq`検索欄フォーカス･`editAt` URL欄選択･`saveWordSeq`選択文字列取得･`groupRequest`アンカー付きポップオーバー起動)は、表示中タブ/シェルが登録する軽量な**命令ハンドル登録簿(`tabHandles.get(tabId)?.editUrl()`)**をコマンドから直接同期呼び出しし、Reactのstateと`useEffect`を一切経由させない。
- **U5(既存CSSを`@layer`へ安全に移行する手順)**:
  - レイヤー外CSSが全レイヤーに勝つため、**1ファイルずつ`@layer`に入れるのは危険**。安全な手順は、(1)スライス0で4テーマのスクリーンショット比較を用意する、(2)最初に既存PC用7ファイルを**今の読み込み順･優先順位を保ったまま1コミットで一括して`@layer`へ包む**(`tokens`→`reset`→`base`→`ui`→`features`→`utilities`[`.muted`/`.error-text`/`.vh`等]→`print`、ただしCodeMirror上書きだけはレイヤー外のままとするか`EditorView.theme()`へ移す)、(3)スクリーンショット差分ゼロを確認してから、`@layer features`の中で部品ごとのファイル分割と`@scope`導入を1部品ずつ進める。
- **U6(Radix等の`body`直下portal要素を`@scope`でどう扱うか)**:
  - `@scope`はReactの木ではなくDOMツリーに従うため、Radixの4種に加えて`ConfirmDialog`･`InfoTip`･Readerの`.enc-pop`･`.vw-cap`もすべて親コンポーネントの`@scope`外に出る。対策は、(1)`Popover`･`Menu`･`Dialog`･`InfoTip`の枠自体は`@layer ui`でそれぞれのportalルート(`@scope (.pv)`･`@scope (.menu)`･`@scope (.dlg)`)にスコープを張る、(2)機能側がportalの中へ流し込む中身は**portal内部のルート要素に固有クラスを付けて独立した`@scope`にする**(`@scope (.facet-pv)`･`@scope (.enc-pop)`･`@scope (.vw-cap)`)とし、親の`@scope (.reader)`や`@scope (.chat)`の中には絶対に書かない、(3)メニュー幅などの差分は`.menu.threads`のようなクラス上書きではなくportalルートへのCSS変数(`--menu-max-w: 360px`)で渡す(なおCSS Modulesを採ればこの問題自体が消滅する)。
- **U7(タブ種別の登録と判別共用体の型安全の両立)**:
  - 実行時に各機能が`registerTab()`を呼ぶ動的プラグイン方式は、`typescript/switch-exhaustiveness-check`([oxlint.config.ts:21](../../oxlint.config.ts#L21))が効かなくなるうえ、遅延チャンク読込前の起動時`parseLayout()`で未知タブとして捨てられるため採らない。代わりに`shell/workspace/tabs.ts`に**機能側の型を一切importしない純粋データだけの閉じた判別共用体`Tab` / `Doc`**と`serialize`/`parse`を置き、`app/tabRegistry.tsx`で`satisfies { [K in Tab["kind"]]: TabDescriptor<Extract<Tab, { kind: K }>> }`の網羅マップ(重い画面の`render`内で`React.lazy`を使う)として組み立てる。これで`layout.ts`からの上向き依存をゼロにしつつ判別共用体の網羅検査を100%維持できる。
- **U8(`mobile`をTanStack Queryに載せるか)**:
  - **載せないほうがよい。** [src/mobile/client.ts:20-140](../../src/mobile/client.ts#L20-L140)と§32にあるとおり、`mobile`は｢PCライブサーバー(2.5秒プローブ)⇔Cloudflare Worker R2スナップショット⇔Cache API保存文書(3秒フォールバック＋captive portal/502 HTML防御の`FORMAT`検証)｣の3段読み取りと、｢R2 inbox順序追い越し防止バリア＋`applied_ops`/`snapshot_at`照合つきの永続操作キュー(`lattice.mobile.ops`)｣を784行(単体テスト417行)で完結させている。TanStack Queryを入れてもこの通信･整合ロジックは1行も減らず、バンドル増とCache APIとの二重キャッシュ不整合を招くだけである(将来R2スナップショット経路を廃止して常時オンライン専用クライアントに縮退する場合のみQuery移行が有利になる)。

---

## 調べて問題が無かった点(3行以内)

- 背景の監査数値(`App.tsx` 1909行、`ListPane` 36 props、`SearchPane` 25 props、`DocActions` 17メンバー、`useSyncExternalStore` 23箇所、単体テスト52･E2E 59ファイル、実装版React 19.3.1 / TypeScript 6.0.3 / Vite 8.3.4 / oxlint 1.89.0)は実コードと一致していた。
- WebView2(Chromium)およびモバイル対象(Safari 17.4+ / 18.4+)において、`@layer`･`@scope`･`light-dark()`･CSS Custom Highlight API(`::highlight`)のブラウザ互換性は満たされている。
- `scripts/react-compiler.ts`による全コンポーネントのReact Compilerコンパイル強制と、TanStack Query v5(`queryOptions`･`useQuery`･`useSyncExternalStore`ベース)の組み合わせにコンパイラ上の阻害要因は無い。
