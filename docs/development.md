# Developing Lattice

This guide is for people who build, change or release Lattice. For using the app, see the [README](../README.md).

## Requirements

- Windows 11, which includes WebView2. Lattice is developed on Windows; macOS and Linux builds are untested.
- [mise](https://mise.jdx.dev/), which installs the pinned Node.js and Rust versions from `mise.toml`.
- Visual Studio 2022 Build Tools 17.10 or later (MSVC 14.4x) with the "Desktop development with C++" workload. ONNX Runtime, used for semantic search, requires it.

## Setup

```bash
git clone https://github.com/Maru32768/lattice.git
```

```bash
cd lattice
```

```bash
mise install
```

```bash
mise exec -- npm install
```

```bash
mise run dev
```

`mise run dev` starts the app with hot reload. The first build compiles the Rust workspace and takes several minutes.

Debug builds use `%APPDATA%\Lattice Dev`; release builds and installed copies use `%APPDATA%\Lattice`.
Release and development data and settings are separate. Identifier-based folders from older builds are not migrated automatically.
Each build has its own saved data-folder selection, WebView2 profile, cache, and logs.
To tell them apart, a debug build's icon has blue bars instead of amber ones, in the taskbar and in the title bar.
Logs use `%LOCALAPPDATA%\Lattice Dev\logs` in debug builds and `%LOCALAPPDATA%\Lattice\logs` in release builds, including when the library is in a custom folder. Historical logs remain in the old identifier folders. Tauri uses `dev.marulabs.lattice` for release and `dev.marulabs.lattice.debug` for debug. Browser profiles are separate, so sessions from older identifiers are not carried over.
A debug CLI uses the development folder; a release CLI uses the installed app's folder.
To reach both apps from the phone at once, give them different ports for the phone's server. Tailscale Serve then forwards `https://<name>.ts.net/` to the release build and `https://<name>.ts.net:8443/` to the debug build.
The debug build also keeps these apart from the release build: its MCP server listens on `127.0.0.1:8789` and registers in agents as `lattice-dev`, it starts with Windows under the entry `Lattice Dev`, and its R2 backups go under `lattice/<PC name>-dev/`.
Portable mode still uses `<exe dir>/data`, with logs in `data/logs`, and the CLI's `--data-dir` still overrides the default.

### API keys in development

Put provider keys in `mise.local.toml` at the repository root; mise loads it after `mise.toml`, and git ignores it.

```bash
cp mise.local.toml.example mise.local.toml
```

Keys saved in the app (Settings › AI providers) take precedence over these environment variables.

## Checks

```bash
mise run test
```

`mise run test` runs `mise run lint` (rustfmt, clippy with `-D warnings`, oxlint, Prettier, and a check that React Compiler compiled every component), checks the generated IPC types, then runs the Rust and frontend unit tests, and type-checks (the unit tests too) and builds the frontend.

### IPC types

Rust serde types that cross IPC derive `ts_rs::TS`. `src/api.ts` imports and re-exports the generated types in `src/bindings`; frontend callers keep importing from `src/api.ts`.
After changing an IPC type, regenerate the bindings:

```bash
mise run bindings
```

Commit `src/bindings` with the Rust change. Do not edit the generated files. Include new IPC types with `#[derive(TS)]` and `#[ts(export)]`; use `#[ts(rename = "...")]` when the frontend name differs from Rust.
The integer mapping in `.cargo/config.toml` keeps IDs and counts as JavaScript numbers. String fields with a fixed set of values use `#[ts(type = "...")]`; update these annotations when the allowed values change.

```bash
mise exec -- node scripts/bindings.ts --check
```

The check generates into a temporary directory and fails for missing, changed, or obsolete bindings without changing `src/bindings`. CI runs it before Rust tests, because the export tests also write bindings.

```bash
mise exec -- npm run format
```

formats the TypeScript with Prettier (`.prettierrc.json`); `npm run lint` fails on unformatted files.

```bash
mise exec -- npx playwright install chromium
```

```bash
mise run e2e
```

`mise run e2e` runs the browser tests in `e2e/`: Vite serves the real frontend with the Tauri IPC replaced by a mock backend (`e2e/mock.ts`) over sample data (`e2e/fixtures.ts`), and Playwright drives it in Chromium. The app itself is not started and no real data is touched. Set `E2E_PORT` when several checkouts run the suite at once. `e2e/commands.test.ts` fails when `src/api.ts` gains a command the mock does not answer.

CI (`.github/workflows/ci.yml`) runs the lints, all tests and the e2e suite on Windows for every push and pull request to `master`.

### Dependency updates and audits

`renovate.json` configures weekly dependency updates (grouped non-major PRs and lockfile maintenance on Monday morning JST, with major updates, breaking Cargo 0.x minors, and pinned dependencies such as `fastembed`/`ort`, `webview2-com`/`windows`, and PDFium held behind the Dependency Dashboard). Enabling the Mend Renovate GitHub App and GitHub Dependabot alerts (with Dependency graph enabled) activates scheduled PRs and GitHub advisory alerts alongside OSV vulnerability alerts. `.github/workflows/dependency-audit.yml` runs `cargo-audit` and `npm audit` weekly on `ubuntu-latest` (and via `workflow_dispatch`).

### Summary quality

Measure a change to the summary prompt or its input before it lands. `crates/lattice-core/examples/summary_eval.rs` sends the summary model exactly what the app sends and grades the summaries that come back. Its module doc lists the commands and options. The first command copies a sample of a library's articles into an eval dir, reading the library read-only:

```bash
mise exec -- cargo run -p lattice-core --example summary_eval -- sample --dir <eval dir> --db <lattice.db>
```

Keep the eval dir outside the repository, because the article text it holds is copyrighted.

Build each version you compare, and summarize it under its own label. Use a judge from a different model family than the summarizer. To see the noise, summarize the same version twice under two labels. `report` also counts the summary items with a number the article lacks. It checks the numbers the same way the app does. For summaries that cite blocks, run `cites` too. `report` then counts the items whose cited blocks support them. For the measurement of the current prompt, see [design-review.md](design-review.md) §38 and §39.

## Conventions

- **UI text** lives in `src/i18n/ja.ts` (the key source) and `src/i18n/en.ts` (must match it). A Japanese literal in UI code fails `src/i18n/literals.test.ts`.
- **Japanese text** in the UI, docs, comments and prompts uses half-width alphanumerics and parentheses with no space between them and Japanese: `AIで最大100件の記事を要約する(後で読む)`. Spaces inside English names, code spans, URLs and Markdown syntax stay; the full rule and its exceptions are in `docs/agents/conventions.md`.
- **Backend messages** that reach the UI are codes: `msg!("code", name = value)` in Rust, with a `be.<code>` entry in both catalogs (checked by `src/i18n/backend.test.ts`).
- **Untrusted content.** Article text, pages and feed data are untrusted: the UI renders them as text only, and LLM providers get no tool that reaches files, commands or the network. Codex keeps a few tools of its own that its feature flags cannot remove; why they are harmless, and the test that holds Codex to them, are in `crates/lattice-core/src/codex.rs`.
- **Migrations** are append-only numbered files in `crates/lattice-core/db/migrations/`, each listed in `MIGRATIONS` (`crates/lattice-core/src/store.rs`). `crates/lattice-core/db/master.sql` is the schema they build, kept current by a test (regenerate with `UPDATE_MASTER_SQL=1 cargo test -p lattice-core master_sql`); a migration test should find its migration by content, not by index.

## Building

```bash
mise exec -- npm run tauri build
```

The installer is in `target/release/bundle/nsis/` and the executable is `target/release/lattice.exe`. Releases are cut from a tag by GitHub Actions; see [release.md](release.md).

The CLI can be installed from source:

```bash
mise exec -- cargo install --path crates/lattice-cli
```

The app icon is drawn in `src-tauri/icons/icon*.svg`: `icon.svg` for 64px and up, and its own pixel-grid source for each of 16, 24, 32 and 48px so the weave stays sharp. After editing them, regenerate the PNG / ICO / ICNS set and the title bar logo (`src/app/logo.svg`). The script also writes the debug build's blue copies (`src-tauri/icons/dev/icon.ico`, `src/app/logo-dev.svg`):

```bash
mise exec -- node scripts/icons.ts
```

## Project layout

| Path | Contents |
|---|---|
| `crates/lattice-core` | Domain logic without Tauri: fetching, extraction, storage, jobs, translation, search, chat, backup. |
| `crates/lattice-server` | The HTTP servers for the phone page and for MCP agents, and the operations that `lattice-cli` and the MCP server run (`ops.rs`). The app starts both servers, and `lattice-cli serve` starts the one for the phone page. |
| `crates/lattice-cli` | The `lattice-cli` command, built on `lattice-core` and `lattice-server`. |
| `src-tauri` | The Tauri app: commands, background runners, the in-app browser, pop-out windows. |
| `src` | The React frontend, one folder per feature (`library`, `reader`, `browser`, `chat`, `search`, `feeds`, `import`, `vocab`, `jobs`, `settings`), the app shell (`app`) and pane layout (`layout`), with shared UI parts in `ui` and helpers in `lib`. `api.ts` (the IPC client) and `main.tsx` stay at the top. |
| `src/i18n` | The UI text catalogs and the translation functions. |
| `src/mobile` | The phone page, built into `crates/lattice-server/mobile-dist` by `npm run build:overlay`. Under `mise run dev` it is rebuilt on every change, and a debug build serves it from disk: reload the phone to see a change. |
| `src/overlay` | The script injected into pages in the in-app browser (translation overlay, page snapshots, shortcut forwarding). |
| `src/lib/keymap.ts` | The key table and the one key state machine, shared by the app and the overlay. |
| `src/docnav` | Keyboard reading of a document (labels, caret, find), shared by the Reader and the overlay. |
| `src/vim` | The Vim editor for the chat input and notes, and the vimrc parser. |
| `e2e` | Browser tests: the mock backend, sample data and Playwright specs. |
| `infra/r2` | Terraform for the R2 backup bucket. |
| `scripts` | Version bump, license list, i18n extraction, icon generation. |

## Design notes

- [design-review.md](design-review.md): design decisions per feature (in Japanese).
- [roadmap.md](roadmap.md): what is done and what is planned (in Japanese).
- [release.md](release.md): versioning, signing and publishing.
- [authenticode.md](authenticode.md): Windows code signing (deferred): options, SignPath requirements and a workflow design.
