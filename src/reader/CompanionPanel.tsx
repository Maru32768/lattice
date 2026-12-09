import { Fragment, useState } from "react";
import { isLocal, siteOf, type ArticleView, type GroupRow, type JobRow, type SummaryItem } from "../api";
import { citeNumbers, gapAfter, markNumbers, unverifiedNumbers } from "./summary";
import { RELEVANCE_LABELS } from "../library/library";
import { GroupChips } from "../library/GroupPicker";
import { Icon } from "../ui/Icon";
import { Favicon } from "../ui/Favicon";
import { locale, useT } from "../i18n";
import { Splitter, setPaneWidth, usePaneWidths } from "../layout/Splitter";
import type { CompanionTab } from "./sidePanel";
import "./sidePanel.css";

export const busy = (j?: JobRow) => j?.status === "running" || (j?.status === "pending" && !j.last_error);

const LABELS = { note: "notePanel.title", summary: "companion.summary", learn: "companion.learn", info: "companion.info", stickies: "stickies.title" } as const;

/** The right companion beside a document: one of its tabs at a time, `children` being the one shown. */
export function CompanionPanel({
  tabs,
  tab,
  onTab,
  onClose,
  counts,
  children,
}: {
  tabs: readonly CompanionTab[];
  tab: CompanionTab;
  onTab: (tab: CompanionTab) => void;
  onClose: () => void;
  /** A quiet count by a tab with something waiting in it. */
  counts?: Partial<Record<CompanionTab, number>>;
  children: React.ReactNode;
}) {
  const t = useT();
  const { companion: width } = usePaneWidths();
  return (
    <>
      <Splitter pane="companion" side="right" width={width} onWidth={(w) => setPaneWidth("companion", w)} />
      <aside className="qz-panel companion" aria-label={t("companion.title")}>
        <div className="qz-h">
          <div className="cp-tabs" role="tablist" aria-label={t("companion.title")}>
            {tabs.map((id) => (
              <button key={id} role="tab" aria-selected={id === tab} className="cp-tab" onClick={() => onTab(id)}>
                {t(LABELS[id])}
                {!!counts?.[id] && (
                  <span className="cp-count" aria-label={t("companion.waiting", { n: counts[id] })}>
                    {counts[id]}
                  </span>
                )}
              </button>
            ))}
          </div>
          <button className="ib push" onClick={onClose} aria-label={t("companion.close")} title={t("common.close")}>
            <Icon name="x" />
          </button>
        </div>
        <div className={`cp-body cp-${tab}`} role="tabpanel" aria-label={t(LABELS[tab])}>
          {children}
        </div>
      </aside>
    </>
  );
}

/** A sentence or key point of a summary: the numbers the article lacks marked, then a button to each block it cites. */
function SummaryText({ item, cites, view, onSource }: { item: SummaryItem; cites: Map<number, number>; view: ArticleView; onSource: (block: number) => void }) {
  const t = useT();
  return (
    <>
      {markNumbers(item).map((p, i) =>
        p.mark ? (
          <mark key={i} className="unverified" title={t("reader.summaryUnverified")}>
            {p.text}
          </mark>
        ) : (
          p.text
        ),
      )}
      {item.block_ids
        .filter((id) => cites.has(id))
        .map((id) => (
          <button
            key={id}
            className="cite"
            onClick={() => onSource(id)}
            title={view.blocks.find((b) => b.id === id)?.text.slice(0, 200)}
            aria-label={t("reader.summaryCite", { n: cites.get(id)! })}
          >
            {cites.get(id)}
          </button>
        ))}
    </>
  );
}

interface SummaryProps {
  view: ArticleView;
  onSummarize: () => void;
  /** Shows a block the summary cites. */
  onSource: (block: number) => void;
}

