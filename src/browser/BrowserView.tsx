import { useEffect, useEffectEvent, useLayoutEffect, useRef, useState } from "react";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { api, browser, isLocal, isPdfPage, type ArticleRow, type ArticleView, type Bounds, type Mutated, type OverlayLabels, type StudySiteRow } from "../api";
import type { LanguageMode } from "../reader/mixed";
import type { PageTab } from "../layout/layout";
import { ArticleTools, LangSeg, ViewSeg, type DocActions } from "../reader/Reader";
import { useCompanion, type CompanionTab } from "../reader/sidePanel";
import { CompanionPanel, SummaryPane } from "../reader/CompanionPanel";
import { NotePanel, addToNote } from "../reader/NotePanel";
import { StickyDeck } from "../reader/StickyColumn";
import { LearnPane, useLearning } from "../reader/LearnPane";
import { useStickies } from "../reader/useStickies";
import { Menu, pageDrawn, useCovered, type MenuItem } from "../ui/Popover";
import { Icon } from "../ui/Icon";
import { getEngine, homeOf, toNavigation } from "./engines";
import { useT, type T } from "../i18n";
import { readingPlaces } from "../reader/useReadingPlace";
import { NEW_SITE_PROFILE, samePage, siteToRegister } from "../library/studySites";
import { useCommitMutation } from "../queries/provider";
import { fireAndForget } from "../lib/fireAndForget";

/** The `seq` each tab's webview (by key) was last told to open: a tab shown again is not reloaded. */
const opened = new Map<string, number>();
/** The tab left this window with its webview: a return opens (attaches) it again rather than only resizing it. */
export const forgetOpened = (key: string) => void opened.delete(key);
/**
 * Tabs whose view just unmounted. Their webview is hidden after the current task unless the same
 * tab mounts again first (StrictMode's second mount, a move to another pane): a hide sent between
 * two shows could reach the backend last and leave the page blank until the next resize.
 */
const leaving = new Set<string>();
/** A WebView2 shown again needs a moment to draw; the still under it stays until then. */
const SHOW_SETTLE_MS = 150;
/** How long the bounds are checked every frame after the placeholder appears or resizes (layout settling, fonts, banners). */
const FOLLOW_MS = 600;
/** How long a still captured ahead of an overlay (see `warm`) may stand in for the page. */
const WARM_MS = 10_000;
/** Panes whose popovers and menus stay inside the pane, off the page webview (the nav's open beside it). */
const OFF_PAGE = new Set(["list", "chat"]);

function boundsOf(el: HTMLElement | null): Bounds | null {
  const r = el?.getBoundingClientRect();
  return r ? { x: r.left, y: r.top, width: r.width, height: r.height } : null;
}

const PAGE_TABS: readonly CompanionTab[] = ["note", "summary", "learn", "stickies"];

/** The saved article's tools on the Page toolbar, the companion marked when the article has stickies for its deck. */
function SavedTools(props: { view: ArticleView; act: DocActions; companion: boolean; onCompanion: () => void; rerender?: MenuItem }) {
  const stickies = useStickies(props.view.article.id).saved.length > 0;
  return <ArticleTools {...props} stickies={stickies} />;
}

export interface PageLang {
  mode: LanguageMode;
  percent: number;
}

/** The overlay's switch and ratio for a language choice: 原文 = off, 訳文 = 100 %. */
export const overlayOf = (l: PageLang) => ({ enabled: l.mode !== "original", percent: l.mode === "translated" ? null : l.percent });

/** The overlay's tooltip text in the display language. */
export const overlayLabels = (t: T): OverlayLabels => ({
  lang: t.lang,
  original: t("reader.original"),
  translated: t("reader.translated"),
  flip: t("overlay.flip"),
  translating: t("reader.translatingEllipsis"),
  failed: t("overlay.failed"),
  retry: t("overlay.retry"),
  save_word: t("vocab.save"),
  saved_word: t("vocab.savedShort"),
  outline: t("browserView.outline"),
  translate_page: t("browserView.translate"),
  retranslate_page: t("browserView.retranslate"),
  pdf_failed: t("browserView.pdfFailed"),
  pdf_layout: t("browserView.pdfLayout"),
  pdf_scroll: t("browserView.pdfScroll"),
  pdf_single: t("browserView.pdfSingle"),
  pdf_spread: t("browserView.pdfSpread"),
  pdf_cover: t("browserView.pdfCover"),
  pdf_spread_rtl: t("browserView.pdfSpreadRtl"),
  pdf_cover_rtl: t("browserView.pdfCoverRtl"),
  find: t("keys.docFind"),
});

