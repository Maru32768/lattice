# デスクトップアプリ本体(`lattice.exe` / Tauri 2 + WebView2)

## Sub-features

- ポータブル隔離モード(`portable`マーカーファイルによる`<tmp>/data/`･`data/webview`･`data/logs`完全分離)
- Windows `tao`フレームレスウィンドウの最大化↔全画面(`F11`)遷移とタスクバー領域の描画
- 実WebView2上でのTauri IPCコマンド権限(`capabilities/default.json`･`capabilities/browser.json`)

## How to get to it (user POV)

`mise run dev`またはビルド済み`target/debug/lattice.exe`を起動して画面操作する。

## Driving it with portable isolation

```powershell
$tmp = Join-Path $env:TEMP ("lattice-desktop-" + [guid]::NewGuid().ToString("N").Substring(0,8))
New-Item -ItemType Directory -Path $tmp | Out-Null
Copy-Item target\debug\lattice.exe $tmp\
Copy-Item target\pdfium\pdfium.dll $tmp\
New-Item -ItemType File -Path (Join-Path $tmp "portable") | Out-Null
$p = Start-Process -FilePath (Join-Path $tmp "lattice.exe") -PassThru
# ウィンドウ表示･ログ($tmp\data\logs)･F11全画面遷移を目視/UIオートメーション確認後:
Stop-Process -Id $p.Id
```

## Gotchas

- `mise run e2e`(Playwright)はモックバックエンド上のChromiumで動くため、Windows `tao`の最大化→全画面時のタスクバー黒帯やWebView2固有のキー/フォーカス挙動は検出できない。ウィンドウ制御やWebView2に触れる変更は必ず実`lattice.exe`で確認する。
- `lattice.exe`が起動中だと`cargo build`が出力バイナリをロックして失敗するため、ビルド前に自分の検証用PIDを必ず停止する。
