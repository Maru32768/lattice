import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { transformSync } from "@babel/core";

function compileWithReactCompiler(file: string): string {
  const result = transformSync(readFileSync(file, "utf8"), {
    filename: file,
    babelrc: false,
    configFile: false,
    parserOpts: { plugins: ["typescript", "jsx"] },
    plugins: [["babel-plugin-react-compiler", { panicThreshold: "none" }]],
  });
  assert.ok(result?.code, `expected compiled code for ${file}`);
  return result.code;
}

/** Extracts the `if (...)` guard immediately preceding the last occurrence (call site) of `needle`. */
function guardBefore(code: string, needle: string): string {
  const at = code.lastIndexOf(needle);
  assert.ok(at >= 0, `expected ${needle} in compiled output`);
  const before = code.slice(Math.max(0, at - 1200), at);
  const matches = [...before.matchAll(/if\s*\(([^)]+)\)\s*\{/g)];
  assert.ok(matches.length > 0, `expected React Compiler memo guard before ${needle}`);
  return matches.at(-1)![1];
}

test("App memoizes DocAreaSection independently of drawer and overlay state", () => {
  const code = compileWithReactCompiler("src/app/App.tsx");
  const guard = guardBefore(code, "<DocAreaSection");
  for (const forbidden of ["drawerOpen", "pinned", "level", "facets", "cursor", "search", "widths", "ctxItems", "palette", "keySeq", "paneFocus"]) {
    assert.ok(!new RegExp(`\\b${forbidden}\\b`).test(guard), `DocAreaSection guard must not depend on ${forbidden}: ${guard}`);
  }
});

test("Reader memoizes block pieces, mixed sentence selection, and the ReaderBlock list", () => {
  const code = compileWithReactCompiler("src/reader/Reader.tsx");
  const piecesGuard = guardBefore(code, "buildBlockPieces(");
  assert.match(piecesGuard, /\$\[\d+\]/, "buildBlockPieces must be inside a React Compiler memo cache guard");
  const selectedGuard = guardBefore(code, "buildSelectedSentences(");
  assert.match(selectedGuard, /\$\[\d+\]/, "buildSelectedSentences must be inside a React Compiler memo cache guard");
  const blocksGuard = guardBefore(code, "<ReaderBlock");
  assert.match(blocksGuard, /\$\[\d+\]/, "ReaderBlock list must be inside a React Compiler memo cache guard");
});
