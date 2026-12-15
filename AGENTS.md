# Agent Instructions

This repository contains Lattice, a local-first Windows desktop app (Tauri 2 + React 19) for collecting, reading, translating, searching and learning from technical content.

Before any work in this repository, read:

- `docs/agents/repository.md`: product scope, architecture and where the other docs are
- `docs/agents/commands.md`: build, lint and test commands, and their traps
- `docs/agents/conventions.md`: rules for code, UI text, Japanese text, migrations, docs and untrusted content

Read these when the work touches their subject:

- `docs/agents/tauri-commands.md` when adding or changing a Tauri command
- `.claude/skills/verify/SKILL.md` when checking the real app, CLI, phone server or PDF assets beyond the mock E2E
- `docs/release.md` when cutting a release

Run every tool through `mise exec --` or a `mise run` task. Do not rewrite unrelated code, generated files or user changes.