/** https:// + host emphasized + the rest; a click (or a change of `editAt`) edits it, with the whole URL selected. */
function UrlBar({ url, editAt, onGo }: { url: string; editAt: number; onGo: (input: string) => void }) {
  const t = useT();
  const [draft, setDraft] = useState<string | null>(null);
  const [edited, setEdited] = useState(editAt);
  if (edited !== editAt) {
    setEdited(editAt);
    setDraft(url);
  }
  const input = useRef<HTMLInputElement>(null);
  const editing = draft != null;
  useEffect(() => {
    if (editing) {
      input.current?.select();
    }
  }, [editing]);
  if (editing) {
    return (
      <input
        ref={input}
        className="url-pill"
        value={draft}
        autoFocus
        spellCheck={false}
        aria-label={t("browserView.urlPlaceholder")}
        onChange={(e) => setDraft(e.target.value)}
        onBlur={() => setDraft(null)}
        onKeyDown={(e) => {
          if (e.nativeEvent.isComposing || (e.key !== "Enter" && e.key !== "Escape")) {
            return;
          }
          e.preventDefault();
          if (e.key === "Enter") {
            onGo(draft);
          }
          setDraft(null);
        }}
      />
    );
  }
  const m = /^([a-z][a-z0-9+.-]*:\/\/)([^/?#]*)(.*)$/i.exec(url);
  return (
    <button type="button" className="url-pill" title={url} onClick={() => setDraft(url)}>
      <span className="vh">{t("browserView.urlLabel")}</span>
      {m ? (
        <>
          {m[1]}
          <b>{m[2]}</b>
          {m[3]}
        </>
      ) : (
        url
      )}
    </button>
  );
}

/**
 * Toolbar plus a placeholder box for one Page tab; the tab's native webview is kept positioned
 * over the box. Page content never enters this (app) webview.
 */
export function BrowserView({
  tab,
  hidden,
  saved,
  view,
  act,
  saving,
  saveGroup,
  summaryRequest,
  lang,
  site,
  onNavigate,
  onLang,
  onSave,
  onReader,
  onError,
  onLoading,
}: {
  tab: PageTab;
  /** Its pane is out of sight, another being zoomed: the view stays mounted, so the webview follows by this. */
  hidden: boolean;
  saved: ArticleRow | null;
  /** The saved article's view (its summary), once loaded. */
  view: ArticleView | null;
  /** The saved article's actions, shared with the Reader's toolbar (H14). */
  act: DocActions | null;
  saving: boolean;
  /** The group a save also puts the page in (the one whose list is open). */
  saveGroup: string | null;
  /** Grows when the summary shortcut asks this tab to show or hide the companion's summary. */
  summaryRequest: number;
  lang: PageLang;
  /** The study site the page is on (design-review §43): its pages are kept as they are read. */
  site: StudySiteRow | null;
  /** Opens an http(s) URL typed in the URL bar or the home page. */
  onNavigate: (url: string) => void;
  onLang: (l: PageLang) => void;
  onSave: () => void;
  onReader: () => void;
  onError: (e: string) => void;
  /** The tab's page loads (the view opens it), or does not after all: the webview already showed it, or none could be made. */
  onLoading: (loading: boolean) => void;
}) {
  const t = useT();
  const commitMutation = useCommitMutation();
  const id = tab.key;
  const host = useRef<HTMLDivElement>(null);
  // Open app overlays (palette, popover, menu): the native webview would hide any it overlaps, so a still of it stands in.
  const covered = useCovered(host);
  const [still, setStill] = useState<string | null>(null);
  const companion = useCompanion(tab.id, PAGE_TABS, tab.companion);
  const seenSummary = useRef(summaryRequest);
  const onSummaryKey = useEffectEvent(() => companion.toggleTab("summary"));
  useEffect(() => {
    if (summaryRequest > seenSummary.current) {
      onSummaryKey();
    }
    seenSummary.current = summaryRequest;
  }, [summaryRequest]);
  const [editAt, setEditAt] = useState(0);
  /** The page as drawn now, decoded; null while it loads or off Windows. */
  const grab = useEffectEvent(async () => {
    const png = tab.loading ? null : await browser.capture(id).catch(() => null);
    if (png) {
      const img = new Image();
      img.src = png;
      await img.decode().catch(() => {});
    }
    return png;
  });
  /**
   * A capture takes a few hundred ms, and the overlay stays under the webview until it is done.
   * So a still is taken when the pointer reaches a control that opens one (`aria-haspopup`), and
   * the overlay that follows uses it (or waits for it, already under way) (H8).
   */
  const warm = useRef<{ png: Promise<string | null>; at: number; page: string } | null>(null);
  // A still of the previous page must not stand in for the next one.
  const page = `${tab.seq}:${tab.loading}`;
  const warmFor = (maxAge: number) => {
    const w = warm.current;
    return w && w.page === page && performance.now() - w.at < maxAge ? w : null;
  };
  const warmUp = useEffectEvent(() => {
    if (hidden || covered || warmFor(WARM_MS / 2)) {
      return;
    }
    warm.current = { png: grab(), at: performance.now(), page };
  });
  const takeStill = useEffectEvent(() => {
    const w = warmFor(WARM_MS);
    warm.current = null;
    return w ? w.png : grab();
  });
  // While an open is in flight, setBounds would re-show the previous page before the backend
  // knows a new one is loading; the open places the webview itself.
  const opening = useRef(false);
  /**
   * Opens the tab's URL at `b`; the caller places the webview again once it is done. False when it failed: there is still
   * no webview, and opening again at once would fail the same way, over and over.
   */
  const open = useEffectEvent((b: Bounds, focus?: string) => {
    opening.current = true;
    opened.set(id, tab.seq);
    onLoading(true);
    // A saved article's page opens where it was last read, in the Reader or here.
    const place = tab.saved == null ? undefined : readingPlaces.get(String(tab.saved));
    return browser
      .open(id, tab.url, b, focus, place && (place.page ?? { text: place.text, at: place.at }), tab.fromReader)
      .then(
        (loads) => {
          if (!loads) {
            onLoading(false);
          }
          return true;
        },
        (e: unknown) => {
          onLoading(false);
          onError(String(e));
          return false;
        },
      )
      .finally(() => {
        opening.current = false;
      });
  });
  const placeable = useEffectEvent(() => !hidden && !covered && !opening.current);
  /** The bounds last sent; `follow` sends again only on a change. */
  const sent = useRef("");
  const sync = useEffectEvent(async () => {
    while (true) {
      const b = boundsOf(host.current);
      if (!b || !placeable()) {
        return;
      }
      sent.current = JSON.stringify(b);
      // Narrow panes hide `.page-host` with `display: none` while a side panel covers it; hide the native webview too.
      if (!b.width || !b.height) {
        fireAndForget(browser.hide(id));
        return;
      }
      const exists = await browser.setBounds(id, b).catch(() => true); // also re-shows it
      // Evicted while hidden: the tab reopens its URL.
      if (exists || opening.current || !(await open(b))) {
        return;
      }
    }
  });
  /** The placeholder can move without resizing (a pane appearing beside it), which no ResizeObserver reports. */
  const followUntil = useRef(0);
  const follow = useEffectEvent(() => {
    const running = followUntil.current > performance.now();
    followUntil.current = performance.now() + FOLLOW_MS;
    if (running) {
      return;
    }
    const frame = () => {
      if (!host.current) {
        return;
      }
      if (JSON.stringify(boundsOf(host.current)) !== sent.current) {
        void sync();
      }
      if (performance.now() < followUntil.current) {
        requestAnimationFrame(frame);
      }
    };
    requestAnimationFrame(frame);
  });

  useLayoutEffect(() => {
    // Open each navigation once: showing the tab again (or a StrictMode re-run) must not
    // reload the page, which would also cancel the first load and lose its scroll target.
    if ((opened.get(id) ?? -1) >= tab.seq) {
      return;
    }
    void open(boundsOf(host.current)!, tab.focus).then(async (ok) => {
      // The new webview takes the keyboard when it is created: take it back for the URL bar (which also edits on a failure).
      if (tab.edit) {
        await getCurrentWebview()
          .setFocus()
          .catch(() => {});
        setEditAt((n) => n + 1);
      }
      return ok ? sync() : undefined;
    });
  }, [id, tab.seq, tab.focus, tab.edit]);

  useEffect(() => {
    let live = true;
    // At once and with no still: nothing shows where it was, and until it hides it lies over the pane that grew.
    if (hidden) {
      pageDrawn(id, null);
      fireAndForget(browser.hide(id));
      return;
    }
    if (!covered) {
      pageDrawn(id, () => host.current?.getBoundingClientRect());
      void (async () => {
        await sync();
        follow();
        await new Promise((r) => setTimeout(r, SHOW_SETTLE_MS));
        if (live) {
          setStill(null);
        }
      })();
      return () => {
        live = false;
      };
    }
    // The still is painted under the webview before it hides, so no blank frame shows in between.
    void (async () => {
      const png = await takeStill();
      if (png && live) {
        setStill(png);
        await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
      }
      if (!live) {
        return;
      }
      await browser.hide(id, png !== null).catch(() => {});
      // Overlays over the page wait for this before they show (H22).
      if (live) {
        pageDrawn(id, null);
      }
    })();
    return () => {
      live = false;
    };
  }, [id, covered, hidden]);

  useEffect(() => {
    const resize = () => {
      warm.current = null;
      void sync();
      follow();
    };
    const ro = new ResizeObserver(resize);
    ro.observe(host.current!);
    window.addEventListener("resize", resize);
    return () => {
      ro.disconnect();
      window.removeEventListener("resize", resize);
      followUntil.current = 0;
    };
  }, []);
  useEffect(() => {
    const over = (e: PointerEvent) => {
      const el = (e.target as Element).closest?.("[aria-haspopup]");
      if (el && !OFF_PAGE.has(el.closest("[data-pane]")?.getAttribute("data-pane") ?? "")) {
        warmUp();
      }
    };
    // A context menu opens when the right button is released, anywhere a row or a tab is: start on the press.
    const press = (e: PointerEvent) => void (e.button === 2 && warmUp());
    document.addEventListener("pointerover", over);
    document.addEventListener("pointerdown", press);
    return () => {
      document.removeEventListener("pointerover", over);
      document.removeEventListener("pointerdown", press);
    };
  }, []);

  useLayoutEffect(() => {
    leaving.delete(id);
    return () => {
      pageDrawn(id, null);
      leaving.add(id);
      queueMicrotask(() => {
        if (leaving.delete(id)) {
          fireAndForget(browser.hide(id));
        }
      });
    };
  }, [id]);

  const { url, loading } = tab;
  // A saved PDF's address means nothing to the user, and its viewer's page is not one to save.
  const pdf = isPdfPage(url);
  const shownUrl = !pdf ? url : saved && !isLocal(saved.original_url) ? saved.original_url : t("browserView.savedPdf");
  const current = saved && view && act && view.article.id === saved.id ? { view, act } : null;
  // While the next saved article's view loads, the one before keeps its strip and tools, as its page stays on screen:
  // dropping them for that moment resized the webview twice.
  const [kept, setKept] = useState(current);
  if (current && current.view !== kept?.view) {
    setKept(current);
  }
  const held = current ?? (saved && loading ? kept : null);
  const shown = held?.view ?? null;
  const shownAct = held?.act ?? null;
  // Never marked in the page: its own scripts would read the words the user is learning there. The 学習 tab lists them.
  const learning = useLearning(shown);
  const copyUrl = () => navigator.clipboard.writeText(url).catch((e: unknown) => onError(String(e)));

  // Each page of a study site is kept once it has loaded, from what the tab shows.
  const siteId = site?.id ?? null;
  const captured = useRef<string | null>(null);
  useEffect(() => {
    if (loading || siteId == null || pdf) {
      return;
    }
    const k = `${siteId} ${url}`;
    if (captured.current === k) {
      return;
    }
    captured.current = k;
    // Unasked for, so it fails quietly: a page that does not answer (busy, too large) is kept on a later visit.
    fireAndForget(commitMutation(api.captureSitePage(id, siteId)));
  }, [id, loading, url, siteId, pdf, commitMutation]);
  const siteAct = (task: Promise<Mutated<unknown>>) => void commitMutation(task).catch((e: unknown) => onError(String(e)));
  const register = siteToRegister(url);
  const registerItem: MenuItem[] =
    site || !register || pdf
      ? []
      : [{ label: t("browserView.registerSite"), onSelect: () => siteAct(api.createStudySite(register.name, register.prefix, NEW_SITE_PROFILE)) }];
  const resumeIsHere = !!site && samePage(site.resume_url, url);
  return (
    <div className="doc">
      <div className="docbar pg">
        <ViewSeg page onReader={onReader} onPage={() => {}} readerDisabled={!saved} />
        <div className="vsep" />
        <LangSeg mode={lang.mode} percent={lang.percent} onChange={(mode, percent) => onLang({ mode, percent })} label={t("browserView.translate")} />
        <div className="vsep" />
        <button
          className="ib"
          onClick={() => browser.go(id, "back")}
          disabled={tab.canGoBack === false}
          aria-label={t("browserView.back")}
          title={t("browserView.back")}
        >
          <Icon name="left" />
        </button>
        <button
          className="ib"
          onClick={() => browser.go(id, "forward")}
          disabled={tab.canGoForward === false}
          aria-label={t("browserView.forward")}
          title={t("browserView.forward")}
        >
          <Icon name="right" />
        </button>
        <button className="ib" onClick={() => browser.go(id, "reload")} aria-label={t("browserView.reload")} title={t("browserView.reload")}>
          <Icon name="reload" />
        </button>
        <button className="ib" onClick={() => onNavigate(homeOf(getEngine()))} aria-label={t("browserView.home")} title={t("browserView.home")}>
          <Icon name="home" />
        </button>
        <UrlBar
          url={shownUrl}
          editAt={editAt}
          onGo={(input) => {
            // What the bar shows for a saved PDF is no address of the page: unchanged, it asks for nothing.
            if (pdf && input === shownUrl) {
              return;
            }
            const next = toNavigation(input, getEngine());
            if (next) {
              onNavigate(next);
            }
          }}
        />
        {site && (
          <span className="site-tools">
            <span className="site-badge" title={t("browserView.siteBadge", { name: site.name })}>
              <Icon name="site" size="sm" />
              <span className="lbl">{site.name}</span>
            </span>
            <button
              className={`tb${resumeIsHere ? " on" : ""}`}
              onClick={() => siteAct(api.setStudySiteResume(site.id, url))}
              disabled={resumeIsHere || loading}
              title={resumeIsHere ? t("browserView.resumeIsHere") : t("browserView.resumeHere")}
            >
              <Icon name="flag" />
              {t("browserView.resumeHere")}
            </button>
            <button
              className={`tb${site.profile.passthrough_keys ? " on" : ""}`}
              aria-pressed={site.profile.passthrough_keys}
              onClick={() => siteAct(api.updateStudySite(site.id, { profile: { ...site.profile, passthrough_keys: !site.profile.passthrough_keys } }))}
              title={t("browserView.keyGuardHint")}
            >
              <Icon name="keyboard" />
              {t("browserView.keyGuard")}
            </button>
          </span>
        )}
        {saved && (
          <span className="indexed" title={t("browserView.indexed")}>
            <Icon name="check" />
            <span className="lbl">{t("browserView.indexed")}</span>
          </span>
        )}
        {shown && shownAct ? (
          <SavedTools
            view={shown}
            act={shownAct}
            companion={companion.open}
            onCompanion={companion.toggle}
            rerender={
              pdf ? undefined : { label: saving ? t("browserView.saving") : t("browserView.saveRendered"), onSelect: onSave, disabled: saving || loading }
            }
          />
        ) : (
          !saved &&
          !pdf && (
            <div className="docbar-r">
              <button
                className="tb pri"
                onClick={onSave}
                disabled={saving || loading}
                title={
                  saveGroup
                    ? `${t("browserView.addHint")}
${t("browserView.addToGroup", { name: saveGroup })}`
                    : t("browserView.addHint")
                }
              >
                <Icon name="import" />
                {saving ? t("browserView.adding") : t("browserView.add")}
              </button>
              <Menu
                className="tb"
                label={t("browserView.more")}
                align="right"
                trigger={<Icon name="more" />}
                items={[{ label: t("articleMenu.copyUrl"), onSelect: () => void copyUrl() }, ...registerItem]}
              />
            </div>
          )
        )}
      </div>
      <div
        className={`page-progress${loading ? " on" : ""}`}
        role={loading ? "progressbar" : undefined}
        aria-label={loading ? t("browserView.loading") : undefined}
      >
        <b />
      </div>
      <div className="doc-body">
        <div ref={host} className="page-host" data-page-key={id}>
          {still && <img className="page-still" src={still} alt="" />}
        </div>
        {/* Beside the page; the webview shrinks to the placeholder. */}
        {companion.open && shown && shownAct && (
          <CompanionPanel tabs={PAGE_TABS} tab={companion.tab} onTab={companion.show} onClose={companion.close} counts={{ learn: learning.count }}>
            {companion.tab === "note" ? (
              <NotePanel key={shown.article.id} view={shown} onClose={companion.close} />
            ) : companion.tab === "learn" ? (
              <LearnPane
                view={shown}
                learning={learning}
                suggestCheck={site != null}
                exercise={site?.profile.passthrough_keys === true}
                onDoc={shownAct.onDoc}
                onConcept={shownAct.onConcept}
              />
            ) : companion.tab === "summary" ? (
              <SummaryPane view={shown} onSummarize={shownAct.onSummarize} onSource={(b) => shownAct.onFocusBlock(b, "summary")} />
            ) : (
              <StickyDeck
                key={shown.article.id}
                article={shown.article.id}
                blocks={shown.blocks}
                onSource={(b) => shownAct.onFocusBlock(b, "sticky")}
                onNote={(text) => addToNote(shown, text)}
                onWord={(word) => commitMutation(api.vocabAdd(word))}
              />
            )}
          </CompanionPanel>
        )}
      </div>
    </div>
  );
}
