// Unified command registry (design-review §44 D5).
// Declarations (`COMMAND_DEFS`) are static data separated from execution handlers registered at runtime.
// Every entry point (keyboard, context menu, palette, toolbars) calls `execute(id, target?, args?)`,
// validating that the target still exists and is actionable immediately before running.
import type { ArticleKind, ArticleRow } from "../api.ts";
import type { Id, Tab } from "../layout/layout.ts";
import type { ActionId } from "../lib/keymap.ts";

export interface ArticlesTarget {
  kind: "articles";
  ids: readonly number[];
}

export interface TabTarget {
  kind: "tab";
  tabId: Id;
}

export type CommandTarget = ArticlesTarget | TabTarget;

export interface CommandPayloads {
  "article.favorite": { target: ArticlesTarget; args?: { on?: boolean } };
  "article.read": { target: ArticlesTarget; args?: { read?: boolean } };
  "article.copyUrl": { target: ArticlesTarget; args?: undefined };
  "article.copyRef": { target: ArticlesTarget; args?: undefined };
  "article.delete": { target: ArticlesTarget; args?: { page?: boolean } };
  "article.translate": { target: ArticlesTarget; args?: undefined };
  "article.setKind": { target: ArticlesTarget; args: { kind: ArticleKind } };
  "article.setRelevance": { target: ArticlesTarget; args: { score: number | null } };
  "article.openGroupPicker": { target: ArticlesTarget; args?: { from?: HTMLElement; tabId?: Id } };
  "article.openTagPicker": { target: ArticlesTarget; args: { from: HTMLElement } };
  "article.rename": { target: ArticlesTarget; args: { from: HTMLElement } };
  "article.openPage": { target: ArticlesTarget; args?: { pane?: Id } };
  "article.openNewTab": { target: ArticlesTarget; args?: undefined };
  "article.popOut": { target: ArticlesTarget; args?: undefined };
  "tab.toggleSummary": { target: TabTarget; args?: undefined };
  "tab.toggleFocusMode": { target: TabTarget; args?: undefined };
  "tab.close": { target: TabTarget; args?: undefined };
  "tab.popOut": { target: TabTarget; args?: undefined };
  "tab.saveWord": { target: TabTarget; args?: undefined };
  "tab.toggleView": { target: TabTarget; args?: undefined };
  "tab.ask": { target: TabTarget; args?: { quote?: string } };
}

export type CommandId = keyof CommandPayloads;

export interface CommandDef {
  id: CommandId;
  targetKind: "articles" | "tab";
  /** Linked shortcut ActionId in `src/lib/keymap.ts`, if any. */
  actionId?: ActionId;
  /** Optional tab-level eligibility guard checked before execution and by `canExecute`. */
  tabEligible?: (tab: Tab) => boolean;
}

const hasSavedArticle = (tab: Tab) => tab.kind === "reader" || (tab.kind === "page" && tab.saved != null);

/** Static command catalog (readable without mounting execution handlers). */
export const COMMAND_DEFS = {
  "article.favorite": { id: "article.favorite", targetKind: "articles", actionId: "favorite" },
  "article.read": { id: "article.read", targetKind: "articles", actionId: "read" },
  "article.copyUrl": { id: "article.copyUrl", targetKind: "articles", actionId: "copyUrl" },
  "article.copyRef": { id: "article.copyRef", targetKind: "articles" },
  "article.delete": { id: "article.delete", targetKind: "articles" },
  "article.translate": { id: "article.translate", targetKind: "articles" },
  "article.setKind": { id: "article.setKind", targetKind: "articles" },
  "article.setRelevance": { id: "article.setRelevance", targetKind: "articles" },
  "article.openGroupPicker": { id: "article.openGroupPicker", targetKind: "articles" },
  "article.openTagPicker": { id: "article.openTagPicker", targetKind: "articles" },
  "article.rename": { id: "article.rename", targetKind: "articles" },
  "article.openPage": { id: "article.openPage", targetKind: "articles" },
  "article.openNewTab": { id: "article.openNewTab", targetKind: "articles" },
  "article.popOut": { id: "article.popOut", targetKind: "articles" },
  "tab.toggleSummary": { id: "tab.toggleSummary", targetKind: "tab", actionId: "summary", tabEligible: hasSavedArticle },
  "tab.toggleFocusMode": { id: "tab.toggleFocusMode", targetKind: "tab", actionId: "focus" },
  "tab.close": { id: "tab.close", targetKind: "tab", actionId: "closeTab" },
  "tab.popOut": { id: "tab.popOut", targetKind: "tab", actionId: "popOut" },
  "tab.saveWord": { id: "tab.saveWord", targetKind: "tab", actionId: "saveWord", tabEligible: (tab) => tab.kind === "reader" },
  "tab.toggleView": { id: "tab.toggleView", targetKind: "tab", actionId: "view", tabEligible: hasSavedArticle },
  "tab.ask": { id: "tab.ask", targetKind: "tab" },
} as const satisfies Record<CommandId, CommandDef>;

