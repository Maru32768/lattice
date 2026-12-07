import type { ArticleRow, ArticleView, StudySiteRow } from "../api";
import { useStickies } from "../reader/useStickies";
import { useT } from "../i18n";
import { samePage } from "./studySites";

/** What the drawer's path shows: the study site of the page open, or the outline of the article open. */
export type PathOf = { kind: "site"; site: StudySiteRow; pages: ArticleRow[]; url: string } | { kind: "article"; view: ArticleView } | null;

/**
 * The drawer's path (design-review §43): on a study site, its pages in the order they were first read, with what is read,
 * the page shown, where it goes on and the stickies on each; in the Reader, the article's headings and its stickies.
 */
export function PathView({ path, onOpenUrl, onBlock }: { path: PathOf; onOpenUrl: (url: string) => void; onBlock: (article: number, block: number) => void }) {
  const t = useT();
  return (
    <section className="list path" aria-label={t("drawer.path")} data-pane="list">
      {path?.kind === "site" ? (
        <SitePath {...path} onOpenUrl={onOpenUrl} />
      ) : path?.kind === "article" ? (
        <ArticlePath view={path.view} onBlock={onBlock} />
      ) : (
        <div className="empty">
          <div className="muted">{t("drawer.pathEmpty")}</div>
        </div>
      )}
    </section>
  );
}

function SitePath({ site, pages, url, onOpenUrl }: { site: StudySiteRow; pages: ArticleRow[]; url: string; onOpenUrl: (url: string) => void }) {
  const t = useT();
  const ordered = pages.toSorted((a, b) => a.saved_at.localeCompare(b.saved_at) || a.id - b.id);
  const kept = (u: string) => pages.some((a) => samePage(a.original_url, u));
  // The page last read, when it is not where the site goes on: a detour to go back to, marked on its row if it has one.
  const detour = site.last_visited_url && !samePage(site.last_visited_url, site.resume_url) ? site.last_visited_url : null;
  return (
    <>
      <header className="list-h">
        <div className="list-title">
          <h1>{site.name}</h1>
          <span className="mono count">{ordered.length.toLocaleString()}</span>
        </div>
      </header>
      <div className="list-body">
        {ordered.length === 0 && (
          <div className="empty">
            <div className="muted">{t("drawer.noSitePages")}</div>
          </div>
        )}
        <ol className="path-list">
          {ordered.map((a) => {
            const current = samePage(a.original_url, url);
            const read = a.read_status === "read";
            return (
              <li key={a.id}>
                <button
                  className={`path-row${current ? " on" : ""}`}
                  aria-current={current ? "page" : undefined}
                  onClick={() => onOpenUrl(a.original_url)}
                  title={a.original_url}
                >
                  <span className="path-mark" title={current ? t("drawer.pathCurrent") : read ? t("drawer.pathRead") : undefined}>
                    {current ? "●" : read ? "✓" : ""}
                  </span>
                  <span className="t">{a.title || a.original_url}</span>
                  {samePage(a.original_url, site.resume_url) && <span className="path-tag">{t("drawer.pathResume")}</span>}
                  {detour && samePage(a.original_url, detour) && <span className="path-tag">{t("drawer.pathDetour")}</span>}
                  <StickyCount article={a.id} />
                </button>
              </li>
            );
          })}
        </ol>
        {detour && !kept(detour) && (
          <div className="path-detour">
            <span className="sec">{t("drawer.pathDetour")}</span>
            <button className="link" onClick={() => onOpenUrl(detour)} title={detour}>
              {detour}
            </button>
          </div>
        )}
      </div>
    </>
  );
}

// shortcut: each row asks for its article's stickies, one call per page kept; count them in the article list if sites grow to hundreds of pages.
function StickyCount({ article }: { article: number }) {
  const t = useT();
  const n = useStickies(article).saved.length;
  return n > 0 ? <span className="n">{t("drawer.pathStickies", { n })}</span> : null;
}

function ArticlePath({ view, onBlock }: { view: ArticleView; onBlock: (article: number, block: number) => void }) {
  const t = useT();
  const id = view.article.id;
  const headings = view.blocks.filter((b) => b.kind === "heading" && (b.attrs.level ?? 2) >= 2 && (b.attrs.level ?? 2) <= 4);
  const placed = useStickies(id).saved.filter((s) => s.block_id != null);
  return (
    <>
      <header className="list-h">
        <div className="list-title">
          <h1>{view.article.title || view.article.original_url}</h1>
        </div>
      </header>
      <div className="list-body">
        <nav className="outline path-outline" aria-label={t("companion.outline")}>
          <div className="sec">{t("companion.outline")}</div>
          {headings.length === 0 ? (
            <p className="muted">{t("companion.noOutline")}</p>
          ) : (
            headings.map((b) => (
              <button key={b.id} className={`outline-h l${b.attrs.level ?? 2}`} onClick={() => onBlock(id, b.id)}>
                {b.text}
              </button>
            ))
          )}
        </nav>
        <section className="path-stickies" aria-label={t("drawer.stickyPlaces")}>
          <div className="sec">{t("drawer.stickyPlaces")}</div>
          {placed.length === 0 ? (
            <p className="muted">{t("drawer.noStickyPlaces")}</p>
          ) : (
            placed.map((s) => (
              <button key={s.id} className="path-row" onClick={() => onBlock(id, s.block_id!)}>
                <span className="t">{s.quote}</span>
              </button>
            ))
          )}
        </section>
      </div>
    </>
  );
}
