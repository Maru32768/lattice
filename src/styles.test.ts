// Enforces CSS layer, token, and theme invariants (design-review §44 D8).
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import ts from "typescript";

const SRC_ROOT = path.resolve("src");
const DECLARED_LAYERS = ["reset", "tokens", "base", "ui", "features", "utilities", "overrides"] as const;
const DECLARED_LAYER_SET = new Set<string>(DECLARED_LAYERS);

function walkCss(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...walkCss(full));
    } else if (entry.name.endsWith(".css")) {
      out.push(full);
    }
  }
  return out.sort();
}

function stripComments(css: string): string {
  return css.replace(/\/\*[\s\S]*?\*\//g, "");
}

/** Extracts top-level statements and block headers outside `{ ... }` blocks. */
function topLevelHeaders(css: string): { kind: "stmt" | "block"; text: string }[] {
  const clean = stripComments(css);
  const headers: { kind: "stmt" | "block"; text: string }[] = [];
  let depth = 0;
  let buf = "";
  for (let i = 0; i < clean.length; i++) {
    const ch = clean[i];
    if (ch === "{") {
      if (depth === 0) {
        const header = buf.trim();
        if (header) {
          headers.push({ kind: "block", text: header });
        }
        buf = "";
      }
      depth++;
    } else if (ch === "}") {
      depth--;
    } else if (ch === ";" && depth === 0) {
      const stmt = buf.trim();
      if (stmt) {
        headers.push({ kind: "stmt", text: `${stmt};` });
      }
      buf = "";
    } else if (depth === 0) {
      buf += ch;
    }
  }
  return headers;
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

function parseTsRelativeImports(absPath: string): string[] {
  const sf = ts.createSourceFile(absPath, readFileSync(absPath, "utf8"), ts.ScriptTarget.Latest, false);
  const out: string[] = [];
  const visit = (node: ts.Node) => {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      const typeOnly = !!node.importClause && node.importClause.phaseModifier === ts.SyntaxKind.TypeKeyword;
      if (!typeOnly && node.moduleSpecifier.text.startsWith(".")) {
        out.push(node.moduleSpecifier.text);
      }
    } else if (ts.isExportDeclaration(node) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
      if (!node.isTypeOnly && node.moduleSpecifier.text.startsWith(".")) {
        out.push(node.moduleSpecifier.text);
      }
    } else if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
      const arg = node.arguments[0];
      if (arg && (ts.isStringLiteral(arg) || ts.isNoSubstitutionTemplateLiteral(arg)) && arg.text.startsWith(".")) {
        out.push(arg.text);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return out;
}

function parseCssRelativeImports(absPath: string): string[] {
  const clean = stripComments(readFileSync(absPath, "utf8"));
  const out: string[] = [];
  for (const m of clean.matchAll(/@import\s+(?:url\(\s*)?["']([^"']+)["']\s*\)?[^;]*;/g)) {
    const spec = m[1];
    if (spec.startsWith(".")) {
      out.push(spec);
    }
  }
  return out;
}

test("tokens.css declares the cascade layer order, single dark palette, and explicit color-scheme per theme", () => {
  const tokens = readFileSync(path.join(SRC_ROOT, "tokens.css"), "utf8");
  const theme = readFileSync(path.join(SRC_ROOT, "theme.css"), "utf8");

  assert.match(tokens, /@layer\s+reset,\s*tokens,\s*base,\s*ui,\s*features,\s*utilities,\s*overrides;/);
  assert.doesNotMatch(tokens, /prefers-color-scheme:\s*dark/, "dark theme is resolved in JS, not duplicated via media query");
  assert.doesNotMatch(theme, /prefers-color-scheme:\s*dark/, "theme.css must not duplicate dark palette");

  for (const [selector, scheme] of [
    [':root[data-theme="paper"]', "light"],
    [':root[data-theme="white"]', "light"],
    [':root[data-theme="sepia"]', "light"],
    [':root[data-theme="dark"]', "dark"],
  ] as const) {
    const idx = tokens.indexOf(selector);
    assert.notEqual(idx, -1, `missing ${selector} in tokens.css`);
    const braceStart = tokens.indexOf("{", idx);
    const braceEnd = tokens.indexOf("}", braceStart);
    const body = tokens.slice(braceStart, braceEnd);
    assert.match(body, new RegExp(`color-scheme:\\s*${scheme};`), `${selector} must declare color-scheme: ${scheme}`);
  }
});

test("every src CSS file uses only declared @layers (except @import, @property, and CodeMirror overrides) and avoids light-dark()", () => {
  const files = walkCss(SRC_ROOT);
  assert.ok(files.length >= 8, "found src CSS files");

  for (const file of files) {
    const rel = path.relative(path.dirname(SRC_ROOT), file).replaceAll("\\", "/");
    const css = readFileSync(file, "utf8");
    assert.doesNotMatch(css, /\blight-dark\(/, `${rel} must not use light-dark() (iOS < 17.4 compatibility)`);

    for (const header of topLevelHeaders(css)) {
      if (header.kind === "stmt" && header.text.startsWith("@import")) {
        continue;
      }
      if (header.kind === "stmt" && header.text.startsWith("@layer")) {
        const names = header.text
          .replace(/^@layer\s+/, "")
          .replace(/;$/, "")
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean);
        assert.ok(names.length > 0, `${rel} has empty @layer statement: ${header.text}`);
        for (const name of names) {
          assert.ok(DECLARED_LAYER_SET.has(name), `${rel} declares unknown layer "${name}"`);
        }
        continue;
      }
      if (header.kind === "block" && header.text.startsWith("@layer")) {
        const name = header.text.replace(/^@layer\b/, "").trim();
        assert.ok(DECLARED_LAYER_SET.has(name), `${rel} uses anonymous or undeclared layer block: ${header.text}`);
        continue;
      }
      if (header.kind === "block" && header.text.startsWith("@property")) {
        continue;
      }
      // CodeMirror injects unlayered runtime styles, so every selector in an unlayered rule must target `.cm-*`.
      if (rel === "src/app/App.css" && header.kind === "block") {
        const selectors = header.text.split(",").map((s) => s.trim());
        if (selectors.length > 0 && selectors.every((s) => s.includes(".cm-"))) {
          continue;
        }
      }
      assert.fail(`${rel} has an unlayered top-level CSS rule: ${header.text}`);
    }
  }
});

test("mobile import graph reaches tokens.css and never reaches desktop theme.css", () => {
  const entry = path.join(SRC_ROOT, "mobile", "main.tsx");
  const visited = new Set<string>();
  const reachedCss = new Set<string>();
  const queue = [entry];

  while (queue.length > 0) {
    const abs = queue.shift()!;
    const rel = path.relative(path.dirname(SRC_ROOT), abs).replaceAll("\\", "/");
    if (visited.has(rel)) {
      continue;
    }
    visited.add(rel);
    if (rel.endsWith(".css")) {
      reachedCss.add(rel);
      for (const spec of parseCssRelativeImports(abs)) {
        const next = resolveRelative(abs, spec);
        if (next) {
          queue.push(next);
        }
      }
    } else if (rel.endsWith(".ts") || rel.endsWith(".tsx")) {
      for (const spec of parseTsRelativeImports(abs)) {
        const next = resolveRelative(abs, spec);
        if (next) {
          queue.push(next);
        }
      }
    }
  }

  assert.ok(reachedCss.has("src/tokens.css"), `mobile graph must reach src/tokens.css (reached: ${[...reachedCss].join(", ")})`);
  assert.ok(!reachedCss.has("src/theme.css"), `mobile graph must not reach desktop src/theme.css (reached: ${[...reachedCss].join(", ")})`);
});

test("no .on state class remains in src CSS", () => {
  for (const file of walkCss(SRC_ROOT)) {
    const rel = path.relative(path.dirname(SRC_ROOT), file).replaceAll("\\", "/");
    const clean = stripComments(readFileSync(file, "utf8"));
    assert.doesNotMatch(clean, /\.on(?![\w-])/, `${rel} must use semantic attributes instead of .on`);
  }
});

test("CSS Modules use [name]_[local], unique basenames, no :global, and no hardcoded generated names", () => {
  for (const cfg of ["vite.config.ts", "vite.mobile.config.ts"]) {
    const text = readFileSync(path.resolve(cfg), "utf8");
    assert.match(text, /generateScopedName:\s*["']\[name\]_\[local\]["']/, `${cfg} must configure CSS Modules [name]_[local]`);
  }

  const modules = walkCss(SRC_ROOT).filter((f) => f.endsWith(".module.css"));
  const seenBase = new Map<string, string>();
  const generatedNames: { prefix: string; locals: Set<string>; source: string }[] = [];

  for (const file of modules) {
    const rel = path.relative(path.dirname(SRC_ROOT), file).replaceAll("\\", "/");
    const base = path.basename(file, ".module.css");
    assert.ok(!seenBase.has(base), `duplicate CSS Module basename "${base}": ${seenBase.get(base)} and ${rel}`);
    seenBase.set(base, rel);

    const clean = stripComments(readFileSync(file, "utf8"));
    assert.doesNotMatch(clean, /:global\b/, `${rel} must not use :global`);

    const locals = new Set<string>();
    for (const m of clean.matchAll(/\.([a-zA-Z_-][a-zA-Z0-9_-]*)/g)) {
      locals.add(m[1]);
    }
    generatedNames.push({ prefix: `${base}-module_`, locals, source: rel });
    generatedNames.push({ prefix: `${base}_`, locals, source: rel });
  }

  if (generatedNames.length > 0) {
    const walkAll = (dir: string): string[] => {
      const out: string[] = [];
      for (const e of readdirSync(dir, { withFileTypes: true })) {
        const p = path.join(dir, e.name);
        if (e.isDirectory()) {
          out.push(...walkAll(p));
        } else if (/\.(ts|tsx|css)$/.test(e.name) && !e.name.endsWith(".test.ts")) {
          out.push(p);
        }
      }
      return out;
    };
    for (const file of walkAll(SRC_ROOT)) {
      const rel = path.relative(path.dirname(SRC_ROOT), file).replaceAll("\\", "/");
      if (rel.endsWith(".module.css")) {
        continue;
      }
      const text = readFileSync(file, "utf8");
      for (const mod of generatedNames) {
        for (const local of mod.locals) {
          const gen = `${mod.prefix}${local}`;
          assert.ok(!text.includes(gen), `${rel} hardcodes generated CSS Module class "${gen}" from ${mod.source}`);
        }
      }
    }
  }
});
