# PDF抽出･描画基盤(PDFium + pdf.js CMap)

## Sub-features

- Windows `target/pdfium/pdfium.dll`を用いた実PDFiumによる文字抽出･回転補正･レンダリング･クロップ
- `src-tauri/pdfview-dist/cmaps/*.bcmap`(168件)による事前定義CJK CMapフォント(縦書き日本語書籍など)の描画
- `openjpeg.wasm`/`jbig2.wasm`/`qcms_bg.wasm`デコーダ同梱

## How to get to it (user POV)

PDFをインポートし、リーダービュー(抽出テキスト/図)およびPageビュー(`pdf.js`ベース)で閲覧する。

## Driving it with verify-live.ts

```bash
mise exec -- node .claude/skills/verify/scripts/verify-live.ts --mode pdf-assets --evidence-dir <出力先>
```

確認する観測状態: `cmapsCount >= 160`、`pdfiumDllExists=true`、`wasmsOk=true`、`pdfiumTestRc=0`。

## Gotchas

- `pdfview-dist`は`.gitignore`対象であり、`npm run build:overlay`を実行するまで存在しない。ビルド漏れがあるとPageビューの縦書きCJK PDFが白紙になる。
- 合成PDFのみのユニットテストでは実論文の2カラム幾何や負カーニング問題を取りこぼすことがあるため、抽出ヒューリスティクス変更時は実PDFでも`lattice-cli`またはアプリで確認する。
