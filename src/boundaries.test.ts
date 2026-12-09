// Enforces the layer and bundle boundaries (design-review §44 D6).
// Imports are parsed with TypeScript's own AST and resolved against disk so relative paths cannot hide a cross-layer edge.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import ts from "typescript";

const SRC_ROOT = path.resolve("src");

type Layer = "types" | "pure" | "shared-ui" | "ipc" | "shell" | "feature" | "app";
type Bundle = "overlay" | "pdfview" | "mobile";
type Area = Layer | Bundle;

const LAYER_RANK: Record<Layer, number> = {
  types: 0,
  pure: 1,
  "shared-ui": 2,
  ipc: 3,
  shell: 4,
  feature: 5,
  app: 6,
};

const TOP_TO_AREA: Record<string, Area | "asset"> = {
  bindings: "types",
  i18n: "pure",
  lib: "pure",
  docnav: "pure",
  ui: "shared-ui",
  "api.ts": "ipc",
  queries: "ipc",
  layout: "shell",
  shell: "shell",
  browser: "feature",
  chat: "feature",
  feeds: "feature",
  import: "feature",
  jobs: "feature",
  knowledge: "feature",
  library: "feature",
  reader: "feature",
  search: "feature",
  settings: "feature",
  vim: "feature",
  vocab: "feature",
  workbench: "feature",
  app: "app",
  "main.tsx": "app",
  overlay: "overlay",
  pdfview: "pdfview",
  mobile: "mobile",
  "theme.css": "asset",
  "tokens.css": "asset",
  "vite-env.d.ts": "asset",
};

/**
 * Permitted one-way feature-to-feature imports (must stay acyclic; tested below).
 * Existing reverse edges live in KNOWN_VIOLATIONS until their slice removes them.
 */
const ALLOWED_FEATURE_EDGES: Record<string, readonly string[]> = {
  browser: ["reader", "library"],
  chat: ["library", "vim"],
  feeds: [],
  import: ["library"],
  jobs: ["settings"],
  knowledge: ["vocab"],
  library: ["feeds", "workbench"],
  reader: ["vocab", "vim"],
  search: ["library"],
  settings: ["browser", "chat", "feeds", "reader", "vim"],
  vim: [],
  vocab: [],
  workbench: ["vim"],
};

const FORBIDDEN_PACKAGES_FOR_BUNDLES: Record<Bundle, readonly string[]> = {
  overlay: ["@tauri-apps/", "react", "react-dom", "@tanstack/", "zustand"],
  pdfview: ["@tauri-apps/", "react", "react-dom", "@tanstack/", "zustand"],
  mobile: ["@tauri-apps/", "@tanstack/", "zustand"],
};

const FORBIDDEN_PACKAGES_FOR_LOWER_LAYERS: Record<"types" | "pure" | "shared-ui", readonly string[]> = {
  types: ["@tauri-apps/", "@tanstack/", "zustand", "react", "react-dom"],
  pure: ["@tauri-apps/", "@tanstack/", "zustand", "react", "react-dom"],
  "shared-ui": ["@tauri-apps/", "@tanstack/", "zustand"],
};

const BUNDLE_ALLOWED_AREAS: Record<Bundle, ReadonlySet<Area | "asset">> = {
  overlay: new Set(["overlay", "types", "pure"]),
  pdfview: new Set(["pdfview", "types", "pure"]),
  mobile: new Set(["mobile", "types", "pure", "shared-ui", "asset"]),
};

/**
 * Known violations present before slice 1. Each entry must disappear as its slice lands;
 * adding a new violation or leaving a fixed one here fails the test.
 */
