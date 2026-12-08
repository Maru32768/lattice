import { Fragment, useEffect, useState, type ReactNode } from "react";
import { api, r2 } from "../api";
import { ModelSettings } from "./ModelSettings";
import { TranslationSettings } from "./TranslationSettings";
import { InstructionSettings } from "./InstructionSettings";
import { SummarySettings } from "./SummarySettings";
import { ChatSettings } from "./ChatSettings";
import { ClassifySettings } from "./ClassifySettings";
import { RelevanceSettings } from "./RelevanceSettings";
import { FilterEditor } from "../feeds/FeedFilterEditor";
import { RenderSettings } from "./RenderSettings";
import { ImageSettings } from "./ImageSettings";
import { BackupSection } from "./BackupSection";
import { MobileSettings } from "./MobileSettings";
import { McpSettings } from "./McpSettings";
import { R2BackupSection } from "./R2BackupSection";
import { ExportSection } from "./ExportSection";
import { StorageSection } from "./StorageSection";
import { ShortcutSettings } from "./ShortcutSettings";
import { VimSettings } from "./VimSettings";
import { LanguageSettings } from "./LanguageSettings";
import { BrowserSettings } from "./BrowserSettings";
import { TaskbarSettings } from "./TaskbarSettings";
import { UpdateSection } from "../app/Update";
import "../ui/manage.css";
import { useT } from "../i18n";
import { BLOCKS, SECTIONS, type SettingsBlock, type SettingsSection } from "./sections";

function Body({ id, onChanged, onOpenUrl, onFeeds }: { id: SettingsBlock; onChanged: () => void; onOpenUrl: (url: string) => void; onFeeds: () => void }) {
  const t = useT();
  switch (id) {
    case "provider":
      return <ModelSettings />;
    case "translation":
      return <TranslationSettings />;
    case "profile":
      // The library reads whether there is a profile to rate importance against.
      return <InstructionSettings fields={["profile"]} onSaved={onChanged} />;
    case "instructions":
      return (
        <>
          <SummarySettings />
          <InstructionSettings fields={["summary", "chat"]} />
          <ChatSettings />
        </>
      );
    case "classify":
      return <ClassifySettings />;
    case "relevance":
      return <RelevanceSettings onChanged={onChanged} />;
    case "render":
      return <RenderSettings />;
    case "feedFilter":
      return (
        <div className="grp">
          <div className="set wide">
            <FilterEditor feedId={null} onSaved={onChanged} />
          </div>
          <div className="set">
            <div className="h">{t("settingsView.perFeedFilters")}</div>
            <div className="d">{t("settingsView.perFeedFiltersDesc")}</div>
            <div className="ctl">
              <button className="btn" onClick={onFeeds}>
                {t("nav.manageFeeds")}
              </button>
            </div>
          </div>
        </div>
      );
    case "images":
      return <ImageSettings />;
    case "language":
      return <LanguageSettings />;
    case "shortcuts":
      return <ShortcutSettings />;
    case "vim":
      return <VimSettings />;
    case "browser":
      return <BrowserSettings />;
    case "taskbar":
      return <TaskbarSettings />;
    case "backup":
      return <BackupSection />;
    case "mobile":
      return <MobileSettings />;
    case "mcp":
      return <McpSettings />;
    case "r2":
      return <R2BackupSection />;
    case "export":
      return <ExportSection />;
    case "storage":
      return <StorageSection />;
    case "update":
      return <UpdateSection onOpenUrl={onOpenUrl} />;
  }
}

/** The settings tab: the five sections on the left, each with its settings to jump to, the chosen one's settings on the right. */
export function SettingsView({
  section,
  onSection,
  block,
  ask,
  onFeeds,
  onChanged,
  onOpenUrl,
}: {
  section: SettingsSection;
  /** Shows section `s`, scrolled to `block`. */
  onSection: (s: SettingsSection, block?: SettingsBlock) => void;
  /** The setting to scroll to, each time `ask` changes. */
  block?: SettingsBlock;
  ask?: number;
  onFeeds: () => void;
  onChanged: () => void;
  /** Opens a web page (release notes) in the Page view. */
  onOpenUrl: (url: string) => void;
}) {
  const t = useT();
  const [counts, setCounts] = useState<{ models?: number; r2Failed?: boolean }>({});

  // Re-read on every switch so a count edited in one section shows when leaving it.
  useEffect(() => {
    void Promise.allSettled([api.llmSettings(), r2.status()]).then(([llm, r2s]) =>
      setCounts({
        models: llm.status === "fulfilled" ? llm.value.chain.length : undefined,
        r2Failed: r2s.status === "fulfilled" && !!r2s.value.last_error,
      }),
    );
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- the section is the trigger, not an input
  }, [section]);
  useEffect(() => {
    const el = block ? document.getElementById(`stg-${block}`) : null;
    const body = el?.parentElement;
    const main = body?.closest("main");
    if (!el || !body || !main) {
      return;
    }
    // Not scrollIntoView: it also scrolls the app's overflow-hidden ancestors, which pushes the whole window up past its bottom edge.
    const toTop = () => {
      main.scrollTop += el.getBoundingClientRect().top - main.getBoundingClientRect().top;
    };
    toTop();
    // The blocks above grow as their settings load: the block stays at the top until then, or until the user scrolls.
    const keep = new ResizeObserver(toTop);
    keep.observe(body);
    const stop = () => keep.disconnect();
    const timer = window.setTimeout(stop, 2000);
    main.addEventListener("wheel", stop, { once: true });
    main.addEventListener("pointerdown", stop, { once: true });
    return () => {
      stop();
      window.clearTimeout(timer);
      main.removeEventListener("wheel", stop);
      main.removeEventListener("pointerdown", stop);
    };
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- `ask` asks again for the same block
  }, [block, ask]);
  const badges: Partial<Record<SettingsSection, ReactNode>> = {
    ai: counts.models != null ? t("settingsView.models", { length: counts.models }) : null,
    data: counts.r2Failed ? <span className="error-text">{t("common.error")}</span> : null,
  };

  return (
    <div className="stg">
      <nav aria-label={t("settingsView.categories")}>
        {(Object.keys(SECTIONS) as SettingsSection[]).map((s) => (
          <Fragment key={s}>
            <button
              className={`ni${s === section ? " on" : ""}`}
              title={t(SECTIONS[s])}
              aria-current={s === section ? "page" : undefined}
              onClick={() => onSection(s)}
            >
              <span className="label">{t(SECTIONS[s])}</span>
              {badges[s] != null && <span className="n">{badges[s]}</span>}
            </button>
            {BLOCKS.filter((b) => b.section === s).map((b) => (
              <button key={b.id} className="ni sub" title={t(b.title)} onClick={() => onSection(s, b.id)}>
                <span className="label">{t(b.title)}</span>
              </button>
            ))}
          </Fragment>
        ))}
      </nav>
      <main key={section}>
        <div className="body">
          <header>
            <h1>{t(SECTIONS[section])}</h1>
          </header>
          {BLOCKS.filter((b) => b.section === section).map((b) => (
            <section key={b.id} id={`stg-${b.id}`} className="stg-block">
              <h2>{t(b.title)}</h2>
              {b.lead && <p className="lead">{typeof b.lead === "function" ? b.lead(t) : t(b.lead)}</p>}
              <Body id={b.id} onChanged={onChanged} onOpenUrl={onOpenUrl} onFeeds={onFeeds} />
            </section>
          ))}
        </div>
      </main>
    </div>
  );
}
