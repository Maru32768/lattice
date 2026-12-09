import { useState, type ReactNode } from "react";
import { isLocal, type ArticleView, type JobRow, type UserDocHit } from "../api";
import { locale, useT } from "../i18n";
import type { Id } from "../layout/layout";
import { formatPdfProgress, pdfProgressPercent, useReextractProgress } from "../lib/pdfProgress";
import { commands } from "../shell/commands";
import { ConfirmDialog } from "../ui/ConfirmDialog";
import { ActionKey, Icon, useKeyTitle } from "../ui/Icon";
import { Menu, type MenuItem } from "../ui/Popover";
import { busy } from "./CompanionPanel";
import { useHasNote } from "./NotePanel";
import { type LanguageMode, nothingToTranslate, useSmartMix } from "./mixed";

/** Reader | Page, shared by both toolbars. */
export function ViewSeg({
  page,
  onReader,
  onPage,
  readerDisabled,
  pageDisabled,
}: {
  page: boolean;
  onReader: () => void;
  onPage: () => void;
  readerDisabled?: boolean;
  pageDisabled?: boolean;
}) {
  const t = useT();
  const keyTitle = useKeyTitle();
  return (
    <>
      <div className="seg" role="group" aria-label={t("reader.view")}>
        <button
          aria-pressed={!page}
          onClick={onReader}
          disabled={readerDisabled}
          aria-label="Reader"
          title={readerDisabled ? t("reader.readerDisabled") : keyTitle("view", "Reader")}
        >
          <Icon name="reader" size="md" />
          <span className="lbl">Reader</span>
        </button>
        <button
          aria-pressed={page}
          onClick={onPage}
          disabled={pageDisabled}
          aria-label="Page"
          title={pageDisabled ? t("reader.pageDisabled") : keyTitle("view", "Page")}
        >
          <Icon name="page" size="md" />
          <span className="lbl">Page</span>
        </button>
      </div>
      <ActionKey id="view" />
    </>
  );
}

/** 原文 / 混在 NN% / − / + / (対訳) / 訳文, shared by Reader and Page; 混在 adds its ratio slider and Smart Mix. */
export function LangSeg({
  mode,
  percent,
  onChange,
  label,
  bilingual,
}: {
  mode: LanguageMode;
  percent: number;
  onChange: (m: LanguageMode, p: number) => void;
  label?: string;
  /** Offers 対訳 (the Reader; a page is translated in place). */
  bilingual?: boolean;
}) {
  const t = useT();
  const keyTitle = useKeyTitle();
  const [smart, setSmart] = useSmartMix();
  const step = (d: number) => onChange("mixed", Math.max(0, Math.min(100, percent + d)));
  return (
    <>
      <div className="seg" role="group" aria-label={label ?? t("reader.language")}>
        <button aria-pressed={mode === "original"} onClick={() => onChange("original", percent)}>
          {t("reader.original")}
        </button>
        <button aria-pressed={mode === "mixed"} onClick={() => onChange("mixed", percent)}>
          {t("reader.mixed")}
          <span className="mono">{percent}%</span>
        </button>
        <button className="step" onClick={() => step(-10)} aria-label={keyTitle("less", t("reader.less"))} title={keyTitle("less", t("reader.less"))}>
          −
        </button>
        <button className="step" onClick={() => step(10)} aria-label={keyTitle("more", t("reader.more"))} title={keyTitle("more", t("reader.more"))}>
          +
        </button>
        {bilingual && (
          <button aria-pressed={mode === "bilingual"} onClick={() => onChange("bilingual", percent)}>
            {t("reader.bilingual")}
          </button>
        )}
        <button aria-pressed={mode === "translated"} onClick={() => onChange("translated", percent)}>
          {t("reader.translated")}
        </button>
      </div>
      {mode === "mixed" && (
        <span className="mixbar">
          <input
            type="range"
            min={0}
            max={100}
            value={percent}
            aria-label={t("reader.mixRatio")}
            onChange={(e) => onChange("mixed", Number(e.currentTarget.value))}
          />
          <label title={t("reader.smartMixHint")}>
            <input type="checkbox" checked={smart} onChange={(e) => setSmart(e.currentTarget.checked)} />
            {t("reader.smartMix")}
          </label>
        </span>
      )}
    </>
  );
}

/** What re-extraction reads an article from, as the Reader names it. */
export const savedAs = (a: { pdf: boolean; original_url: string }) =>
  a.pdf ? "PDF" : a.original_url.startsWith("local:epub/") ? "EPUB" : isLocal(a.original_url) ? "Markdown" : "HTML";

/** Re-translating more blocks than this asks first. */
const RETRANSLATE_CONFIRM_BLOCKS = 50;