const KNOWN_VIOLATIONS = new Set<string>([
  // Layer direction (existing cycles & lower layers reaching into higher layers)
  "layer: src/api.ts -> src/layout/tabDrag.ts (ipc -> shell)",
  "layer: src/docnav/controller.ts -> src/vocab/vocab.ts (pure -> feature)",
  "layer: src/layout/DocArea.tsx -> src/app/TitleBar.tsx (shell -> app)",
  "layer: src/layout/layout.ts -> src/import/ImportView.tsx (shell -> feature)",
  "layer: src/layout/layout.ts -> src/reader/Reader.tsx (shell -> feature)",
  "layer: src/layout/layout.ts -> src/reader/mixed.ts (shell -> feature)",
  "layer: src/layout/layout.ts -> src/settings/sections.tsx (shell -> feature)",
  "layer: src/lib/keymap.ts -> src/layout/panes.ts (pure -> shell)",
  "layer: src/lib/prefs.ts -> src/api.ts (pure -> ipc)",
  "layer: src/reader/Reader.tsx -> src/app/useScreen.ts (feature -> app)",
  "layer: src/reader/Reader.tsx -> src/overlay/logic.ts (feature -> overlay)",
  "layer: src/reader/mixed.ts -> src/overlay/logic.ts (feature -> overlay)",
  "layer: src/settings/SettingsView.tsx -> src/app/Update.tsx (feature -> app)",
  "layer: src/ui/Favicon.tsx -> src/api.ts (shared-ui -> ipc)",
  // Feature-to-feature edges outside the DAG
  "feature: src/chat/ChatPane.tsx -> src/settings/providers.ts (chat -> settings)",
  "feature: src/chat/ModelMenu.tsx -> src/settings/providers.ts (chat -> settings)",
  "feature: src/library/PathView.tsx -> src/reader/useStickies.ts (library -> reader)",
  "feature: src/reader/BlockView.tsx -> src/search/search.ts (reader -> search)",
  "feature: src/reader/CompanionPanel.tsx -> src/library/GroupPicker.tsx (reader -> library)",
  "feature: src/reader/CompanionPanel.tsx -> src/library/library.ts (reader -> library)",
  "feature: src/reader/LearnPane.tsx -> src/search/SearchPane.tsx (reader -> search)",
  "feature: src/reader/StickyColumn.tsx -> src/chat/chat.ts (reader -> chat)",
  "feature: src/reader/StickyColumn.tsx -> src/chat/sendKey.ts (reader -> chat)",
  "feature: src/reader/stickies.ts -> src/chat/chat.ts (reader -> chat)",
  // Separate bundle direct boundary violations
  "bundle: src/mobile/App.tsx -> src/library/library.ts (mobile -> feature)",
  "bundle: src/mobile/App.tsx -> src/reader/useReadingPlace.ts (mobile -> feature)",
  "bundle: src/mobile/ArticlePage.tsx -> src/overlay/logic.ts (mobile -> overlay)",
  "bundle: src/mobile/ArticlePage.tsx -> src/reader/BlockView.tsx (mobile -> feature)",
  "bundle: src/mobile/ArticlePage.tsx -> src/reader/mixed.ts (mobile -> feature)",
  "bundle: src/mobile/ArticlePage.tsx -> src/reader/passage.ts (mobile -> feature)",
  "bundle: src/mobile/ArticlePage.tsx -> src/reader/stickies.ts (mobile -> feature)",
  "bundle: src/mobile/ArticlePage.tsx -> src/reader/useReadingPlace.ts (mobile -> feature)",
  "bundle: src/mobile/ArticlePage.tsx -> src/vocab/vocab.ts (mobile -> feature)",
  "bundle: src/mobile/ChatPage.tsx -> src/chat/chat.ts (mobile -> feature)",
  "bundle: src/mobile/FilterSheet.tsx -> src/library/library.ts (mobile -> feature)",
  "bundle: src/mobile/ListPage.tsx -> src/library/library.ts (mobile -> feature)",
  "bundle: src/mobile/ListPage.tsx -> src/library/rowMeta.tsx (mobile -> feature)",
  "bundle: src/mobile/ListPage.tsx -> src/library/studySites.ts (mobile -> feature)",
  "bundle: src/mobile/Stickies.tsx -> src/reader/passage.ts (mobile -> feature)",
  "bundle: src/mobile/Stickies.tsx -> src/reader/stickies.ts (mobile -> feature)",
  "bundle: src/mobile/chatScope.ts -> src/library/library.ts (mobile -> feature)",
  "bundle: src/mobile/client.ts -> src/reader/mixed.ts (mobile -> feature)",
  "bundle: src/mobile/list.ts -> src/library/library.ts (mobile -> feature)",
  "bundle: src/mobile/main.tsx -> src/reader/useReadingPlace.ts (mobile -> feature)",
  "bundle: src/overlay/index.ts -> src/api.ts (overlay -> ipc)",
  "bundle: src/overlay/index.ts -> src/vocab/vocab.ts (overlay -> feature)",
  "bundle: src/pdfview/index.ts -> src/api.ts (pdfview -> ipc)",
  // Lower layers using React or Tauri runtime packages
  "pkg: src/i18n/index.ts -> react (pure)",
  "pkg: src/lib/dirty.ts -> react (pure)",
  "pkg: src/lib/keys.ts -> react (pure)",
  "pkg: src/lib/pdfProgress.ts -> @tauri-apps/api/event (pure)",
  "pkg: src/lib/pdfProgress.ts -> react (pure)",
  "pkg: src/lib/prefs.ts -> react (pure)",
  "pkg: src/lib/useLatest.ts -> react (pure)",
  "pkg: src/ui/Favicon.tsx -> @tauri-apps/api/event (shared-ui)",
]);

