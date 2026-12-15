# Commands

Node and Rust versions are pinned in `mise.toml`; run every tool through `mise exec --` (or a `mise run` task).

```bash
mise run dev                  # app with hot reload (uses %APPDATA%\Lattice Dev)
mise run lint                 # overlay build, rustfmt --check, clippy -D warnings, oxlint, prettier --check, React Compiler check
mise run test                 # lint + cargo test --workspace + npm test + npm run build (typecheck incl. tests and scripts/)
mise run e2e                  # Playwright over the mock backend (needs `npx playwright install chromium` once)
mise exec -- npm run format   # Prettier
mise exec -- npm run tauri build
```

Single tests:

```bash
mise exec -- cargo test -p lattice-core <name_filter>
mise exec -- node --test src/chat/chat.test.ts          # frontend unit tests are node:test on .ts files
mise exec -- npx playwright test e2e/reader.spec.ts -g "<title>"
```

- `src-tauri` embeds `src-tauri/overlay-dist/overlay.js` and `src-tauri/pdfview-dist/*` via `include_str!`, and `crates/lattice-server` embeds `mobile-dist/*`, so run `npm run build:overlay` before building/clippy-ing those crates or `lattice-cli` (`mise run lint` and `npm run dev` do it).
- E2E specs read the Japanese UI (locale `ja-JP`); only `e2e/english.spec.ts` runs in English. Set `E2E_PORT` when several checkouts run the suite at once.
- If `lattice.exe` is running it locks the build output; stopping it is fine.
- Debug app and CLI builds use `%APPDATA%\Lattice Dev`; release builds use `%APPDATA%\Lattice`. Release and development libraries remain separate; older identifier-based folders are not migrated automatically. Saved data-folder selections, WebView2 profiles, caches, and logs are separate. GUI logs use `%LOCALAPPDATA%\Lattice Dev\logs` in debug and `%LOCALAPPDATA%\Lattice\logs` in release, including with custom libraries; old logs are preserved. Tauri identifiers use dev.marulabs.lattice; browser profiles are separate for each build. Portable logs stay in `data/logs`. Portable mode and CLI `--data-dir` overrides use their selected locations.
