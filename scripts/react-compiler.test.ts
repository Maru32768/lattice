import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { analyzeFile, diffPrunedAllowlist, inspectBoundaryProps, inspectMemoizedTargets } from "./react-compiler-check.ts";

test("Reader memoizes block pieces, mixed sentence selection, and the ReaderBlock list inside same-function guards", () => {
  const src = readFileSync("src/reader/Reader.tsx", "utf8");
  const results = inspectMemoizedTargets("src/reader/Reader.tsx", src, "Reader", [
    { kind: "call", callee: "buildBlockPieces" },
    { kind: "call", callee: "buildSelectedSentences" },
    { kind: "mapJsx", object: "blocks", jsxName: "ReaderBlock" },
  ]);
  for (const r of results) {
    assert.equal(r.ok, true, `${r.label}: ${r.reason ?? "failed"}`);
  }
});

test("App memo-guards DocAreaSection and passes no uncached fresh allocations to it", () => {
  const src = readFileSync("src/app/App.tsx", "utf8");
  const audit = inspectBoundaryProps("src/app/App.tsx", src, "App", "DocAreaSection");
  assert.equal(audit.jsxGuarded, true, "<DocAreaSection> must be cached and reused inside a React Compiler memo guard");
  assert.deepEqual(audit.unstableProps, [], `DocAreaSection must not receive uncached fresh allocations: ${audit.unstableProps.join(", ")}`);
});

test("detector catches a hook placed between Map/derived computations (minimal pre-fix Reader reproduction)", () => {
  const brokenReader = `
    import { useState } from "react";
    function buildBlockPieces(blocks: { id: number }[]) { return new Map(blocks.map((b) => [b.id, b.id])); }
    function buildSelectedSentences(blocks: { id: number }[], pieces: Map<number, number>, smart: boolean) { return smart ? pieces.size : blocks.length; }
    function ReaderBlock({ id }: { id: number }) { return <div>{id}</div>; }
    function useSmartMix() { const [on] = useState(true); return on; }
    export function Reader({ blocks, panelOpen }: { blocks: { id: number }[]; panelOpen: boolean }) {
      const pieces = buildBlockPieces(blocks);
      const smart = useSmartMix();
      const selected = buildSelectedSentences(blocks, pieces, smart);
      return <div data-open={panelOpen} data-n={selected}>{blocks.map((b) => <ReaderBlock key={b.id} id={b.id} />)}</div>;
    }
  `;
  const analysis = analyzeFile("virtual/BrokenReader.tsx", brokenReader);
  assert.ok(
    analysis.prunedScopes.some((p) => p.fnName === "Reader" && p.pass === "FlattenScopesWithHooksOrUseHIR"),
    "expected FlattenScopesWithHooksOrUseHIR pruned scope for hook placed after buildBlockPieces",
  );
  const results = inspectMemoizedTargets("virtual/BrokenReader.tsx", brokenReader, "Reader", [
    { kind: "call", callee: "buildBlockPieces" },
    { kind: "call", callee: "buildSelectedSentences" },
  ]);
  assert.equal(results[0].ok, false, "buildBlockPieces after which a hook runs must fail memo guard check (must not match a prior closed if)");
});

test("detector rejects a map whose callback is hoisted/cached while the .map() call itself runs outside a guard", () => {
  const unguardedMap = `
    import { useState } from "react";
    function Row({ id }: { id: number }) { return <span>{id}</span>; }
    function useExtra() { const [n] = useState(0); return n; }
    export function BrokenList({ items }: { items: { id: number }[] }) {
      const renderRow = (x: { id: number }) => <Row key={x.id} id={x.id} />;
      const rows = items.map(renderRow);
      const extra = useExtra();
      rows.push(<Row key={extra} id={extra} />);
      return <div>{rows}</div>;
    }
  `;
  const results = inspectMemoizedTargets("virtual/BrokenList.tsx", unguardedMap, "BrokenList", [{ kind: "mapJsx", object: "items", jsxName: "Row" }]);
  assert.equal(results[0].ok, false, "items.map(renderRow) running outside a cache guard must fail even when renderRow is hoisted/cached");
  assert.match(results[0].reason ?? "", /not cached and reused/, `expected guard failure (not missing target), got: ${results[0].reason}`);
});