/**
 * Existing transitive runtime reaches from separate bundles into disallowed areas or packages.
 * Every reached module is classified by D6 area, so any new PC-only module pulled through an existing
 * exception (e.g. library -> workbench) fails immediately.
 */
const KNOWN_TRANSITIVE_LEAKS = new Set<string>([
  "overlay -> src/vocab/vocab.ts (feature)",
  "mobile -> src/api.ts (ipc)",
  "mobile -> pkg:@tauri-apps/api/core",
  "mobile -> src/chat/chat.ts (feature)",
  "mobile -> src/library/groups.ts (feature)",
  "mobile -> src/library/library.ts (feature)",
  "mobile -> src/library/rowMeta.tsx (feature)",
  "mobile -> src/library/scopes.ts (feature)",
  "mobile -> src/library/studySites.ts (feature)",
  "mobile -> src/overlay/dom.ts (overlay)",
  "mobile -> src/overlay/logic.ts (overlay)",
  "mobile -> src/reader/BlockView.tsx (feature)",
  "mobile -> src/reader/mixed.ts (feature)",
  "mobile -> src/reader/passage.ts (feature)",
  "mobile -> src/reader/stickies.ts (feature)",
  "mobile -> src/reader/useReadingPlace.ts (feature)",
  "mobile -> src/search/search.ts (feature)",
  "mobile -> src/vocab/vocab.ts (feature)",
]);

type ParsedImport = { kind: "static"; spec: string; typeOnly: boolean } | { kind: "dynamic-unresolved"; text: string };

function walkSourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...walkSourceFiles(full));
    } else if (/\.(ts|tsx)$/.test(entry.name) && !entry.name.endsWith(".test.ts")) {
      out.push(full);
    }
  }
  return out.sort();
}

function toRel(absPath: string): string {
  return path.relative(path.dirname(SRC_ROOT), absPath).replaceAll("\\", "/");
}

function topSegment(relPath: string): string {
  const parts = relPath.split("/");
  return parts[1] ?? "";
}

