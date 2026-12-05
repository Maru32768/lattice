# モバイルHTTPサーバ(`lattice-cli serve`)

## Sub-features

- 隔離データフォルダ＋OS割当空きポート(`--port 0`)での実サーバ起動とトークン付きURL生成
- 組み込み`mobile-dist` HTML配信(`/`)
- BearerトークンによるAPI保護(未認証`401`、正当トークン`200`)と`Cache-Control: no-store`
- 実SQLiteに書き込んだグループ･記事データの`/api/index`即時反映

## How to get to it (user POV)

アプリ設定の｢スマホで読む｣または端末から`lattice-cli serve --port 0`を起動し、表示されたトークン付きURLをブラウザで開く。

## Driving it with verify-live.ts

```bash
mise exec -- node .claude/skills/verify/scripts/verify-live.ts --mode mobile-server --evidence-dir <出力先>
```

確認する観測状態: `htmlOk=true`、`unauthStatus=401`、`pingStatus=200`、`indexStatus=200`、`noStoreOk=true`、`groupVisible=true`。

## Gotchas

- `crates/lattice-server`は`mobile-dist/*`をコンパイル時埋め込みするため、フロント変更後は`npm run build:overlay`の後に`cargo build -p lattice-cli`をやり直さないと古いUIが配信される。
- Windowsでは子プロセス終了直後に`lattice.db`のファイルハンドル解放まで数百msかかるため、終了後すぐの一時フォルダ削除は待機を挟む。
