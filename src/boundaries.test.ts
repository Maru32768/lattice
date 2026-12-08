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
  // Lower layers using Tauri runtime packages
  "pkg: src/lib/pdfProgress.ts -> @tauri-apps/api/event (pure)",
  "pkg: src/ui/Favicon.tsx -> @tauri-apps/api/event (shared-ui)",
]);

/** Existing transitive runtime leak from a separate bundle into PC-only modules/packages. */
const KNOWN_TRANSITIVE_LEAKS = new Set<string>([
  "mobile: src/mobile/main.tsx -> src/reader/useReadingPlace.ts -> src/reader/mixed.ts -> src/lib/prefs.ts -> src/api.ts",
  "mobile: src/mobile/main.tsx -> src/reader/useReadingPlace.ts -> src/reader/mixed.ts -> src/lib/prefs.ts -> src/api.ts -> pkg:@tauri-apps/api/core",
]);

interface ParsedImport {
  spec: string;
  typeOnly: boolean;
}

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
  const sf = ts.createSourceFile(absPath, readFileSync(absPath, "utf8"), ts.ScriptTarget.Latest, false);
  const out: ParsedImport[] = [];
  const visit = (node: ts.Node) => {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      const c = node.importClause;
      const typeOnly =
        !!c &&
        (c.phaseModifier === ts.SyntaxKind.TypeKeyword ||
          (!c.name &&
            !!c.namedBindings &&
            ts.isNamedImports(c.namedBindings) &&
            c.namedBindings.elements.length > 0 &&
            c.namedBindings.elements.every((e) => e.isTypeOnly)));
      out.push({ spec: node.moduleSpecifier.text, typeOnly });
    } else if (ts.isExportDeclaration(node) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
      const typeOnly =
        node.isTypeOnly ||
        (!!node.exportClause &&
          ts.isNamedExports(node.exportClause) &&
          node.exportClause.elements.length > 0 &&
          node.exportClause.elements.every((e) => e.isTypeOnly));
      out.push({ spec: node.moduleSpecifier.text, typeOnly });
    } else if (
      ts.isCallExpression(node) &&
      node.expression.kind === ts.SyntaxKind.ImportKeyword &&
      node.arguments.length === 1 &&
      ts.isStringLiteral(node.arguments[0])
    ) {
      out.push({ spec: node.arguments[0].text, typeOnly: false });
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
      if (!imp.spec.startsWith(".")) {
        if (fromArea === "overlay" || fromArea === "pdfview" || fromArea === "mobile") {
          if (matchesPackage(imp.spec, FORBIDDEN_PACKAGES_FOR_BUNDLES[fromArea])) {
            actual.add(`pkg: ${fromRel} -> ${imp.spec} (${fromArea})`);
          }
        } else if (
          (fromArea === "types" || fromArea === "pure" || fromArea === "shared-ui") &&
          matchesPackage(imp.spec, ["@tauri-apps/", "@tanstack/", "zustand"])
        ) {
          actual.add(`pkg: ${fromRel} -> ${imp.spec} (${fromArea})`);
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

test("separate bundles do not transitively pull PC-only IPC, query, or store runtimes", () => {
  const entries: { bundle: Bundle; entry: string; forbiddenFiles: (rel: string) => boolean }[] = [
    {
      bundle: "overlay",
      entry: "src/overlay/index.ts",
      forbiddenFiles: (rel) =>
        rel === "src/api.ts" ||
        rel.startsWith("src/queries/") ||
        rel.startsWith("src/shell/") ||
        rel.startsWith("src/app/") ||
        rel.startsWith("src/knowledge/") ||
        (rel.startsWith("src/vocab/") && rel !== "src/vocab/vocab.ts"),
    },
    {
      bundle: "pdfview",
      entry: "src/pdfview/index.ts",
      forbiddenFiles: (rel) =>
        rel === "src/api.ts" ||
        rel.startsWith("src/queries/") ||
        rel.startsWith("src/shell/") ||
        rel.startsWith("src/app/") ||
        rel.startsWith("src/vocab/") ||
        rel.startsWith("src/knowledge/"),
    },
    {
      bundle: "mobile",
      entry: "src/mobile/main.tsx",
      forbiddenFiles: (rel) =>
        rel === "src/api.ts" || rel.startsWith("src/queries/") || rel.startsWith("src/shell/") || rel.startsWith("src/app/") || rel.startsWith("src/layout/"),
    },
  ];

  const actual = new Set<string>();
  for (const { bundle, entry, forbiddenFiles } of entries) {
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
        if (imp.typeOnly) {
          continue;
        }
        if (!imp.spec.startsWith(".")) {
          if (matchesPackage(imp.spec, FORBIDDEN_PACKAGES_FOR_BUNDLES[bundle])) {
            actual.add(`${bundle}: ${[...cur.chain, `pkg:${imp.spec}`].join(" -> ")}`);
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
        const nextChain = [...cur.chain, nextRel];
        if (forbiddenFiles(nextRel)) {
          actual.add(`${bundle}: ${nextChain.join(" -> ")}`);
        }
        if (nextRel.endsWith(".ts") || nextRel.endsWith(".tsx")) {
          queue.push({ abs: resolved, chain: nextChain });
        }
      }
    }
  }

  const unexpected = [...actual].filter((v) => !KNOWN_TRANSITIVE_LEAKS.has(v)).sort();
  const stale = [...KNOWN_TRANSITIVE_LEAKS].filter((v) => !actual.has(v)).sort();
  assert.deepEqual(unexpected, [], `new transitive runtime leak(s):\n${unexpected.join("\n")}`);
  assert.deepEqual(stale, [], `fixed leak(s) still listed in KNOWN_TRANSITIVE_LEAKS (remove them):\n${stale.join("\n")}`);
});