/** The summary's text and key points, with when it was made; or what to do while there is none. */
function SummaryBody({ view, onSummarize, onSource }: SummaryProps) {
  const t = useT();
  const job = view.jobs.find((j) => j.type === "summarize");
  const running = busy(job);
  const failed = job && job.last_error && !running && job.status !== "succeeded";
  const s = view.summary;
  const items = s?.items;
  const cites = items ? citeNumbers(items, view.blocks) : new Map<number, number>();
  const unverified = items ? unverifiedNumbers(items) : [];
  return (
    <>
      {s ? (
        <div className="summary-body">
          {items ? (
            <>
              <p>
                {items.summary.map((item, i) => (
                  <Fragment key={i}>
                    {gapAfter(items.summary[i - 1]?.text)}
                    <SummaryText item={item} cites={cites} view={view} onSource={onSource} />
                  </Fragment>
                ))}
              </p>
              {items.key_points.length > 0 && (
                <ul className="summary-points">
                  {items.key_points.map((item, i) => (
                    <li key={i}>
                      <SummaryText item={item} cites={cites} view={view} onSource={onSource} />
                    </li>
                  ))}
                </ul>
              )}
              {unverified.length > 0 && (
                <p className="summary-unverified">{t("reader.summaryUnverifiedList", { numbers: unverified.join(t("reader.summaryNumberSeparator")) })}</p>
              )}
            </>
          ) : (
            <p>{s.text}</p>
          )}
          <div className="summary-meta">
            <span>{t("reader.generated", { date: new Date(s.created_at).toLocaleDateString(locale(t.lang), { month: "2-digit", day: "2-digit" }) })}</span>
            {running ? (
              <span>{t("quizPanel.regenerating")}</span>
            ) : (
              <button className="tb" onClick={onSummarize}>
                {t("quizPanel.regenerate")}
              </button>
            )}
          </div>
        </div>
      ) : running ? (
        <p className="muted">{t("reader.summarizing")}</p>
      ) : (
        <button className="btn" onClick={onSummarize}>
          {t("reader.summarize")}
        </button>
      )}
      {s?.stale && <div className="summary-note muted">{t("reader.summaryStale")}</div>}
      {failed && (
        <div className="summary-note error-text" title={t.msg(job.last_error)}>
          {t("reader.summaryFailed", { last_error: t.msg(job.last_error) })}
        </div>
      )}
    </>
  );
}

/** The summary at the top of the article, folded to its first line until it is clicked; nothing while there is none. */
export function TldrCard(props: SummaryProps) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const s = props.view.summary;
  if (!s) {
    return null;
  }
  const first =
    s.text
      .split("\n")
      .map((l) => l.replace(/^\s*[-・*]\s*/, "").trim())
      .find(Boolean) ?? "";
  return (
    <section className="summary tldr" aria-label={t("reader.summary")}>
      <button className="summary-row" onClick={() => setOpen((o) => !o)} aria-expanded={open}>
        <span className="cap">TL;DR</span>
        <span className="first">{open ? "" : first}</span>
        <Icon name={open ? "up" : "down"} />
      </button>
      {open && <SummaryBody {...props} />}
    </section>
  );
}

/** 要約･目次: the summary, and the article's headings to go to (`onHeading`, the Reader's own). */
export function SummaryPane({ onHeading, ...props }: SummaryProps & { onHeading?: (block: number) => void }) {
  const t = useT();
  const headings = props.view.blocks.filter((b) => b.kind === "heading" && (b.attrs.level ?? 2) <= 4);
  return (
    <>
      <div className="summary cp-sec">
        <SummaryBody {...props} />
      </div>
      {onHeading && (
        <nav className="cp-sec outline" aria-label={t("companion.outline")}>
          <h3>{t("companion.outline")}</h3>
          {headings.length === 0 ? (
            <p className="muted">{t("companion.noOutline")}</p>
          ) : (
            headings.map((b) => (
              <button key={b.id} className={`outline-h l${Math.max(b.attrs.level ?? 2, 2)}`} onClick={() => onHeading(b.id)}>
                {b.text}
              </button>
            ))
          )}
        </nav>
      )}
    </>
  );
}

function TagAdder({ onAdd }: { onAdd: (name: string) => void }) {
  const t = useT();
  const [editing, setEditing] = useState(false);
  const [value, setValue] = useState("");
  if (!editing) {
    return (
      <button className="chip dashed" onClick={() => setEditing(true)} aria-label={t("reader.addTag")}>
        {t("reader.addTagButton")}
      </button>
    );
  }
  const close = () => {
    setValue("");
    setEditing(false);
  };
  return (
    <form
      className="chip-edit"
      onSubmit={(e) => {
        e.preventDefault();
        if (value.trim()) {
          onAdd(value.trim());
        }
        setValue("");
      }}
    >
      <input
        className="input sm mono"
        value={value}
        autoFocus
        aria-label={t("reader.tagToAdd")}
        placeholder={t("reader.tagPlaceholder")}
        onChange={(e) => setValue(e.target.value)}
        onBlur={close}
        onKeyDown={(e) => {
          if (e.key === "Escape") {
            e.preventDefault();
            e.stopPropagation();
            close();
          }
        }}
      />
    </form>
  );
}

