# 18. 品質(静的解析・テスト・CI。G39・G40・G42)

| 対象 | ファイル |
|---|---|
| Rustの整形とlint | `rustfmt.toml`、`mise.toml`(`lint`) |
| TypeScriptのlint | `oxlint.config.ts`、`package.json`(`lint`) |
| E2E | `e2e/`(`mock.ts`・`fixtures.ts`・`setup.ts`・`harness.ts`・`*.spec.ts`)、`playwright.config.ts` |

- **rustfmt。** それまで整形していなかった。`max_width = 160`と`use_small_heuristics = "Max"`は、幅100〜180とheuristicsを試して、整形で変わる行が最も少なかった組み合わせ(671行)。`mise run lint`は`cargo fmt --check`を含む。
- **clippy(`-D warnings`、`--all-targets`)。** 指摘はすべて直した(`allow`はなし)。`search.rs`の`Ordered`は`PartialOrd`をderiveして`Ord`だけ手で書いていたので、`PartialEq`・`PartialOrd`も`total_cmp`に揃えた(NaNでも等価と順序が食い違わない)。
- **oxlint(type-aware、`oxlint-tsgolint`)。** correctnessとsuspiciousに加えて、hooksの規則(`rules-of-hooks`・`exhaustive-deps`)、promiseの規則(`no-floating-promises`・`no-misused-promises`・`await-thenable`)、`no-unsafe-*`、`switch-exhaustiveness-check`(`default`のあるswitchは網羅とみなす)。type-awareでも10秒かからない。`tsc --noEmit`は従来どおり`npm run build`にある。
  - 外した規則と理由は`oxlint.config.ts`に書いた。DOMの型の絞り込み(`e.target as HTMLElement`)を咎める`no-unsafe-type-assertion`、新しい配列にしか使っていない`no-array-sort`、スタイルだけの規則。
  - `no-misused-promises`はJSXの属性(`onClick={async …}`)を対象外にした。Reactはhandlerの戻り値を使わず、handlerの中の非同期処理は`act` / `run`がcatchしてエラーを表示する。
  - 指摘のほとんどは、自分でcatchする関数(`refresh`・`act`・`load`など)のPromiseを投げっぱなしにしているもので、`void`を付けて意図を示した。実際にcatchされていなかったのは、フィードのアイコンのファイル読み込み(`file.arrayBuffer()`)だけで、保存と同じ`act`の中に移した。localStorageの最近の検索は配列の文字列だけを読む。
  - `exhaustive-deps`の8か所は、依存を意図して絞っているeffect(開いたときに1回、`seq`ごとに1回など)なので、理由を付けて行ごとに止めた。
  - 2026-10-23: React Compiler(`@rolldown/plugin-babel` + `babel-plugin-react-compiler`)を入れ、その規則(`set-state-in-effect`・`refs`・`immutability`・`exhaustive-effect-dependencies`)も有効にした。compilerは扱えない構文(`try/finally`、`try`の中の三項演算子など)の関数を黙って素通しするので、`scripts/react-compiler.ts`が1つでも残れば`npm run lint`を落とす。描画中にモジュールの`t`を読むとメモ化された文字列が言語の切り替え後も残るので、コンポーネントからの`t`のimportは禁止した。
  - 同日: `noUncheckedIndexedAccess`などのtsconfigの厳格化、`curly`(1行でも括弧)とPrettier(`printWidth` 160、rustfmtに合わせた)。`exactOptionalPropertyTypes`はReactの省略可能なpropsに`| undefined`を足すだけになるので入れなかった。
- **E2E(mock IPC)。** アプリ本体(Rust)は起動しない。`e2e/vite.config.ts`がアプリのVite設定のまま`e2e/index.html`をport 1430(`E2E_PORT`で変更可。並行するworktreeが互いのdev serverを再利用しないよう分ける)で配信し、`e2e/setup.ts`が`mockWindows("main")`と`mockIPC`(eventもmock)を入れてから`src/main.tsx`を読む。実データにも実ネットワークにも触れない。
  - mock backendは`e2e/mock.ts`の`handlers`(command名 → 関数)1つ。引数と戻り値に`src/api.ts`の型を付けたので、型が変わると`tsc -p e2e`が失敗する。`e2e/commands.test.ts`(`npm test`で走る)は`api.ts`の`invoke("…")`を抜き出して`handlers`と突き合わせ、足りないcommandと余ったcommandを名指しする。window / webview pluginのcommand(タイトルバー、ページからのショートカット)は`pluginHandlers`。
  - 状態を持つ: 既読・お気に入り・タグ・ジャンル・削除・取り込みはmockの中の記事の複製を書き換え、次の`list_articles`に出る。ページを読み直すとfixturesに戻る。結果はJSONの往復と同じく複製して返す。
  - 検索は「原文に語があれば全文、訳文にだけあれば意味、両方なら両方」と決めた。本物の意味検索ではないが、一致の種類での絞り込みとグループ化を決定的に試せる。
  - 時計は`page.clock.setFixedTime`で固定する(最近追加の件数が日付に依存するため)。
  - `harness.ts`の`app` fixtureは、mockが答えないcommandを呼んだとき、ページの例外、`console.error`のどれかがあればテストを失敗させる。specは見た目ではなく役割・ラベル・件数・呼ばれたcommandで確かめる(スクリーンショット比較はしない)。
  - 見つけた点: タグなどのfacetを初めて選ぶと、popoverを閉じたときにフォーカスがchipに戻らない(選ぶ前のchipボタンが選択済みのchipに置き換わり、戻す先の要素が消える)。→ 直した(wave 3)。`FacetBar`は開いているpopoverのanchorをDOM要素ではなく次元で追い、chipが置き換わったらrefで新しいchipに付け替える(閉じたときのフォーカスに加えて、置き換わったchipを押すと閉じるtoggleも直る)。選択済みのchipは`<span>`でフォーカスできず、置き換わらなくてもフォーカスが戻っていなかったので、`Popover`はanchorの中の最初のbuttonに戻す。`tags.spec.ts`で確かめる。
- **単体テストの追加。** jobのbackoff(2・4・8・16分の後に失敗)、取得jobだけが同じホストの取得を待つこと、実行中のjobは取り消しも再実行もできないこと、1回のpollで同じ記事が2度出ても1件だけ積むこと、overlayのsanitizeが大文字や制御文字で隠した`javascript:`を落とすこと、キー設定を既定に戻すとoverrideが消えること、ペイン移動が端で止まること。どれも、対象のコードを壊すとそのテストだけが失敗することを確かめた。
- **CI。** `.github/workflows/ci.yml`はwindows-latestの1 job。アプリをWindowsで開発しているのでWindowsだけで走らせる(semantic searchのONNX RuntimeがMSVC 14.40以降を要る。README)。NodeとRustは`jdx/mise-action`が`mise.toml`の版を入れ、各コマンドは`mise exec --`で走らせる(ローカルと同じ解決)。clippyとrustfmtはtoolchainのprofileに頼らず`rustup component add`で入れる。手順は`mise run lint`と`mise run test`と`npm run e2e`を分けたもので、どの段で落ちたかがログで分かる。cacheは`Swatinem/rust-cache`(`target`とcargoのregistry)、npmのcache、Playwrightのブラウザ(`package-lock.json`のhashで鍵を作る)。同じrefの古い実行は取り消す。
