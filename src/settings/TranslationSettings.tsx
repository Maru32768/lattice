import { useEffect, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { SetRow, Switch } from "../ui/SetRow";
import { api, type EngineKind, type EngineSettings, type Form } from "../api";
import {
  autoTranslateOwnLanguageQueryOptions,
  autoTranslateQueryOptions,
  pageTranslateSkipSitesQueryOptions,
  settingsKeys,
  translateEngineQueryOptions,
  translateFormQueryOptions,
  translateInstructionsQueryOptions,
  translateKeepTermsQueryOptions,
  translateParallelQueryOptions,
  translationPromptQueryOptions,
} from "../queries/settings";
import { useCommitMutation } from "../queries/provider";
import { ON_SWITCH_KEY, setTranslateOnSwitch, translateOnSwitch } from "../reader/mixed";
import { useT } from "../i18n";
import { useSynced } from "../lib/prefs";
import { useDirty } from "../lib/dirty";

const MAX_INSTRUCTIONS = 2000;
/** `translate::MAX_PARALLEL`. */
const MAX_PARALLEL = 8;

/** The model the translation server loaded, or why it cannot be reached (a backend message). */
type Connection = { ok: boolean; text: string } | null;

export function TranslationSettings() {
  const t = useT();
  const queryClient = useQueryClient();
  const commitMutation = useCommitMutation();
  const engineQuery = useQuery(translateEngineQueryOptions());
  const keepTermsQuery = useQuery(translateKeepTermsQueryOptions());
  const formQuery = useQuery(translateFormQueryOptions());
  const autoQuery = useQuery(autoTranslateQueryOptions());
  const ownLangQuery = useQuery(autoTranslateOwnLanguageQueryOptions());
  const parallelQuery = useQuery(translateParallelQueryOptions());
  const instructionsQuery = useQuery(translateInstructionsQueryOptions());
  const skipSitesQuery = useQuery(pageTranslateSkipSitesQueryOptions());
  const promptQuery = useQuery(translationPromptQueryOptions());

  const [pendingEngine, setPendingEngine] = useState<EngineKind | null>(null);
  const engine: EngineKind = pendingEngine ?? engineQuery.data?.engine ?? "llm";
  const savedUrl = engineQuery.data?.local_url ?? "";
  const [urlDraft, setUrlDraft] = useState<string | null>(null);
  const url = urlDraft ?? savedUrl;

  const [connection, setConnection] = useState<Connection>(null);
  const checkSeq = useRef(0);

  const [pendingKeepTerms, setPendingKeepTerms] = useState<boolean | null>(null);
  const [pendingForm, setPendingForm] = useState<{ value: Form | null } | null>(null);
  const [pendingAuto, setPendingAuto] = useState<boolean | null>(null);
  const [pendingOwnLang, setPendingOwnLang] = useState<boolean | null>(null);
  const [pendingParallel, setPendingParallel] = useState<number | null>(null);

  const on = pendingKeepTerms ?? keepTermsQuery.data ?? true;
  const form: Form | null = pendingForm ? pendingForm.value : (formQuery.data ?? null);
  const [onSwitch, setOnSwitch] = useSynced(ON_SWITCH_KEY, translateOnSwitch);
  const onSave = pendingAuto ?? autoQuery.data ?? false;
  const parallel = pendingParallel ?? parallelQuery.data ?? 3;
  const ownLanguage = pendingOwnLang ?? ownLangQuery.data ?? false;

  const savedInstructions = instructionsQuery.data ?? "";
  const [instructionsDraft, setInstructionsDraft] = useState<string | null>(null);
  const instructions = instructionsDraft ?? savedInstructions;

  const savedSites = skipSitesQuery.data ?? "";
  const [sitesDraft, setSitesDraft] = useState<string | null>(null);
  const sites = sitesDraft ?? savedSites;

  const prompt = promptQuery.data ?? "";
  const [status, setStatus] = useState<string | null>(null);
  const [sitesStatus, setSitesStatus] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  useDirty(
    (engineQuery.data !== undefined && url.trim() !== savedUrl) ||
      (instructionsQuery.data !== undefined && instructions.trim() !== savedInstructions) ||
      (skipSitesQuery.data !== undefined && sites !== savedSites),
  );

  function checkServer(targetUrl: string) {
    const check = ++checkSeq.current;
    setConnection(null);
    api.checkTranslateLocal(targetUrl).then(
      (model) => {
        if (check === checkSeq.current) {
          setConnection({ ok: true, text: model });
        }
      },
      (e: unknown) => {
        if (check === checkSeq.current) {
          setConnection({ ok: false, text: String(e) });
        }
      },
    );
  }

  const autoCheckUrl = engineQuery.data?.engine === "local" ? engineQuery.data.local_url : null;
  useEffect(() => {
    if (autoCheckUrl === null) {
      return;
    }
    const check = ++checkSeq.current;
    let active = true;
    api.checkTranslateLocal(autoCheckUrl).then(
      (model) => {
        if (active && check === checkSeq.current) {
          setConnection({ ok: true, text: model });
        }
      },
      (e: unknown) => {
        if (active && check === checkSeq.current) {
          setConnection({ ok: false, text: String(e) });
        }
      },
    );
    return () => {
      active = false;
    };
  }, [autoCheckUrl]);

  async function saveEngine(value: EngineKind) {
    setPendingEngine(value);
    setError(null);
    try {
      const stored = await commitMutation(api.setTranslateEngine(value, savedUrl));
      queryClient.setQueryData<EngineSettings>(settingsKeys.translateEngine(), { engine: value, local_url: stored });
      if (value === "local") {
        checkServer(stored);
      }
    } catch (e) {
      setError(String(e));
    }
    setPendingEngine((cur) => (cur === value ? null : cur));
  }

  async function saveUrl() {
    setError(null);
    const sent = urlDraft;
    try {
      const stored = await commitMutation(api.setTranslateEngine(engine, url));
      queryClient.setQueryData<EngineSettings>(settingsKeys.translateEngine(), { engine, local_url: stored });
      setUrlDraft((cur) => (cur === sent ? null : cur));
      checkServer(stored);
    } catch (e) {
      setError(String(e));
    }
  }

  async function toggle(value: boolean) {
    setPendingKeepTerms(value);
    setError(null);
    try {
      await commitMutation(api.setTranslateKeepTerms(value));
      queryClient.setQueryData(settingsKeys.translateKeepTerms(), value);
    } catch (e) {
      setError(String(e));
    }
    setPendingKeepTerms((cur) => (cur === value ? null : cur));
  }

  async function saveForm(value: Form | null) {
    const marker = { value };
    setPendingForm(marker);
    setError(null);
    try {
      await commitMutation(api.setTranslateForm(value));
      queryClient.setQueryData(settingsKeys.translateForm(), value);
    } catch (e) {
      setError(String(e));
    }
    setPendingForm((cur) => (cur === marker ? null : cur));
  }

  async function toggleOnSave(value: boolean) {
    setPendingAuto(value);
    setError(null);
    try {
      await commitMutation(api.setAutoTranslate(value));
      queryClient.setQueryData(settingsKeys.autoTranslate(), value);
    } catch (e) {
      setError(String(e));
    }
    setPendingAuto((cur) => (cur === value ? null : cur));
  }

  async function toggleOwnLanguage(value: boolean) {
    setPendingOwnLang(value);
    setError(null);
    try {
      await commitMutation(api.setAutoTranslateOwnLanguage(value));
      queryClient.setQueryData(settingsKeys.autoTranslateOwnLanguage(), value);
    } catch (e) {
      setError(String(e));
    }
    setPendingOwnLang((cur) => (cur === value ? null : cur));
  }

  async function saveParallel(n: number) {
    setPendingParallel(n);
    setError(null);
    try {
      await commitMutation(api.setTranslateParallel(n));
      queryClient.setQueryData(settingsKeys.translateParallel(), n);
    } catch (e) {
      setError(String(e));
    }
    setPendingParallel((cur) => (cur === n ? null : cur));
  }

  async function saveInstructions() {
    setError(null);
    setStatus(null);
    const sent = instructionsDraft;
    const trimmed = instructions.trim();
    try {
      await commitMutation(api.setTranslateInstructions(instructions));
      queryClient.setQueryData(settingsKeys.translateInstructions(), trimmed);
      setInstructionsDraft((cur) => (cur === sent ? null : cur));
      setStatus(t("common.saved"));
    } catch (e) {
      setError(String(e));
    }
  }

  async function saveSites() {
    setError(null);
    const sent = sitesDraft;
    try {
      const stored = await commitMutation(api.setPageTranslateSkipSites(sites));
      queryClient.setQueryData(settingsKeys.pageTranslateSkipSites(), stored);
      setSitesDraft((cur) => (cur === sent ? null : cur));
      setSitesStatus(t("common.saved"));
    } catch (e) {
      setError(String(e));
    }
  }

  const local = engine === "local";
  const loadError =
    engineQuery.error ??
    keepTermsQuery.error ??
    formQuery.error ??
    autoQuery.error ??
    ownLangQuery.error ??
    parallelQuery.error ??
    instructionsQuery.error ??
    skipSitesQuery.error;
  const shownError = error ?? (loadError != null ? String(loadError) : null);

  return (
    <div className="grp">
      <SetRow title={t("translationSettings.engine")} htmlFor="tr-engine" desc={t("translationSettings.engineDesc")}>
        <select
          id="tr-engine"
          className="select"
          value={engine}
          disabled={engineQuery.data === undefined}
          onChange={(e) => void saveEngine(e.target.value as EngineKind)}
        >
          <option value="llm">{t("translationSettings.engineLlm")}</option>
          <option value="local">{t("translationSettings.engineLocal")}</option>
        </select>
      </SetRow>
      {local && (
        <div className="set wide">
          <label className="h" htmlFor="tr-local-url">
            {t("translationSettings.localUrl")}
          </label>
          <div className="d">{t("translationSettings.localUrlDesc")}</div>
          <input
            id="tr-local-url"
            className="input"
            value={url}
            spellCheck={false}
            placeholder="http://127.0.0.1:8077"
            onChange={(e) => setUrlDraft(e.target.value)}
          />
          <div className="acts">
            <button className="btn sm" onClick={saveUrl} disabled={url === savedUrl}>
              {t("common.save")}
            </button>
            <button className="btn sm" onClick={() => checkServer(url)}>
              {t("translationSettings.localCheck")}
            </button>
            {connection && (
              <span className={connection.ok ? "muted" : "error-text"} role="status">
                {connection.ok ? t("translationSettings.localConnected", { model: connection.text }) : t.msg(connection.text)}
              </span>
            )}
          </div>
        </div>
      )}
      <SetRow title={t("translationSettings.onSwitch")} htmlFor="tr-on-switch" desc={t("translationSettings.onSwitchDesc")}>
        <Switch
          id="tr-on-switch"
          checked={onSwitch}
          onChange={(v) => {
            setOnSwitch(v);
            setTranslateOnSwitch(v);
          }}
        />
      </SetRow>
      <SetRow title={t("translationSettings.onSave")} htmlFor="tr-on-save" desc={t("translationSettings.onSaveDesc")}>
        <Switch id="tr-on-save" checked={onSave} disabled={autoQuery.data === undefined} onChange={toggleOnSave} />
      </SetRow>
      <SetRow title={t("translationSettings.onSaveOwn")} htmlFor="tr-on-save-own" desc={t("translationSettings.onSaveOwnDesc")}>
        <Switch id="tr-on-save-own" checked={ownLanguage} disabled={!onSave || ownLangQuery.data === undefined} onChange={toggleOwnLanguage} />
      </SetRow>
      <SetRow title={t("translationSettings.parallel")} htmlFor="tr-parallel" desc={t("translationSettings.parallelDesc")}>
        <select
          id="tr-parallel"
          className="select"
          value={parallel}
          disabled={parallelQuery.data === undefined}
          onChange={(e) => void saveParallel(Number(e.target.value))}
        >
          {Array.from({ length: MAX_PARALLEL }, (_, i) => i + 1).map((n) => (
            <option key={n} value={n}>
              {n}
            </option>
          ))}
        </select>
      </SetRow>
      <SetRow
        title={t("translationSettings.keepTerms")}
        htmlFor="keep-terms"
        desc={local ? t("translationSettings.localIgnores") : t("translationSettings.keepTermsDesc")}
      >
        <Switch id="keep-terms" checked={on} disabled={local || keepTermsQuery.data === undefined} onChange={toggle} />
      </SetRow>
      <SetRow title={t("translationSettings.form")} htmlFor="tr-form" desc={t("translationSettings.formDesc")}>
        <select
          id="tr-form"
          className="select"
          value={form ?? ""}
          disabled={formQuery.data === undefined}
          onChange={(e) => void saveForm((e.target.value || null) as Form | null)}
        >
          <option value="">{t("translationSettings.formAny")}</option>
          <option value="plain">{t("translationSettings.formPlain")}</option>
          <option value="polite">{t("translationSettings.formPolite")}</option>
        </select>
      </SetRow>
      <div className="set wide">
        <label className="h" htmlFor="tr-instructions">
          {t("translationSettings.instructions")}
        </label>
        <div className="d">{local ? t("translationSettings.localIgnores") : t("translationSettings.instructionsDesc")}</div>
        <textarea
          id="tr-instructions"
          value={instructions}
          rows={4}
          maxLength={MAX_INSTRUCTIONS}
          placeholder={t("common.none")}
          disabled={local || instructionsQuery.data === undefined}
          onChange={(e) => {
            setInstructionsDraft(e.target.value);
            setStatus(null);
          }}
        />
        <div className="acts">
          <button
            className="btn sm"
            onClick={saveInstructions}
            disabled={local || instructionsQuery.data === undefined || instructions.trim() === savedInstructions}
          >
            {t("common.save")}
          </button>
          <span className="muted">{status ?? `${instructions.length} / ${MAX_INSTRUCTIONS}`}</span>
        </div>
        {!local && (
          <details>
            <summary>{t("translationSettings.showPrompt")}</summary>
            <pre aria-label={t("translationSettings.prompt")}>{prompt}</pre>
          </details>
        )}
      </div>
      <div className="set wide">
        <label className="h" htmlFor="tr-skip-sites">
          {t("translationSettings.skipSites")}
        </label>
        <div className="d">
          {t.rich("translationSettings.skipSitesDesc", {
            code: <code>*</code>,
            code2: <code>www.google.*</code>,
            code3: <code>https://example.com/docs/*</code>,
            code4: <code>!x.com/*/status/*</code>,
          })}
        </div>
        <textarea
          id="tr-skip-sites"
          value={sites}
          rows={5}
          spellCheck={false}
          placeholder={t("common.none")}
          disabled={skipSitesQuery.data === undefined}
          onChange={(e) => {
            setSitesDraft(e.target.value);
            setSitesStatus(null);
          }}
        />
        <div className="acts">
          <button className="btn sm" onClick={saveSites} disabled={skipSitesQuery.data === undefined || sites === savedSites}>
            {t("common.save")}
          </button>
          {sitesStatus && <span className="muted">{sitesStatus}</span>}
        </div>
      </div>
      {shownError && (
        <p className="msg error-text" role="alert">
          {t.msg(shownError)}
        </p>
      )}
    </div>
  );
}