test("detector does not mistake a prior closed if-guard for a guard wrapping the target call", () => {
  const afterClosedIf = `
    import { useState } from "react";
    function buildBlockPieces(blocks: { id: number }[]) { return new Map(blocks.map((b) => [b.id, b.id])); }
    function buildSelectedSentences(blocks: { id: number }[], pieces: Map<number, number>, smart: boolean) { return smart ? pieces.size : blocks.length; }
    function useSmartMix() { const [on] = useState(true); return on; }
    export function Reader({ blocks }: { blocks: { id: number }[] }) {
      const header = blocks.map((b) => b.id);
      const pieces = buildBlockPieces(blocks);
      const smart = useSmartMix();
      const selected = buildSelectedSentences(blocks, pieces, smart);
      return <div data-h={header.length} data-n={selected} />;
    }
  `;
  const results = inspectMemoizedTargets("virtual/AfterClosedIf.tsx", afterClosedIf, "Reader", [
    { kind: "call", callee: "buildBlockPieces" },
    { kind: "call", callee: "buildSelectedSentences" },
  ]);
  assert.equal(results[0].ok, false, "buildBlockPieces outside any enclosing guard must fail even immediately after a closed memo if-block");
});

test("boundary audit rejects uncached object/function props passed from a pruned scope (pre-fix renderPane / readerMatches reproduction)", () => {
  const brokenApp = `
    import { memo, useState } from "react";
    const DocAreaSection = memo(function DocAreaSection(_p: { matches?: { n: number }; renderPane: () => unknown }) { return <div />; });
    function useLateHook() { const [v] = useState(0); return v; }
    export function App({ count }: { count: number }) {
      const bag: { n: number } = { n: count };
      const renderPane = () => <span>{bag.n}</span>;
      const late = useLateHook();
      bag.n = count + late;
      const matches = count > 0 ? { n: bag.n } : undefined;
      return <DocAreaSection matches={matches} renderPane={renderPane} />;
    }
  `;
  const audit = inspectBoundaryProps("virtual/BrokenApp.tsx", brokenApp, "App", "DocAreaSection");
  assert.ok(
    audit.unstableProps.some((p) => p.startsWith("renderPane")),
    `expected renderPane to be flagged as unstable, got: ${audit.unstableProps.join(", ")}`,
  );
  assert.ok(
    audit.unstableProps.some((p) => p.startsWith("matches")),
    `expected matches to be flagged as unstable, got: ${audit.unstableProps.join(", ")}`,
  );
});

test("boundary audit catches unstable props passed through JSX spread attributes", () => {
  const spreadApp = `
    import { memo, useState } from "react";
    const DocAreaSection = memo(function DocAreaSection(_p: { matches?: { n: number }; renderPane: () => unknown }) { return <div />; });
    function useLateHook() { const [v] = useState(0); return v; }
    export function App({ count }: { count: number }) {
      const bag: { n: number } = { n: count };
      const renderPane = () => <span>{bag.n}</span>;
      const late = useLateHook();
      bag.n = count + late;
      const matches = count > 0 ? { n: bag.n } : undefined;
      return <DocAreaSection {...{ renderPane, matches }} />;
    }
  `;
  const audit = inspectBoundaryProps("virtual/SpreadApp.tsx", spreadApp, "App", "DocAreaSection");
  assert.ok(
    audit.unstableProps.some((p) => p.startsWith("renderPane")),
    `expected spread renderPane to be flagged, got: ${audit.unstableProps.join(", ")}`,
  );
  assert.ok(
    audit.unstableProps.some((p) => p.startsWith("matches")),
    `expected spread matches to be flagged, got: ${audit.unstableProps.join(", ")}`,
  );
});

test("pruned-scope ratchet counts duplicates per key instead of collapsing them in a Set", () => {
  const key = "src/example.tsx::Example::PruneAlwaysInvalidatingScopes::<>";
  const make = (startLine: number) => ({
    file: "src/example.tsx",
    fnName: "Example",
    fnLine: 1,
    pass: "PruneAlwaysInvalidatingScopes",
    startLine,
    endLine: startLine + 2,
    firstLine: "<>",
    key,
  });
  const allow = new Map([[key, 1]]);
  const doubled = diffPrunedAllowlist([make(10), make(30)], allow);
  assert.equal(doubled.unexpected.length, 1, "a second pruned scope sharing an allowlisted key must fail");
  assert.equal(doubled.unexpected[0].startLine, 30);
  assert.equal(doubled.stale.length, 0);

  const cleared = diffPrunedAllowlist([], allow);
  assert.equal(cleared.unexpected.length, 0);
  assert.deepEqual(cleared.stale, [{ key, allowed: 1, actual: 0 }]);
});
