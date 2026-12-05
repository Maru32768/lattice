# Lattice実機検証機能マップ

モックE2E(`mise run e2e`)が届かない実バイナリ･実SQLite･実OS/PDF境界を優先して整理している。

| 機能領域 | マップ | 主な検証対象 |
|---|---|---|
| モバイルHTTPサーバ | [mobile-server.md](mobile-server.md) | `lattice-cli serve`、実SQLite配信、Bearer認証拒否/許可、`Cache-Control: no-store`、埋込`mobile-dist` |
| CLIライブラリ操作 | [cli-library.md](cli-library.md) | `lattice-cli`、空DBからの実マイグレーション、`Read`/`Edit`/`Delete`ロール境界、永続化副作用 |
| PDF抽出･描画基盤 | [pdf-pipeline.md](pdf-pipeline.md) | 実`pdfium.dll`レンダリング/クロップ、`pdfview-dist/cmaps`168件のCJK CMap同梱、WASMデコーダ |
| デスクトップアプリ本体 | [desktop-app.md](desktop-app.md) | ポータブル隔離`lattice.exe`、WebView2、最大化↔全画面(`F11`)のOS境界、ログ出力 |