/** Redoing `done` translated blocks: the action, asking first when there are many, and its dialog. */
export function useRetranslate(done: number, onRetranslate: () => void): [() => void, ReactNode] {
  const t = useT();
  const [asking, setAsking] = useState(false);
  const dialog = asking && (
    <ConfirmDialog
      title={t("reader.confirmRetranslate")}
      confirm={t("reader.retranslate")}
      onConfirm={() => {
        setAsking(false);
        onRetranslate();
      }}
      onCancel={() => setAsking(false)}
    >
      <p>{t("reader.confirmRetranslateDesc", { done })}</p>
    </ConfirmDialog>
  );
  return [() => (done > RETRANSLATE_CONFIRM_BLOCKS ? setAsking(true) : onRetranslate()), dialog];
}

/** What a saved article's toolbar does, the same from the Reader and the Page view (H14). */
export interface DocActions {
  focusMode: boolean;
  /** Re-runs extraction on the stored HTML (no network). */
  onReextract: () => void;
  onRender: () => void;
  onClassify: () => void;
  /** Drops this article's translations and translates it again. */
  onRetranslate: () => void;
  /** `on`: this article stops translating by itself. */
  onTranslateManual: (on: boolean) => void;
  onSummarize: () => void;
  /** Shows a block in the Reader, marked as the source of a summary item or a sticky's. */
  onFocusBlock: (block: number, from: "summary" | "sticky") => void;
  /** Opens the user's earlier writing: its article, desk or concept. */
  onDoc: (d: UserDocHit) => void;
  /** Opens a concept in 知識. */
  onConcept: (name: string) => void;
}

/**
 * The right end of both toolbars: ☆ 既読 対話 (the view's own toggles) サイドパネル フォーカス ⋯.
 * `rerender` is ⋯'s re-import from a rendered page: the Reader renders it in the background, the
 * Page view takes the page as shown.
 */
export function ArticleTools({
  tabId,
  page,
  view,
  act,
  companion,
  onCompanion,
  stickies,
  rerender,
}: {
  tabId: Id;
  /** Whether this toolbar belongs to a Page view (controls delete confirmation copy). */
  page?: boolean;
  view: ArticleView;
  act: DocActions;
  /** Whether the companion is open beside the article. */
  companion: boolean;
  onCompanion: () => void;
  /** The article has stickies the companion's deck shows. */
  stickies?: boolean;
  rerender?: MenuItem;
}) {
  const t = useT();
  const keyTitle = useKeyTitle();
  const a = view.article;
  const failed = a.fetch_status === "failed" || a.extraction_status === "failed";
  const local = isLocal(a.original_url);
  const noted = useHasNote(view);
  const done = view.blocks.filter((b) => b.translation != null).length;
  const [retranslate, dialog] = useRetranslate(done, act.onRetranslate);
  const job = (type: string) => busy(view.jobs.find((j) => j.type === type));
  const readLabel = a.read_status === "read" ? t("reader.markUnread") : t("reader.markRead");
  const rendering = job("render");
  const reextract = useReextractProgress(a.id);
  const reextractPct = pdfProgressPercent(reextract.progress);
  return (
    <div className="docbar-r">
      {reextract.active && (
        <span className="tr-prog" role="status">
          <span>{formatPdfProgress(reextract.progress, t, "reader.reextracting")}</span>
          <span className={`prog${reextractPct === null ? " ind" : ""}`}>
            <b style={reextractPct === null ? undefined : { width: `${reextractPct}%` }} />
          </span>
        </span>
      )}
      <button
        className="tb"
        onClick={() => commands.execute("article.favorite", { kind: "articles", ids: [a.id] })}
        aria-pressed={a.favorite}
        data-active={a.favorite ? "true" : undefined}
        aria-label={keyTitle("favorite", t("browserView.favorite"))}
        title={keyTitle("favorite", t("browserView.favorite"))}
      >
        <Icon name="star" />
      </button>
      <button
        className="tb"
        onClick={() => commands.execute("article.read", { kind: "articles", ids: [a.id] })}
        title={keyTitle("read", readLabel)}
        aria-label={keyTitle("read", readLabel)}
      >
        <Icon name="check" />
        <span className="lbl">{readLabel}</span>
      </button>
      <button className="tb" onClick={() => commands.execute("tab.ask", { kind: "tab", tabId })} title={t("reader.chatAbout")} aria-label={t("reader.ask")}>
        <Icon name="chat" />
        <span className="lbl">{t("reader.ask")}</span>
      </button>
      <button
        className={`tb qz-btn${companion ? " qz-open" : ""}`}
        data-marked={noted || stickies ? "true" : undefined}
        onClick={onCompanion}
        aria-pressed={companion}
        aria-label={t("companion.title")}
        title={t("companion.hint")}
      >
        <Icon name="panel" />
      </button>
      <button
        className="tb"
        onClick={() => commands.execute("tab.toggleFocusMode", { kind: "tab", tabId })}
        aria-pressed={act.focusMode}
        aria-label={keyTitle("focus", t("reader.focus"))}
        title={keyTitle("focus", t("reader.focus"))}
      >
        <Icon name="focus" />
      </button>
      <Menu
        className="tb"
        label={t("reader.more2")}
        align="right"
        trigger={<Icon name="more" />}
        items={[
          {
            label: reextract.active ? t("reader.reextracting") : t("reader.reextractFrom", { x: savedAs(a) }),
            onSelect: act.onReextract,
            disabled: a.fetch_status !== "ok" || reextract.active,
          },
          ...(rerender
            ? [rerender]
            : local || a.pdf
              ? []
              : [{ label: rendering ? t("reader.rendering") : t("reader.render"), onSelect: act.onRender, disabled: rendering }]),
          { label: job("classify") ? t("reader.classifying") : t("reader.autoClassify"), onSelect: act.onClassify, disabled: job("classify") || failed },
          // Shown whenever there is a translation to redo, not only once the whole article is translated (G29).
          ...(done > 0
            ? [
                {
                  label: job("translate") ? t("reader.translatingEllipsis") : t("reader.retranslate"),
                  hint: t("reader.retranslateHint"),
                  onSelect: retranslate,
                  disabled: failed || job("translate"),
                },
              ]
            : []),
          {
            label: a.translate_manual ? t("reader.autoTranslateOn") : t("reader.autoTranslateOff"),
            hint: t("reader.autoTranslateHint"),
            onSelect: () => act.onTranslateManual(!a.translate_manual),
          },
          { label: view.summary ? t("reader.resummarize") : t("reader.summarize"), onSelect: act.onSummarize, disabled: failed || job("summarize") },
          "-",
          { label: t("articleMenu.copyUrl"), onSelect: () => commands.execute("article.copyUrl", { kind: "articles", ids: [a.id] }), disabled: local },
          { label: t("articleMenu.copyRef"), onSelect: () => commands.execute("article.copyRef", { kind: "articles", ids: [a.id] }) },
          "-",
          {
            label: t("browserView.remove"),
            onSelect: () => commands.execute("article.delete", { kind: "articles", ids: [a.id] }, { page: !!page }),
            danger: true,
          },
        ]}
      />
      {dialog}
    </div>
  );
}