export interface ResolvedTab {
  tab: Tab;
  paneId: Id;
}

export interface TargetResolver {
  resolveArticle: (id: number) => ArticleRow | undefined;
  focusedArticle: () => ArticleRow | null;
  resolveTab: (tabId: Id) => ResolvedTab | null;
  focusedTab: () => ResolvedTab | null;
}

export type ResolvedTargetFor<K extends CommandId> = CommandPayloads[K]["target"] extends ArticlesTarget ? ArticleRow[] : ResolvedTab;

export type CommandHandler<K extends CommandId> = (resolved: ResolvedTargetFor<K>, args: CommandPayloads[K]["args"]) => void;

export type CommandHandlerMap = { [K in CommandId]: CommandHandler<K> };

export interface CommandRegistry {
  setResolver: (resolver: TargetResolver) => () => void;
  register: (handlers: Partial<CommandHandlerMap>) => () => void;
  canExecute: <K extends CommandId>(id: K, target?: CommandPayloads[K]["target"]) => boolean;
  execute: <K extends CommandId>(
    id: K,
    ...rest: undefined extends CommandPayloads[K]["args"]
      ? [target?: CommandPayloads[K]["target"], args?: CommandPayloads[K]["args"]]
      : [target: CommandPayloads[K]["target"] | undefined, args: CommandPayloads[K]["args"]]
  ) => boolean;
}

export function createCommandRegistry(): CommandRegistry {
  let resolver: TargetResolver | null = null;
  const handlers = new Map<CommandId, CommandHandler<CommandId>>();

  function resolveFor<K extends CommandId>(id: K, target?: CommandPayloads[K]["target"]): ResolvedTargetFor<K> | null {
    if (!resolver) {
      return null;
    }
    const def = COMMAND_DEFS[id];
    if (def.targetKind === "articles") {
      const explicit = target && target.kind === "articles" ? target.ids : null;
      if (explicit) {
        const rows: ArticleRow[] = [];
        const seen = new Set<number>();
        for (const articleId of explicit) {
          if (seen.has(articleId)) {
            continue;
          }
          seen.add(articleId);
          const row = resolver.resolveArticle(articleId);
          if (row) {
            rows.push(row);
          }
        }
        return (rows.length > 0 ? rows : null) as ResolvedTargetFor<K> | null;
      }
      const focused = resolver.focusedArticle();
      return (focused ? [focused] : null) as ResolvedTargetFor<K> | null;
    }
    const tab = target && target.kind === "tab" ? resolver.resolveTab(target.tabId) : resolver.focusedTab();
    if (!tab) {
      return null;
    }
    const tabEligible = (def as CommandDef).tabEligible;
    if (tabEligible && !tabEligible(tab.tab)) {
      return null;
    }
    return tab as ResolvedTargetFor<K>;
  }

  return {
    setResolver: (next) => {
      resolver = next;
      return () => {
        if (resolver === next) {
          resolver = null;
        }
      };
    },
    register: (map) => {
      const entries = Object.entries(map) as [CommandId, CommandHandler<CommandId> | undefined][];
      for (const [id, fn] of entries) {
        if (fn) {
          handlers.set(id, fn);
        }
      }
      return () => {
        for (const [id, fn] of entries) {
          if (fn && handlers.get(id) === fn) {
            handlers.delete(id);
          }
        }
      };
    },
    canExecute: (id, target) => handlers.has(id) && resolveFor(id, target) !== null,
    execute: (id, ...rest) => {
      const [target, args] = rest;
      const handler = handlers.get(id);
      if (!handler) {
        return false;
      }
      const resolved = resolveFor(id, target);
      if (!resolved) {
        return false;
      }
      handler(resolved as never, args);
      return true;
    },
  };
}

export const commands = createCommandRegistry();