function parseImports(absPath: string): ParsedImport[] {
  const sourceText = readFileSync(absPath, "utf8");
  const sf = ts.createSourceFile(absPath, sourceText, ts.ScriptTarget.Latest, false);
  const out: ParsedImport[] = [];
  const visit = (node: ts.Node) => {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      // Only a declaration-level `import type` is guaranteed to emit no side-effect import under Vite/TS.
      // Per-specifier `import { type Foo }` can leave `import "..."` behind and is treated as a runtime import.
      const typeOnly = !!node.importClause && node.importClause.phaseModifier === ts.SyntaxKind.TypeKeyword;
      out.push({ kind: "static", spec: node.moduleSpecifier.text, typeOnly });
    } else if (ts.isExportDeclaration(node) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
      const typeOnly = node.isTypeOnly;
      out.push({ kind: "static", spec: node.moduleSpecifier.text, typeOnly });
    } else if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
      const arg = node.arguments[0];
      if (arg && (ts.isStringLiteral(arg) || ts.isNoSubstitutionTemplateLiteral(arg))) {
        out.push({ kind: "static", spec: arg.text, typeOnly: false });
      } else {
        out.push({ kind: "dynamic-unresolved", text: node.getText(sf) });
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return out;
}

function resolveRelative(fromAbs: string, spec: string): string | null {
  const base = path.resolve(path.dirname(fromAbs), spec);
  const candidates = [base, `${base}.ts`, `${base}.tsx`, path.join(base, "index.ts"), path.join(base, "index.tsx")];
  for (const c of candidates) {
    if (existsSync(c) && statSync(c).isFile()) {
      return c;
    }
  }
  return null;
}

function matchesPackage(spec: string, patterns: readonly string[]): boolean {
  return patterns.some((p) => (p.endsWith("/") ? spec.startsWith(p) : spec === p || spec.startsWith(`${p}/`)));
}

test("every top-level entry under src/ is classified in TOP_TO_AREA", () => {
  const unknown = readdirSync(SRC_ROOT)
    .filter((name) => !name.endsWith(".test.ts") && !(name in TOP_TO_AREA))
    .sort();
  assert.deepEqual(unknown, [], "classify new src/ directories or files in src/boundaries.test.ts");
});

test("ALLOWED_FEATURE_EDGES is acyclic", () => {
  const state = new Map<string, "visiting" | "done">();
  const stack: string[] = [];
  const visit = (node: string) => {
    const s = state.get(node);
    if (s === "done") {
      return;
    }
    if (s === "visiting") {
      const cycle = [...stack.slice(stack.indexOf(node)), node].join(" -> ");
      assert.fail(`cycle in ALLOWED_FEATURE_EDGES: ${cycle}`);
    }
    state.set(node, "visiting");
    stack.push(node);
    for (const next of ALLOWED_FEATURE_EDGES[node] ?? []) {
      visit(next);
    }
    stack.pop();
    state.set(node, "done");
  };
  for (const feat of Object.keys(ALLOWED_FEATURE_EDGES)) {
    visit(feat);
  }
});

test("layer direction, feature DAG, and separate bundle boundaries hold", () => {
  const files = walkSourceFiles(SRC_ROOT);
  assert.ok(files.length > 100, "scanned src/ files");
  const actual = new Set<string>();

  for (const file of files) {
    const fromRel = toRel(file);
    const fromTop = topSegment(fromRel);
    const fromArea = TOP_TO_AREA[fromTop];
    assert.ok(fromArea, `unclassified source file: ${fromRel}`);
    if (fromArea === "asset") {
      continue;
    }

    for (const imp of parseImports(file)) {
      if (imp.kind === "dynamic-unresolved") {
        actual.add(`dynamic: ${fromRel} -> ${imp.text}`);
        continue;
      }
      if (!imp.spec.startsWith(".")) {
        if (fromArea === "overlay" || fromArea === "pdfview" || fromArea === "mobile") {
          if (matchesPackage(imp.spec, FORBIDDEN_PACKAGES_FOR_BUNDLES[fromArea])) {
            actual.add(`pkg: ${fromRel} -> ${imp.spec} (${fromArea})`);
          }
        } else if (fromArea === "types" || fromArea === "pure" || fromArea === "shared-ui") {
          if (matchesPackage(imp.spec, FORBIDDEN_PACKAGES_FOR_LOWER_LAYERS[fromArea])) {
            actual.add(`pkg: ${fromRel} -> ${imp.spec} (${fromArea})`);
          }
        }
        continue;
      }

      const resolved = resolveRelative(file, imp.spec);
      assert.ok(resolved, `unresolved relative import in ${fromRel}: ${imp.spec}`);
      const toRelPath = toRel(resolved);
      if (toRelPath.endsWith(".css")) {
        // Style imports are checked separately once CSS Modules land; allow theme.css / feature CSS here.
        continue;
      }
      const toTop = topSegment(toRelPath);
      const toArea = TOP_TO_AREA[toTop];
      assert.ok(toArea, `unclassified target: ${toRelPath}`);

      if (fromTop === toTop) {
        continue;
      }

      if (fromArea === "overlay" || fromArea === "pdfview" || fromArea === "mobile") {
        if (!BUNDLE_ALLOWED_AREAS[fromArea].has(toArea)) {
          actual.add(`bundle: ${fromRel} -> ${toRelPath} (${fromArea} -> ${toArea})`);
        }
        continue;
      }

      if (toArea === "asset") {
        continue;
      }

      if (toArea === "overlay" || toArea === "pdfview" || toArea === "mobile") {
        actual.add(`layer: ${fromRel} -> ${toRelPath} (${fromArea} -> ${toArea})`);
        continue;
      }

      const fromRank = LAYER_RANK[fromArea];
      const toRank = LAYER_RANK[toArea];
      if (fromRank < toRank) {
        actual.add(`layer: ${fromRel} -> ${toRelPath} (${fromArea} -> ${toArea})`);
      } else if (fromArea === "feature" && toArea === "feature") {
        const allowed = ALLOWED_FEATURE_EDGES[fromTop] ?? [];
        if (!allowed.includes(toTop)) {
          actual.add(`feature: ${fromRel} -> ${toRelPath} (${fromTop} -> ${toTop})`);
        }
      }
    }
  }

  const unexpected = [...actual].filter((v) => !KNOWN_VIOLATIONS.has(v)).sort();
  const stale = [...KNOWN_VIOLATIONS].filter((v) => !actual.has(v)).sort();
  assert.deepEqual(unexpected, [], `new boundary violation(s):\n${unexpected.join("\n")}`);
  assert.deepEqual(stale, [], `fixed violation(s) still listed in KNOWN_VIOLATIONS (remove them):\n${stale.join("\n")}`);
});

test("separate bundles do not transitively pull disallowed areas or PC-only packages", () => {
  const entries: { bundle: Bundle; entry: string }[] = [
    { bundle: "overlay", entry: "src/overlay/index.ts" },
    { bundle: "pdfview", entry: "src/pdfview/index.ts" },
    { bundle: "mobile", entry: "src/mobile/main.tsx" },
  ];

  const actual = new Set<string>();
  const chains = new Map<string, string>();
  for (const { bundle, entry } of entries) {
    const allowedAreas = BUNDLE_ALLOWED_AREAS[bundle];
    const visited = new Set<string>();
    const queue: { abs: string; chain: string[] }[] = [{ abs: path.resolve(entry), chain: [entry] }];
    while (queue.length > 0) {
      const cur = queue.shift()!;
      const curRel = toRel(cur.abs);
      if (visited.has(curRel)) {
        continue;
      }
      visited.add(curRel);
      for (const imp of parseImports(cur.abs)) {
        if (imp.kind === "dynamic-unresolved") {
          const key = `${bundle} -> dynamic:${imp.text}`;
          actual.add(key);
          chains.set(key, [...cur.chain, imp.text].join(" -> "));
          continue;
        }
        if (imp.typeOnly) {
          continue;
        }
        if (!imp.spec.startsWith(".")) {
          if (matchesPackage(imp.spec, FORBIDDEN_PACKAGES_FOR_BUNDLES[bundle])) {
            const key = `${bundle} -> pkg:${imp.spec}`;
            actual.add(key);
            chains.set(key, [...cur.chain, `pkg:${imp.spec}`].join(" -> "));
          }
          continue;
        }
        const resolved = resolveRelative(cur.abs, imp.spec);
        if (!resolved) {
          continue;
        }
        const nextRel = toRel(resolved);
        if (nextRel.endsWith(".css")) {
          continue;
        }
        const nextArea = TOP_TO_AREA[topSegment(nextRel)];
        assert.ok(nextArea, `unclassified transitive target: ${nextRel}`);
        const nextChain = [...cur.chain, nextRel];
        if (!allowedAreas.has(nextArea)) {
          const key = `${bundle} -> ${nextRel} (${nextArea})`;
          actual.add(key);
          if (!chains.has(key)) {
            chains.set(key, nextChain.join(" -> "));
          }
        }
        if (nextRel.endsWith(".ts") || nextRel.endsWith(".tsx")) {
          queue.push({ abs: resolved, chain: nextChain });
        }
      }
    }
  }

  const unexpected = [...actual].filter((v) => !KNOWN_TRANSITIVE_LEAKS.has(v)).sort();
  const stale = [...KNOWN_TRANSITIVE_LEAKS].filter((v) => !actual.has(v)).sort();
  assert.deepEqual(unexpected, [], `new transitive runtime leak(s):\n${unexpected.map((k) => `${k}  [via ${chains.get(k)}]`).join("\n")}`);
  assert.deepEqual(stale, [], `fixed leak(s) still listed in KNOWN_TRANSITIVE_LEAKS (remove them):\n${stale.join("\n")}`);
});
