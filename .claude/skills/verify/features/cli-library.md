# CLIライブラリ操作(`lattice-cli`)

## Sub-features

- 空の`lattice.db`に対する全マイグレーション自動適用(`Store::open`)
- 権限ロール境界: 既定`Read`(書込拒否)、`--allow-write`(`Edit`、削除拒否)、`--allow-delete`(`Delete`)
- SQLiteへの実書き込みと別プロセスからの再読込一致

## How to get to it (user POV)

ターミナルから`lattice-cli --data-dir <dir> [--allow-write|--allow-delete] <command>`を実行する。

## Driving it with verify-live.ts

```bash
mise exec -- node .claude/skills/verify/scripts/verify-live.ts --mode cli-library --evidence-dir <出力先>
```

確認する観測状態: `readOnlyBlocked=true`、`createdRc=0`、`foundGroup=true`、`deleteGuardOk=true`。

## Gotchas

- `lattice-cli`は`--data-dir`配下に`lattice.db`が存在しないとエラー終了する(`main.rs`)。空ディレクトリではなく0バイトの`lattice.db`を置いて起動すると本物のマイグレーション経路が走る。
- 既定データフォルダ(`%APPDATA%\Lattice Dev`)に触れないよう、検証時は必ず`--data-dir`を明示する。
