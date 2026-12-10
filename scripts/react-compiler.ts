// Fails when React Compiler skips a function or introduces a new silently pruned reactive scope
// (hook-split or always-invalidating). Run by `npm run lint`.
import { globSync, readFileSync } from "node:fs";
import { analyzeFile, type PrunedScopeEntry } from "./react-compiler-check.ts";

// Ratchet allowlist for pre-existing pruned scopes: new entries fail lint; fixed entries must be removed.
const PRUNED_SCOPE_ALLOWLIST = new Set<string>([
  "src/app/App.tsx::App::FlattenScopesWithHooksOrUseHIR::const drawerActions = drawerStore.getState();",
  "src/app/App.tsx::App::PruneAlwaysInvalidatingScopes::tabs={panes(layout.root).flatMap((p, i) => p.tabs.map((tab) => ({ tab, label: labelOf(tab), pane: i + 1 })))}",
  "src/app/App.tsx::App::PruneAlwaysInvalidatingScopes::const docAreaActionsRef = useLatest<DocAreaActions>({",
  "src/app/App.tsx::App::PruneAlwaysInvalidatingScopes::onToggle={() => setDrawerOpen((o) => !o)}",
  "src/app/McpApprovals.tsx::McpApprovals::FlattenScopesWithHooksOrUseHIR::const ask = waiting.at(0);",
  "src/app/McpApprovals.tsx::McpApprovals::PruneAlwaysInvalidatingScopes::<ConfirmDialog",
  "src/feeds/FeedsView.tsx::FeedsView::FlattenScopesWithHooksOrUseHIR::const lines = feedUrls(url);",
  "src/layout/TabStrip.tsx::TabStrip::FlattenScopesWithHooksOrUseHIR::const press = useRef<(TabDrag & { moved: boolean }) | null>(null);",
  'src/library/ListPane.tsx::FacetBar::FlattenScopesWithHooksOrUseHIR::const dims = (shownDims ?? DIMS).filter((d) => groups.length > 0 || d !== "groups");',
  "src/library/NavFolders.tsx::NavFolders::FlattenScopesWithHooksOrUseHIR::const tree = folderTree(feeds, folders, unread);",
  'src/library/PathView.tsx::ArticlePath::FlattenScopesWithHooksOrUseHIR::const headings = view.blocks.filter((b) => b.kind === "heading" && (b.attrs.level ?? 2) >= 2 && (b.attrs.level ?? 2) <= ',
  "src/mobile/ArticlePage.tsx::ArticlePage::FlattenScopesWithHooksOrUseHIR::const asks = allAsks.filter((a) => a.article === id);",
  "src/mobile/ListPage.tsx::ListPage::FlattenScopesWithHooksOrUseHIR::const { base, rows } = visibleArticles(articles, view);",
  "src/mobile/ListPage.tsx::ListPage::PruneAlwaysInvalidatingScopes::<>",
  'src/mobile/ListPage.tsx::ListPage::PruneAlwaysInvalidatingScopes::<header className="m-bar m-find">',
  "src/reader/CompanionPanel.tsx::SummaryPane::FlattenScopesWithHooksOrUseHIR::export function SummaryPane({ onHeading, ...props }: SummaryProps & { onHeading?: (block: number) => void }) {",
  "src/reader/CompanionPanel.tsx::SummaryPane::PruneAlwaysInvalidatingScopes::<>",
  'src/reader/Reader.tsx::Reader::FlattenScopesWithHooksOrUseHIR::const job = view.jobs.find((j) => j.type === "translate");',
  'src/reader/ReaderToolbar.tsx::ArticleTools::FlattenScopesWithHooksOrUseHIR::const readLabel = a.read_status === "read" ? t("reader.markUnread") : t("reader.markRead");',
  "src/reader/StickyColumn.tsx::StickyColumn::FlattenScopesWithHooksOrUseHIR::const cards = cardsOf(saved, asks, blocks);",
  "src/reader/StickyColumn.tsx::StickyDeck::FlattenScopesWithHooksOrUseHIR::const cards = cardsOf(saved, [], blocks);",
  "src/settings/InstructionSettings.tsx::InstructionSettings::FlattenScopesWithHooksOrUseHIR::const shown = FIELDS.filter(({ key }) => fields.includes(key));",
  "src/settings/McpSettings.tsx::McpSettings::FlattenScopesWithHooksOrUseHIR::const loadError: McpError | null = mcpQuery.error != null ? { text: String(mcpQuery.error) } : null;",
  "src/vocab/VocabView.tsx::VocabView::FlattenScopesWithHooksOrUseHIR::const shown = shownEntries(entries, query);",
]);

const files = globSync("src/**/*.{ts,tsx}")
  .filter((f) => !f.endsWith(".test.ts") && !f.includes("overlay"))
  .sort();
const skipped: string[] = [];
const unexplained: string[] = [];
const unexpected: PrunedScopeEntry[] = [];
const seenAllowed = new Set<string>();
let compiled = 0;

for (const file of files) {
  const analysis = analyzeFile(file, readFileSync(file, "utf8"));
  compiled += analysis.compiled;
  skipped.push(...analysis.skipped);
  unexplained.push(...analysis.unexplainedPruned);
  for (const entry of analysis.prunedScopes) {
    if (PRUNED_SCOPE_ALLOWLIST.has(entry.key)) {
      seenAllowed.add(entry.key);
    } else {
      unexpected.push(entry);
    }
  }
}

const staleAllowed = [...PRUNED_SCOPE_ALLOWLIST].filter((k) => !seenAllowed.has(k));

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
if (staleAllowed.length > 0) {
  console.error(
    `Remove fixed pruned-scope entry/entries from PRUNED_SCOPE_ALLOWLIST in scripts/react-compiler.ts:\n${staleAllowed.map((k) => `  ${k}`).join("\n")}`,
  );
  failed = true;
}
if (failed) {
  process.exit(1);
}
console.log(`React Compiler: ${compiled} functions compiled, none skipped, ${seenAllowed.size} allowlisted pruned scopes`);
