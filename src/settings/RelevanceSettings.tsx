import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { SetRow, Switch } from "../ui/SetRow";
import { api } from "../api";
import { relevanceStatusQueryOptions } from "../queries/library";
import { useCommitMutation } from "../queries/provider";
import { useT } from "../i18n";

const THRESHOLDS = [2, 3, 4, 5];

export function RelevanceSettings() {
  const t = useT();
  const commitMutation = useCommitMutation();
  const statusQuery = useQuery(relevanceStatusQueryOptions());
  const st = statusQuery.data ?? null;
  const loadError = statusQuery.error != null ? String(statusQuery.error) : null;
  const [status, setStatus] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  async function run(task: () => Promise<string | null | void>) {
    setError(null);
    await task().then(
      (done) => setStatus(done ?? null),
      (e: unknown) => setError(String(e)),
    );
  }

  const shownError = error ?? loadError;
  if (!st) {
    return shownError ? (
      <p className="msg error-text" role="alert">
        {t.msg(shownError)}
      </p>
    ) : null;
  }
  const outdated = st.stale + st.unscored;
  return (
    <div className="grp">
      {!st.has_profile && (
        <p className="note warn" role="note">
          {t("relevanceSettings.noProfile")}
        </p>
      )}
      <SetRow title={t("relevanceSettings.auto")} htmlFor="auto-relevance" desc={t("relevanceSettings.autoDesc")}>
        <Switch id="auto-relevance" checked={st.auto && st.has_profile} onChange={(on) => run(() => commitMutation(api.setAutoRelevance(on)))} />
      </SetRow>
      <SetRow title={t("relevanceSettings.threshold")} htmlFor="relevance-threshold" desc={t("relevanceSettings.thresholdDesc")}>
        <select
          id="relevance-threshold"
          className="select"
          value={st.threshold}
          onChange={(e) => run(() => commitMutation(api.setRelevanceThreshold(Number(e.target.value))))}
        >
          {THRESHOLDS.map((n) => (
            <option key={n} value={n}>
              {t("relevanceSettings.atLeast", { n })}
            </option>
          ))}
        </select>
      </SetRow>
      <SetRow title={t("relevanceSettings.rescore")} desc={t("relevanceSettings.counts", { scored: st.scored, stale: st.stale, unscored: st.unscored })}>
        <button
          className="btn"
          disabled={!st.has_profile || outdated === 0}
          onClick={() => run(async () => t("relevanceSettings.queued", { n: await commitMutation(api.rescoreRelevance(null)) }))}
        >
          {t("relevanceSettings.rescoreAll")}
        </button>
      </SetRow>
      {status && (
        <p role="status" className="msg">
          {status}
        </p>
      )}
      {shownError && (
        <p className="msg error-text" role="alert">
          {t.msg(shownError)}
        </p>
      )}
    </div>
  );
}
