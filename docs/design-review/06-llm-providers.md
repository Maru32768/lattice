# 6. LLM providerとFallback chain(F2〜F4。実装済み)

```
domain（segments / translate / summarize / overlay）→ LlmChain（LlmProvider）
 → 1 → 2 → 3 の順に試す: Claude CLI / Codex CLI / OpenAI API / Gemini API / Anthropic API
 → 答えた provider と model を Completion に載せ、派生データの provider / model に記録
```

| 対象 | ファイル |
|---|---|
| Chain・設定の読み書き・APIキー | `crates/lattice-core/src/chain.rs` |
| Codex CLI adapter(`codex exec --json --output-schema`) | `crates/lattice-core/src/codex.rs` |
| OpenAI API adapter(Responses API、strict JSON schema) | `crates/lattice-core/src/openai.rs` |
| Gemini API adapter(`generateContent`、`responseJsonSchema`) | `crates/lattice-core/src/gemini.rs` |
| Anthropic API adapter(Messages API、`output_config.format`のJSON schema) | `crates/lattice-core/src/anthropic.rs` |
| 共通(strict schema変換、HTTPエラーの分類) | `crates/lattice-core/src/llm.rs` |
| Tauri commands(`get_llm_settings` / `set_llm_chain` / `set_api_key`) | `src-tauri/src/lib.rs` |
| 設定UI | `src/settings/ModelSettings.tsx` |

