// Enforces CSS layer, token, and theme invariants (design-review §44 D8).
import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";

const SRC_ROOT = path.resolve("src");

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

/** Extracts top-level statements/rule headers outside `{ ... }` blocks. */
function topLevelHeaders(css: string): string[] {
  const clean = stripComments(css);
  const headers: string[] = [];
  let depth = 0;
  let buf = "";
  for (let i = 0; i < clean.length; i++) {
    const ch = clean[i];
    if (ch === "{") {
      if (depth === 0) {
        const header = buf.trim();
        if (header) {
          headers.push(header);
        }
        buf = "";
      }
      depth++;
    } else if (ch === "}") {
      depth--;
    } else if (ch === ";" && depth === 0) {
      const stmt = buf.trim();
      if (stmt) {
        headers.push(`${stmt};`);
      }
      buf = "";
    } else if (depth === 0) {
      buf += ch;
    }
  }
  return headers;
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

test("every src CSS file wraps rules in @layer (except @import, @property, and CodeMirror overrides) and avoids light-dark()", () => {
  const files = walkCss(SRC_ROOT);
  assert.ok(files.length >= 8, "found src CSS files");

  for (const file of files) {
    const rel = path.relative(path.dirname(SRC_ROOT), file).replaceAll("\\", "/");
    const css = readFileSync(file, "utf8");
    assert.doesNotMatch(css, /\blight-dark\(/, `${rel} must not use light-dark() (iOS < 17.4 compatibility)`);

    for (const header of topLevelHeaders(css)) {
      if (header.startsWith("@layer") || header.startsWith("@import") || header.startsWith("@property")) {
        continue;
      }
      // CodeMirror injects unlayered runtime styles, so `.cm-*` overrides intentionally stay outside @layer.
      if (rel === "src/app/App.css" && header.includes(".cm-")) {
        continue;
      }
      assert.fail(`${rel} has an unlayered top-level CSS rule: ${header}`);
    }
  }
});

test("mobile bundle imports tokens.css rather than desktop theme.css", () => {
  const mobileMain = readFileSync(path.join(SRC_ROOT, "mobile", "main.tsx"), "utf8");
  assert.match(mobileMain, /import\s+["']\.\.\/tokens\.css["'];/);
  assert.doesNotMatch(mobileMain, /import\s+["']\.\.\/theme\.css["'];/);
});
