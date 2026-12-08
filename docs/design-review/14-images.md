# 14. 画像の保存(旧要件 §6・§1・§2.2・§26-10)

| 対象 | ファイル |
|---|---|
| ダウンロード・検証・保存・配信・設定 | `crates/lattice-core/src/images.rs` |
| スキーマ(`images` / `article_images` / GC trigger) | `crates/lattice-core/src/store.rs`(migration 15) |
| jobの投入(抽出のたび) | `crates/lattice-core/src/ingest.rs`(`extract_into`) |
| Tauri commands(`article_image` / `get_image_settings` / `set_image_settings`) | `src-tauri/src/lib.rs` |
| 表示と設定 | `src/reader/Reader.tsx`(`ImageBlock`)、`src/settings/ImageSettings.tsx` |

- **保存先はSQLite。** `images(hash, mime, bytes)`は中身のsha256を主キーにし、記事をまたいで重複を除く。`article_images(article_id, src, hash, error)`は記事が参照する画像URLごとに1行で、保存できなかった理由も残す。1ファイルのバックアップ(旧要件 §17)とR2にそのまま入る。
- **block IDではなく(記事, URL)で対応づける。** 再抽出ではblockをtext(画像ならalt。空のことが多い)のhashで照合するので、画像blockのIDは入れ替わりうる。URLで引けば、IDの再利用とは関係なく対応が正しく保たれる。
- **job。** 抽出のたび(取得・再抽出・描画後の保存・「描画後のページで保存」)に、画像blockか対応行がある記事へ`images` jobを1件積む(dedup key `images:{id}`)。network runner(4本)が処理し、1記事の画像は1枚ずつ取得する。同一ホスト制限(§9)をingestと共有し、同じドメインの記事のingest / images jobは同時に1本だけ走る。起動時と、設定をオンにしたときに、まだ試していない画像URLを持つ記事のjobを積む(バックフィル)。
- **取得の制限。** http(s)のみ、`fetch::client()`(private addressを拒否)を使い、Refererに記事のURLを付ける(hotlinkを拒むサイトのため)。Content-Typeは`image/*`・`application/octet-stream`・なしだけを受け付け、SVGは拒否する。1枚の上限は設定(既定5 MB、1〜20 MB)で、`Content-Length`と受信中の両方で確かめる。記事1件あたりは30 MBまで。保存する形式はheaderではなくmagic numberで判定する(PNG・JPEG・GIF・WebP・AVIF)。SVGはscriptを持てるので保存せず、Readerではリンクのままにする。
- **失敗。** 404・形式違い・サイズ超過・private addressなどは理由を記録し、再試行しない。timeout・5xx・429は記録せずにjobを失敗させるので、backoff付きで再試行される(旧要件 §4.6)。
- **配信。** `article_image(block_id)`が`data:` URLを返す。main webviewのCSP(`img-src 'self' data:`)は変えない。custom URI scheme(`lattice-img://`)は使わなかった。schemeはbrowser / rendererのwebview(リモートのページ)からも引けるので、「この画像を保存しているか」がページ側から分かってしまう。commandならcapabilityでmain webviewだけに限られる。ReaderはIntersectionObserverで画面の近く(600px以内)に来た画像だけを取りに行くので、画像の多い記事でも最初の表示は重くならない。base64で1.33倍になるが、1枚5 MBまでなら問題にならない。未保存の画像は従来どおりプレースホルダとリンクを表示し、jobが進むと取り直す。
- **GC。** `article_images`の行が消えると、triggerが、どの行からも参照されなくなった`images`の行を消す。記事の削除(canonicalによる統合を含む)はcascadeで、再抽出で消えた画像はimages jobの最初に対応行を消すことで処理される。
- **エクスポート。** JSON(§10)にはbytesを入れず、画像blockに`image_hash`を付ける。bytesはバックアップにある。
- **設定。** 「画像を保存する」(`settings.save_images`、既定はon)と「1枚あたりの上限」(`settings.image_max_mb`)。オフにしても保存済みの画像は消さない。

## DBサイズの見積もり

技術記事の画像は1件あたり3〜8枚、1枚50〜300 KB(スクリーンショットのPNGは1 MB前後)が多い。1記事あたり0.5〜2 MBとすると、10^4記事で5〜20 GB、10^5記事で50〜200 GBになりうる。圧縮したsnapshot(1記事あたり数十〜百数十KB)よりずっと大きく、DBの大半は画像になる。画像はすでに圧縮されているので、R2へのバックアップのgzipもほとんど効かない。上限(1枚5 MB・1記事30 MB)と設定のオフで抑える。

## 未実装(意図的)

縮小・再エンコード(範囲外)、`srcset` / `<picture>`から適切な解像度を選ぶこと(今は抽出した`src`だけ)、遅延読み込み用の`data-src`、画像だけを消して容量を空ける操作、記事あたりの上限の設定化。
