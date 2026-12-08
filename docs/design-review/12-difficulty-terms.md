# 12. 難易度推定と専門用語を残す翻訳(旧要件 §3 UC7・§8)

| 対象 | ファイル |
|---|---|
| 難易度(classify jobのschema・prompt、手動指定) | `crates/lattice-core/src/classify.rs` |
| スキーマ(`articles.difficulty / difficulty_source`、`classifications.difficulty`)、難易度順 | `crates/lattice-core/src/store.rs`(migration 14) |
| 翻訳モード(prompt・cache key) | `crates/lattice-core/src/segments.rs`、`crates/lattice-core/src/translate.rs` |
| Tauri commands(`set_difficulty` / `get_translate_keep_terms` / `set_translate_keep_terms`) | `src-tauri/src/lib.rs` |
| UI | `src/DifficultyField.tsx`、`src/settings/TranslationSettings.tsx`、`src/ArticleList.tsx`、`src/reader/Reader.tsx` |

- **難易度はclassify jobで一緒に出す。** 旧要件 §4.6の`estimate_difficulty`を別jobにせず、分類と同じ入力(タイトル・ドメイン・要約か冒頭1200字)・同じbatch(最大20件で1回のLLM呼び出し)で返させる。入力が同じなので、別jobにするとLLM呼び出しが倍になるだけになる。prompt_versionは`classify-v2`。
- **尺度。** 1〜5の整数(入門／初級／中級／上級／専門)。「その分野が専門ではない現役のソフトウェアエンジニア」にとっての難しさで判定させる。範囲外や欠落は保存しない(未判定のまま)。結果は`classifications.difficulty`にもprovider / model付きで残す。
- **手動の指定はジャンルと同じく固定する。** Readerのmeta行のselectで選ぶと`difficulty_source = 'manual'`になり、自動分類は上書きしない。「未判定」に戻すと固定も外れる。「自動分類」ボタンはジャンルと難易度の両方の固定を外して分類し直す。
- **難易度がない記事も分類の対象にする。** 保存後の自動分類と「未分類をすべて分類」は、ジャンルか難易度のどちらかがない記事をqueueに入れる。このsliceより前に分類した記事も「未分類をすべて分類」で難易度が付く(ジャンルの固定とタグの追加だけの規則は従来どおり)。
- **表示。** 一覧の各記事に小さなbadge(上級・専門はaccent色)、並び順に「難易度順(やさしい順)」(未判定は最後)。難易度での絞り込みは入れていない。
- **専門用語を英語のまま残す(既定ON、`settings.translate_keep_terms`、OFFのときだけ`off`を保存)。** ONは「技術用語・略語・固有名詞は英語のまま、周りだけ訳す」、OFFは「定着した訳語があれば訳す(略語と製品名はそのまま)」をpromptに入れる。re-splitのpromptにも同じ規則を入れる。prompt_versionは`segments-v2` (節に分けないpromptで`segments-v3`)。
- **cacheはモードごとに分ける。** モードを`target_language`の値に含める: ONは従来どおり`ja`、OFFは`ja-x-translated-terms`(`segments::target_key`)。`segment_translations`・`get_article`の訳文join・`hit_details`・`untranslated_blocks`・translate jobのparamsとdedup keyはこの値をそのまま使うので、SQLは変えていない。FTSは言語で絞らないので、両方の訳文が検索に効く。
  - 既存の`ja`の行(segments-v1。promptは「技術用語はエンジニアがわかる形で」)はONのcacheとして使い続ける。全記事の再翻訳を避けるための判断で、v1の訳文には訳語にした用語が混じりうる。
  - jobはqueueに入れた時点のモードをparamsに持つので、実行前に設定を変えても混ざらない。
  - 設定を切り替えると、Readerには新しいモードの訳文だけが出る(なければ未翻訳と表示され、「日本語に翻訳」で作る)。元に戻せば前の訳文が出る。ページ表示のoverlayも次の翻訳要求から新しいモードを使う(表示中のページの訳文はそのまま)。
- chatは訳文を使わないので`TARGET_LANGUAGE`のまま。

## 未実装(意図的)

難易度での絞り込み、ユーザーの習熟度に合わせた推定(Phase 3のpersonalizationでこの値を入力にする)、訳文の強制再生成(cacheを無視して訳し直す)、用語集(ユーザー定義の「訳さない語」)。