/** 情報: where the article is from, and its tags, groups and importance. */
export function InfoPane({
  view,
  onTag,
  onRelevance,
  groups,
  onGroup,
  onCreateGroup,
  pickGroups,
  onPickedGroups,
}: {
  view: ArticleView;
  onTag: (name: string, add: boolean) => void;
  onRelevance: (score: number | null) => void;
  groups: GroupRow[];
  onGroup: (id: number, add: boolean) => void;
  onCreateGroup: (name: string) => Promise<number>;
  /** The palette asked for the group picker. */
  pickGroups: boolean;
  onPickedGroups: () => void;
}) {
  const t = useT();
  const a = view.article;
  const failed = a.fetch_status === "failed" || a.extraction_status === "failed";
  const classify = view.jobs.find((j) => j.type === "classify");
  const classifying = busy(classify);
  return (
    <>
      <dl className="cp-sec cp-meta">
        <dt>{t("companion.site")}</dt>
        <dd className="with-ico">
          <Favicon domain={a.domain} feed={a.feed_id} />
          {a.site_name && a.site_name !== a.feed_title ? `${a.site_name} · ` : ""}
          {siteOf(a, t)}
        </dd>
        {a.feed_title && (
          <>
            <dt>{t("companion.feed")}</dt>
            <dd>{a.feed_title}</dd>
          </>
        )}
        {!isLocal(a.original_url) && (
          <>
            <dt>{t("companion.url")}</dt>
            <dd className="mono cp-url">{a.original_url}</dd>
          </>
        )}
        {a.published_at && (
          <>
            <dt>{t("companion.published")}</dt>
            <dd>{a.published_at.slice(0, 10)}</dd>
          </>
        )}
        <dt>{t("companion.saved")}</dt>
        <dd>{a.saved_at.slice(0, 10)}</dd>
      </dl>
      <div className="cp-sec cp-tags">
        <h3>{t("companion.tags")}</h3>
        <div className="art-chips">
          {a.tags.map((tag) => (
            <span key={tag} className="chip mono">
              {tag}
              <button className="x" onClick={() => onTag(tag, false)} aria-label={t("reader.removeTag", { tag })}>
                <Icon name="x" size="sm" />
              </button>
            </span>
          ))}
          <TagAdder onAdd={(tag) => onTag(tag, true)} />
        </div>
      </div>
      <div className="cp-sec cp-groups">
        <h3>{t("companion.groups")}</h3>
        <div className="art-chips">
          <GroupChips groups={groups} ids={a.groups} onToggle={onGroup} onCreate={onCreateGroup} asked={pickGroups} onAsked={onPickedGroups} />
        </div>
      </div>
      {!failed && (
        <div className="cp-sec cp-relevance">
          <h3>{t("common.relevance")}</h3>
          <div className="art-chips">
            <label className="chip sel-chip" title={t("reader.relevanceHint")}>
              {t("reader.relevance", { score: a.relevance ?? "–" })}
              {a.relevance_manual && ` · ${t("reader.manual")}`}
              <select
                value={a.relevance_manual ? (a.relevance ?? "") : ""}
                aria-label={t("common.relevance")}
                onChange={(e) => onRelevance(e.target.value ? Number(e.target.value) : null)}
              >
                <option value="">{t("reader.relevanceAuto", { x: a.relevance_ai ?? t("library.relevanceNone") })}</option>
                {RELEVANCE_LABELS.map((l, i) => (
                  <option key={l} value={i + 1}>
                    {i + 1} {t(l)}
                  </option>
                ))}
              </select>
            </label>
            <span className="chip-cap">
              {classifying && t("reader.classifying")}
              {classify?.last_error && !classifying && classify.status !== "succeeded" && (
                <span className="error-text" title={t.msg(classify.last_error)}>
                  {t("reader.classifyFailed", { last_error: t.msg(classify.last_error) })}
                </span>
              )}
            </span>
          </div>
          {a.relevance_reason && (
            <p className="art-relevance">
              <span className="imp-score">{t("reader.relevanceAi", { score: a.relevance_ai ?? "–" })}</span>
              {a.relevance_reason}
              {a.relevance_stale && <span className="muted">{t("reader.relevanceStale")}</span>}
            </p>
          )}
        </div>
      )}
    </>
  );
}
