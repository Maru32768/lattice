// Fails when React Compiler skips a function or introduces a new silently pruned reactive scope
// (hook-split or always-invalidating). Run by `npm run lint`.
import { globSync, readFileSync } from "node:fs";
import { analyzeFile, diffPrunedAllowlist, type PrunedScopeEntry } from "./react-compiler-check.ts";

// Ratchet allowlist for pre-existing pruned scopes (exact count per key): new scopes fail lint; fixed scopes must be removed.
const PRUNED_SCOPE_ALLOWLIST = new Map<string, number>([
  ["src/app/App.tsx::App::FlattenScopesWithHooksOrUseHIR::const drawerActions = drawerStore.getState();", 1],
  [
    "src/app/App.tsx::App::PruneAlwaysInvalidatingScopes::tabs={panes(layout.root).flatMap((p, i) => p.tabs.map((tab) => ({ tab, label: labelOf(tab), pane: i + 1 })))}",
    1,
  ],
  ["src/app/App.tsx::App::PruneAlwaysInvalidatingScopes::const docAreaActionsRef = useLatest<DocAreaActions>({", 1],
  ["src/app/App.tsx::App::PruneAlwaysInvalidatingScopes::onToggle={() => setDrawerOpen((o) => !o)}", 1],
  ["src/app/McpApprovals.tsx::McpApprovals::FlattenScopesWithHooksOrUseHIR::const ask = waiting.at(0);", 1],
  ["src/app/McpApprovals.tsx::McpApprovals::PruneAlwaysInvalidatingScopes::<ConfirmDialog", 1],
  ["src/feeds/FeedsView.tsx::FeedsView::FlattenScopesWithHooksOrUseHIR::const lines = feedUrls(url);", 1],
  ["src/layout/TabStrip.tsx::TabStrip::FlattenScopesWithHooksOrUseHIR::const press = useRef<(TabDrag & { moved: boolean }) | null>(null);", 1],
  ["src/library/NavFolders.tsx::NavFolders::FlattenScopesWithHooksOrUseHIR::const tree = folderTree(feeds, folders, unread);", 1],
  [
    'src/library/PathView.tsx::ArticlePath::FlattenScopesWithHooksOrUseHIR::const headings = view.blocks.filter((b) => b.kind === "heading" && (b.attrs.level ?? 2) >= 2 && (b.attrs.level ?? 2) <= ',
    1,
  ],
  ["src/mobile/ArticlePage.tsx::ArticlePage::FlattenScopesWithHooksOrUseHIR::const asks = allAsks.filter((a) => a.article === id);", 1],
  ["src/mobile/ListPage.tsx::ListPage::FlattenScopesWithHooksOrUseHIR::const { base, rows } = visibleArticles(articles, view);", 1],
  ["src/mobile/ListPage.tsx::ListPage::PruneAlwaysInvalidatingScopes::<>", 1],
  ['src/mobile/ListPage.tsx::ListPage::PruneAlwaysInvalidatingScopes::<header className="m-bar m-find">', 1],
  [
    "src/reader/CompanionPanel.tsx::SummaryPane::FlattenScopesWithHooksOrUseHIR::export function SummaryPane({ onHeading, ...props }: SummaryProps & { onHeading?: (block: number) => void }) {",
    1,
  ],
  ["src/reader/CompanionPanel.tsx::SummaryPane::PruneAlwaysInvalidatingScopes::<>", 1],
  ['src/reader/Reader.tsx::Reader::FlattenScopesWithHooksOrUseHIR::const job = view.jobs.find((j) => j.type === "translate");', 1],
  ["src/reader/StickyColumn.tsx::StickyColumn::FlattenScopesWithHooksOrUseHIR::const cards = cardsOf(saved, asks, blocks);", 1],
  ["src/reader/StickyColumn.tsx::StickyDeck::FlattenScopesWithHooksOrUseHIR::const cards = cardsOf(saved, [], blocks);", 1],
  [
    "src/settings/InstructionSettings.tsx::InstructionSettings::FlattenScopesWithHooksOrUseHIR::const shown = FIELDS.filter(({ key }) => fields.includes(key));",
    1,
  ],
  [
    "src/settings/McpSettings.tsx::McpSettings::FlattenScopesWithHooksOrUseHIR::const loadError: McpError | null = mcpQuery.error != null ? { text: String(mcpQuery.error) } : null;",
    1,
  ],
  ["src/vocab/VocabView.tsx::VocabView::FlattenScopesWithHooksOrUseHIR::const shown = shownEntries(entries, query);", 1],
]);

const files = globSync("src/**/*.{ts,tsx}")
  .filter((f) => !f.endsWith(".test.ts") && !f.includes("overlay"))
  .sort();
const skipped: string[] = [];
const unexplained: string[] = [];
const allPruned: PrunedScopeEntry[] = [];
let compiled = 0;

for (const file of files) {
  const analysis = analyzeFile(file, readFileSync(file, "utf8"));
  compiled += analysis.compiled;
  skipped.push(...analysis.skipped);
  unexplained.push(...analysis.unexplainedPruned);
  allPruned.push(...analysis.prunedScopes);
}

const { unexpected, stale, matchedCount } = diffPrunedAllowlist(allPruned, PRUNED_SCOPE_ALLOWLIST);

let failed = false;
if (skipped.length > 0) {
  console.error(`React Compiler skipped ${skipped.length} function(s):\n${skipped.join("\n")}`);
  failed = true;
}
if (unexplained.length > 0) {
  console.error(`React Compiler prunedMemoBlocks > 0 without debugLogIRs pruned-scope (check compiler upgrade):\n${unexplained.join("\n")}`);
  failed = true;
}
if (unexpected.length > 0) {
  const lines = unexpected.map((e) => `  ${e.file}:${e.startLine}-${e.endLine} ${e.fnName} [${e.pass}] ${e.firstLine}\n    key: ${e.key}`);
  console.error(
    `React Compiler silently pruned ${unexpected.length} new reactive scope(s) (move hooks above computations or extract memoized helpers):\n${lines.join("\n")}`,
  );
  failed = true;
}
if (stale.length > 0) {
  const lines = stale.map((s) => `  ${s.key} (allowed=${s.allowed}, actual=${s.actual})`);
  console.error(`Update or remove fixed pruned-scope entry/entries in PRUNED_SCOPE_ALLOWLIST in scripts/react-compiler.ts:\n${lines.join("\n")}`);
  failed = true;
}
if (failed) {
  process.exit(1);
}
console.log(`React Compiler: ${compiled} functions compiled, none skipped, ${matchedCount} allowlisted pruned scopes`);