export function TranslationStatus({
  job,
  done,
  total,
  nothing,
  target,
  onTranslate,
  onRetranslate,
}: {
  job?: JobRow;
  done: number;
  total: number;
  nothing: ReturnType<typeof nothingToTranslate>;
  target: ArticleView["target_language"];
  onTranslate: () => void;
  onRetranslate: () => void;
}) {
  const t = useT();
  const keys = (
    <span className="keys">
      <ActionKey id="less" />
      <ActionKey id="more" />
      {t("reader.ratioHint")}
    </span>
  );
  const hint = <span className="hint-keys">{keys}</span>;
  if (job && busy(job)) {
    return (
      <span className="tr-prog" role="status">
        <span>
          {job.status === "running" ? t("reader.translating") : t("reader.waiting")} {t("reader.blockProgress", { done, total })}
        </span>
        <span className="prog">
          <b style={{ width: `${total ? Math.round((done / total) * 100) : 0}%` }} />
        </span>
      </span>
    );
  }
  // No job yet, or it finished: some blocks may be translated already (a finished job, the Page view's cache).
  if (!job?.last_error) {
    if (done >= total) {
      if (nothing) {
        return (
          <span className="muted" role="status">
            {t(nothing)}
          </span>
        );
      }
      return done === 0 ? (
        hint
      ) : (
        <>
          <span className="hint-keys">
            {keys}
            <span className="keys"> · </span>
            {t("reader.translatedCount", { done, total })}
          </span>
          <button className="btn sm" onClick={onRetranslate} title={t("reader.retranslateHint")}>
            {t("reader.retranslate")}
          </button>
        </>
      );
    }
    return (
      <>
        <span className="hint-keys">
          {keys}
          {done > 0 && (
            <>
              <span className="keys"> · </span>
              {t("reader.translatedCount", { done, total })}
            </>
          )}
        </span>
        <button className="tb" onClick={onTranslate} title={t(target === "en" ? "reader.translateIntoEn" : "reader.translateIntoJa")}>
          <Icon name="translate" />
          {done > 0 ? t("reader.translateRest") : t("reader.translate")}
        </button>
      </>
    );
  }
  const retryAt =
    job.status === "pending" && job.next_run_at ? new Date(job.next_run_at).toLocaleTimeString(locale(t.lang), { hour: "2-digit", minute: "2-digit" }) : null;
  return (
    <>
      <span className="error-text" title={t.msg(job.last_error)}>
        {done} / {total}
        {t("reader.failedSuffix")}
      </span>
      {retryAt && <span className="muted">{t("reader.autoRetry", { retryAt })}</span>}
      <button className="btn sm" onClick={onTranslate}>
        {t("common.retry")}
      </button>
    </>
  );
}
