import { useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { api, type DetectedCli } from "../api";
import { llmSettingsQueryOptions, localClisQueryOptions } from "../queries/settings";
import { useCommitMutation } from "../queries/provider";
import { ActionKey, Kbd } from "../ui/Icon";
import { useCover } from "../ui/Popover";
import { useT } from "../i18n";
import { useBindings } from "../lib/keys";
import { actionLabel, afterFirst, keyLabel, type KeyScope } from "../lib/keymap";
import { LangSeg } from "../reader/Reader";
import { dropsGap, shownTranslation, translatedSentences, useSmartMix, type LanguageMode } from "../reader/mixed";
import { PROVIDERS } from "../settings/providers";
import { SAMPLE, SAMPLE_BLOCK } from "./firstRunSample";

/** States board #8: an empty library. */
export function FirstRun({
  onPaste,
  onFeeds,
  onImport,
  onMarkdown,
  onSettings,
}: {
  onPaste: () => void;
  onFeeds: () => void;
  onImport: () => void;
  onMarkdown: () => void;
  onSettings: () => void;
}) {
  const t = useT();
  return (
    <section className="first-run" aria-label={t("app.firstRun")}>
      <h1>{t("app.firstRun")}</h1>
      <div className="first-cards">
        <button className="btn" onClick={onPaste}>
          <span className="h">{t("app.pasteUrl")}</span>
          <span className="muted">
            <ActionKey id="palette" />
            {t("app.pasteHint")}
          </span>
        </button>
        <button className="btn" onClick={onFeeds}>
          <span className="h">{t("common.addFeed")}</span>
          <span className="muted">{t("app.feedHint")}</span>
        </button>
        <button className="btn" onClick={onImport}>
          <span className="h">{t("common.bulkImport")}</span>
          <span className="muted">{t("app.bulkHint")}</span>
        </button>
        <button className="btn" onClick={onMarkdown}>
          <span className="h">{t("common.importMarkdown")}</span>
          <span className="muted">{t("app.markdownHint")}</span>
        </button>
      </div>
      <SamplePreview />
      <p className="muted">{t("app.localFeatures")}</p>
      <ProviderSetup onSettings={onSettings} />
      <p className="muted">{t("app.aiPrivacy")}</p>
    </section>
  );
}

/** The mixed and side-by-side views tried on a bundled translation, with no AI. */
function SamplePreview() {
  const t = useT();
  const [mode, setMode] = useState<LanguageMode>("mixed");
  const [percent, setPercent] = useState(50);
  const [smart] = useSmartMix();
  const shown = translatedSentences([SAMPLE_BLOCK], mode, percent, "lattice:first-run", { smart });
  const { text, pieces } = SAMPLE_BLOCK;
  const isShown = (i: number) => shown.has(`0:${i}`);
  return (
    <section className="first-sample" aria-label={t("app.sample")}>
      <h2>{t("app.sample")}</h2>
      <p className="muted">{t("app.sampleHint")}</p>
      <div className="first-sample-bar">
        <LangSeg
          mode={mode}
          percent={percent}
          bilingual
          onChange={(m, p) => {
            setMode(m);
            setPercent(p);
          }}
        />
      </div>
      {mode === "bilingual" ? (
        <div className="first-sample-text">
          {SAMPLE.map((s) => (
            <div className="first-sample-pair" key={s.en}>
              <p lang="en">{s.en}</p>
              <p lang="ja">{s.ja}</p>
            </div>
          ))}
        </div>
      ) : (
        <p className="first-sample-text" lang="en">
          {pieces.map((p, i) =>
            p.translation != null && isShown(i) ? (
              <span key={i} lang="ja" className="tr">
                {shownTranslation(p.translation)}
              </span>
            ) : dropsGap(text, pieces, i, isShown) ? null : (
              <span key={i}>{text.slice(p.start, p.end)}</span>
            ),
          )}
        </p>
      )}
    </section>
  );
}

/** Offers a CLI found on PATH as the provider in one click while none was chosen; otherwise points to the settings. */
function ProviderSetup({ onSettings }: { onSettings: () => void }) {
  const t = useT();
  const commitMutation = useCommitMutation();
  const llmQuery = useQuery(llmSettingsQueryOptions());
  const clisQuery = useQuery(localClisQueryOptions());
  const [chosenCli, setChosenCli] = useState<DetectedCli | null>(null);
  const [state, setState] = useState<"offer" | "saving" | "done" | "chosen">("offer");
  const [error, setError] = useState<string | null>(null);
  const found = chosenCli ?? (llmQuery.data && !llmQuery.data.configured ? (clisQuery.data?.[0] ?? null) : null);
  const link = (
    <button className="linkish" onClick={onSettings}>
      {t("app.setUp")}
    </button>
  );
  if (!found) {
    return <p className="muted">{t.rich("app.needsProvider", { link })}</p>;
  }
  const name = PROVIDERS.find((p) => p.value === found.provider)?.label ?? found.provider;
  const use = async () => {
    setError(null);
    setChosenCli(found);
    setState("saving");
    try {
      // Another window may have chosen a provider since this screen asked.
      if ((await api.llmSettings()).configured) {
        setState("chosen");
        return;
      }
      await commitMutation(api.setLlmChain([{ kind: found.provider, model: null }]));
      setState("done");
    } catch (e) {
      setError(String(e));
      setState("offer");
    }
  };
  return (
    <div className="first-cli">
      {state === "done" ? (
        <p role="status">{t.rich("app.cliSet", { name, link })}</p>
      ) : state === "chosen" ? (
        <p role="status">{t.rich("app.providerChosen", { link })}</p>
      ) : (
        <>
          <p>{t("app.cliFound", { name })}</p>
          <button className="btn pri" onClick={() => void use()} disabled={state === "saving"}>
            {t("app.useCli", { name })}
          </button>
        </>
      )}
      {error && (
        <p role="alert" className="error-text">
          {t.msg(error)}
        </p>
      )}
    </div>
  );
}

/** Shown a moment after the first key of a two-key binding: what can follow it where the keyboard is. */
export function PrefixHint({ first, scope }: { first: string; scope: KeyScope }) {
  const t = useT();
  const bindings = useBindings();
  const ref = useRef<HTMLDivElement>(null);
  useCover(ref, true);
  return (
    <div ref={ref} className="prefix-hint" role="status">
      <Kbd>{keyLabel(first)}</Kbd>
      {afterFirst(bindings, first, scope).map(([id, seconds]) => (
        <span key={id}>
          {seconds.map((k) => (
            <Kbd key={k}>{keyLabel(k)}</Kbd>
          ))}{" "}
          {actionLabel(t, id)}
        </span>
      ))}
    </div>
  );
}
