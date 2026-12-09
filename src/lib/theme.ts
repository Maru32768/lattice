export const THEMES = ["system", "paper", "white", "sepia", "dark"] as const;
export type Theme = (typeof THEMES)[number];
export type ResolvedTheme = Exclude<Theme, "system">;

const DARK_MEDIA = "(prefers-color-scheme: dark)";

/** Resolves the user's theme preference against the OS dark preference. */
export function resolveTheme(theme: Theme, prefersDark: boolean): ResolvedTheme {
  return theme === "system" ? (prefersDark ? "dark" : "paper") : theme;
}

type MatchMediaLike = {
  matches: boolean;
  addEventListener?: (type: "change", listener: () => void) => void;
  removeEventListener?: (type: "change", listener: () => void) => void;
  addListener?: (listener: () => void) => void;
  removeListener?: (listener: () => void) => void;
};

type WindowLike = {
  matchMedia?: (query: string) => MatchMediaLike;
};

const activeBindings = new WeakMap<Document, () => void>();

/**
 * Sets `data-theme` on `doc.documentElement` immediately and tracks live OS color-scheme changes
 * while `theme === "system"`. Replaces any prior binding on `doc` so switching to an explicit theme
 * detaches the previous `matchMedia` listener.
 */
export function setDocumentTheme(theme: Theme, doc: Document = document, win: WindowLike = window): () => void {
  activeBindings.get(doc)?.();

  const mq = win.matchMedia?.(DARK_MEDIA) ?? null;
  const apply = () => {
    doc.documentElement.dataset.theme = resolveTheme(theme, mq?.matches ?? false);
  };
  apply();

  let cleanup: () => void = () => {};
  if (theme === "system" && mq) {
    if (typeof mq.addEventListener === "function") {
      mq.addEventListener("change", apply);
      cleanup = () => mq.removeEventListener?.("change", apply);
    } else if (typeof mq.addListener === "function") {
      mq.addListener(apply);
      cleanup = () => mq.removeListener?.(apply);
    }
  }

  let disposed = false;
  const dispose = () => {
    if (disposed) {
      return;
    }
    disposed = true;
    cleanup();
    if (activeBindings.get(doc) === dispose) {
      activeBindings.delete(doc);
    }
  };
  activeBindings.set(doc, dispose);
  return dispose;
}