- **Chainも`LlmProvider`を実装する。** domain側はproviderが1つでもchainでも同じコードで動く。`LlmProvider`はobject-safeでないので、providerはenum(`AnyLlm`)で持つ。
- **Fallbackの条件。** どのエラー(`Unavailable` / `Failed` / `Malformed`)でも次のentryに進む。usage limit・認証・timeoutなど`Malformed`以外で失敗したentryは5分間だけ順番を最後に回す(in-memory。全entryが後回しなら設定順にすべて試す)。全滅したときは各entryのエラーをつないで返し、jobは従来どおりbackoffする。
- **Codex CLIのレート制限。** `codex exec`は429を受けると自分で待つ。待ち時間は次の分の0秒までで、WebSocketでは5回まで繰り返す。モデルは数秒で答えるのに呼び出しが344秒かかった例があり、最後には成功するのでchainは次のentryへ進めなかった。待ち時間が分かるのは再試行のログだけなので(JSONのeventに出るのは1回目の待ちの後)、`RUST_LOG`で`codex_core::responses_retry`のwarnだけを出してstderrから読む。10秒を超える待ちならプロセスを止めて`RateLimited`を返す。chainはそのentryを待ち時間の間だけ後回しにする。枠は毎分戻るので、5分の後回しにはしない。Codexが答えられる分はCodexに、残りだけ次のentryに流れる。約2秒の待ちはすぐ解消するので打ち切らない。chainで最後に試すentryは打ち切らず待つ(`complete_json`と`complete_json_now`)。Codexだけのchainで、待てば成功する呼び出しを失敗にしないため。ログの書式が変わると検知できなくなるが、従来どおり待つだけで済む。通せる量は時間で変わる。同時16件のうち10件しか通らない時間帯も、32件すべて通る時間帯もあった。
- **Codex CLIの指示。** CLI既定の指示はtoolを持つコーディングエージェント向けで、呼び出しごとに入力の3分の1(9842トークンのうち3440)を占める。`model_instructions_file`で短い指示に差し替えて、使用量を減らす。実際の論文とブログで訳を比べ、文の分割・専門用語の扱いは同じで、本文中の指示にも従わなかった。
- **CLIの子プロセスの寿命。** `claude`・`codex`は呼び出しのたびのプロセスで、アプリの終了で止まらないと使用量を消費し続ける。`kill_on_drop`はdestructorで、Tauriは`std::process::exit`で終わるので動かない。子プロセスをアプリごとに1つのJob Object(`JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`)に入れ、アプリがどう終わってもOSに終わらせる。アプリ自身は入れない(更新のインストーラーや再起動後のプロセスまで道連れになる)。
- **記録するprovider。** `Completion.provider`に実際に答えたprovider(`claude-cli` / `codex-cli` / `openai-api` / `gemini-api` / `anthropic-api`)を入れ、`segment_translations` / `summaries`に記録する。CLIがmodelを返さないとき(Codex)は設定したmodelを記録する。翻訳はsnippet(= 行)ごとに、そのsnippetを返した呼び出し(batchか個別の再試行)のprovider / modelを記録する(`segments::Origin`)。fallbackで再試行だけ別のentryが答えても、行ごとに正しいproviderが残る。長いunitのre-splitは行のproviderを変えない(unitの分割と大半の訳は元の呼び出しのもの)。
- **Anthropic API。** `x-api-key`と`anthropic-version: 2023-06-01`で`/v1/messages`を呼ぶ。非streamingなので`max_tokens`は16000。HTTP 401 / 403 / 429 / 529(overloaded)は`Unavailable`として次のentryへ進む(529の扱いは他のAPIと共通の`post_json`)。`stop_reason`が`refusal`なら`Failed`、`max_tokens`なら`Malformed`。thinking blockは読み飛ばし、text blockのJSONだけを使う。
- **設定。** `settings.llm_chain`に`[{kind, model}]`のJSONで保存する。未保存なら旧`claude_model`を1つ目(Claude CLI)として読む。保存するとchainを作り直す(job runnerは同じ`Arc`を共有したまま、`RwLock`の中身だけ差し替える)。
- **APIキー。** `secret.openai_api_key` / `secret.gemini_api_key` / `secret.anthropic_api_key`に保存し、バックアップからは除かれる(`backup_to`)。未設定なら環境変数`OPENAI_API_KEY` / `GEMINI_API_KEY` / `ANTHROPIC_API_KEY`を使う。UIに返すのはキーの有無と出所(保存／環境変数)だけ。キーがないentryは`Unavailable`になり次へ進む。
- **Untrusted input(旧要件 §25)。** どのadapterからも、ファイル・コマンド・ネットワークに届くtoolは使えないようにする。Codexはuser config・rules・web search・subagent(`agents.enabled=false`)・shellなどのtool featureをすべて無効にし、read-only sandbox・空の一時ディレクトリ・`--ephemeral`で動かす。model catalogが加えるtool(code modeの`exec`と、そこから呼べる`apply_patch`など)はfeature flagでは外せない。`exec`はファイルにもネットワークにも触れないJavaScriptの実行環境で、`apply_patch`はread-only sandboxが拒否する(0.164.0で確認)。インストール済みのCLIがモデルに見せるtoolは、設定画面で選べるモデルごとに、ログインで届くcatalogで`codex debug prompt-input`を読むテスト(モデルは呼ばない)で、無害と確かめたものだけに保つ。指示はprompt引数、記事テキストはstdin(`<stdin>` block)で渡す。APIはstructured outputだけを使う(Anthropicはforced toolではなく`output_config.format`のJSON schema。toolsは送らない)。
- **Reasoning effort(G45)。** chainの各段に任意の`effort`(`llm::Effort`: low / medium / high / xhigh / max)を持たせ、`settings.llm_chain`のJSONに、指定したときだけ書く(ない段はproviderの既定。G45より前に保存したchainもそのまま読める)。渡し方はClaude CLIが`--effort`(`claude --help`の2.1.303で確認し、`-p`で受け付けることを実際の呼び出しで確認)、Codex CLIが`-c model_reasoning_effort=…`(未指定は従来どおり`low`。翻訳や要約に深い推論は要らず、usage limitのあるCLIを速く回すため)、OpenAI APIが`reasoning.effort`、Anthropic APIが`output_config.effort`(structured outputの`format`と同じobject)、Gemini APIが`generationConfig.thinkingConfig.thinkingLevel`。どのproviderも対応するので、設定画面では全段にeffortのselectを出す。選べる値はproviderごとに`ProviderKind::efforts`で決め(Geminiは多くのモデルに共通するlow / medium / highだけ)、保存時にそれ以外を拒む。モデルが対応しない値(古いモデルや`gpt-reserve`など)はAPIが400を返し、その段は失敗として次の段に進む。モデルごとの対応表は持たない(モデルIDを自由に入力できるので網羅できない)。
- **モデルの選択肢。** Claudeはalias(haiku / sonnet / opus)、Codexは`~/.codex/models_cache.json`にあるID、OpenAI APIは既定を`gpt-6-luna`、Gemini APIは既定を`gemini-flash-latest`、Anthropic APIは既定を`claude-opus-5-5`(選択肢に`claude-sonnet-5-5` / `claude-haiku-5-5`)にした。どれも「その他」でモデルIDを直接入力できる(F2の修正。選択状態をmodel値と別に持つ)。

## 未実装(意図的)

APIのusage(token数)の記録、entryごとのtimeout設定、chainの実機での疎通確認UI。Anthropicのserver-side refusal fallback(refusalはchainの次のentryに任せる)、streaming。
Codex adapter、JSで描画するページのIndex追加(今はサーバーから再取得したHTMLを抽出する)、bulk importの同一ホスト宛て並列数の制限、検索のmetadata filter、reranker、re-extractコマンド(block IDの再利用も含む)、画像の保存。
