---
name: verify
description: Drive the real Lattice app, CLI, mobile HTTP server, and PDFium/CMap assets in an isolated data folder and capture proof artifacts outside the git worktree. Use when verifying Lattice behavior beyond mock Playwright E2E (SQLite persistence, lattice-server auth/API, PDFium rendering, pdfview CMap bundling, or desktop WebView2/window behavior).
---

# Lattice実機検証スキル(`verify`)

モックPlaywright E2E(`mise run e2e`)はフロントエンドのUI操作を検証するが、**実SQLite永続化･`lattice-server`認証と実HTTP配信･Windows `pdfium.dll`実レンダリング･`pdfview-dist`の168 CJK CMap同梱･Windows WebView2/taoウィンドウ遷移**はカバーしない。このスキルは隔離データフォルダ上で実物を駆動し、作業ツリー外へ証跡を残す。

## Launch(起動と隔離)

既存の`%APPDATA%\Lattice Dev`や本番ライブラリには一切触れない。

- **CLI / Mobile HTTP Server**: 空の一時ディレクトリに空の`lattice.db`を作成し、`--data-dir <tmp>`で`lattice-cli.exe`を起動すると、`Store::open`が全マイグレーションを本物の経路で適用する。`serve --port 0`はOS割当の空きポートで待ち受け、1行目にトークン付き実URLを標準出力する。
- **Desktop App (`lattice.exe`)**: 使い捨てディレクトリへ`lattice.exe`(および`pdfium.dll`)をコピーし、同階層に空ファイル`portable`を置くとポータブルモードで起動し、DB･WebView2プロファイル･ログがすべて`<tmp>/data/`に隔離される。
- **Mock E2E(並列隔離)**: `E2E_PORT=<free-port> mise run e2e`で他セッションと競合せず実行できる。

ビルドが古い場合やバイナリが無い場合は先に構築する:

```bash
mise exec -- npm run build:overlay
mise run pdfium
mise exec -- cargo build -p lattice-cli
```

## Doctor(前提チェック)

検証開始前に必ず実行し、インスタンス･バイナリ･ネイティブ資産の健全性を確認する(読取専用):

```bash
mise exec -- node .claude/skills/verify/scripts/verify-live.ts --mode doctor
```

確認項目: `target/debug/lattice-cli.exe`の存在、`target/pdfium/pdfium.dll`の存在、`src-tauri/pdfview-dist/cmaps/*.bcmap`が168件揃っていること、`openjpeg.wasm`/`jbig2.wasm`/`qcms_bg.wasm`の存在。

## Drive(実機駆動)

以下のヘルパーで、隔離DB初期化→実プロセス起動→実HTTP/CLI/PDFium駆動→証跡保存→子プロセス終了･一時データ削除までを一貫実行する:

```bash
# 全自動実機検証(doctor + cli-library + mobile-server + pdf-assets)
mise exec -- node .claude/skills/verify/scripts/verify-live.ts --mode all --evidence-dir <作業ツリー外の絶対パス>

# 領域別実行
mise exec -- node .claude/skills/verify/scripts/verify-live.ts --mode cli-library --evidence-dir <出力先>
mise exec -- node .claude/skills/verify/scripts/verify-live.ts --mode mobile-server --evidence-dir <出力先>
mise exec -- node .claude/skills/verify/scripts/verify-live.ts --mode pdf-assets --evidence-dir <出力先>
```

機能別の到達手順･期待する副作用･落とし穴は[features/README.md](features/README.md)配下のマップを参照する。

## Evidence(証跡の基準と出力先)

- 証跡は必ず作業ツリー外(例: `~/.local/state/jigu/runs/<run_id>/artifacts/verify/`または一時ディレクトリ)に保存し、リポジトリを汚さない(`STALE`防止)。
- 出力物: `verify-report.json`(各チェックの実行コマンド･終了コード･HTTPステータス･DB実副作用･資産件数)および`server.stderr.log`。
- 基準: 内部セッターではなく実バイナリ/実HTTPエンドポイントを通し、拒否系(無認証`401`･読取専用での書込拒否)と実副作用(SQLiteへの永続化と再読込一致)の両方を記録する。

## Cleanup(後片付け)

- `verify-live.ts`は`finally`節で自分が起動した`child.pid`のみを終了させ(プロセス名一括killは禁止)、一時`--data-dir`を削除する。
- `--evidence-dir`の証跡ファイルは削除しない。クリーンアップ後も`verify-report.json`が残っていることを確認して完了とする。

## Helpers

- `scripts/verify-live.ts`: Node 26標準モジュールのみで動作する隔離実機検証ドライバ。`--mode <doctor|cli-library|mobile-server|pdf-assets|all>`と`--evidence-dir <dir>`を受け取る。
