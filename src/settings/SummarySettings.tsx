import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { SetRow } from "../ui/SetRow";
import { api, type AutoSummarize } from "../api";
import { autoSummarizeQueryOptions } from "../queries/settings";
import { useCommitMutation } from "../queries/provider";
import { useT } from "../i18n";

/** The scores `relevance::SCORES` allows, as the 「重要」 threshold offers them. */
const THRESHOLDS = [2, 3, 4, 5];

const valueOf = (mode: AutoSummarize) => (typeof mode === "string" ? mode : String(mode.important));
const modeOf = (value: string): AutoSummarize => (value === "off" || value === "all" ? value : { important: Number(value) });

export function SummarySettings() {
  const t = useT();
  const commitMutation = useCommitMutation();
  const modeQuery = useQuery(autoSummarizeQueryOptions());
  const mode = modeQuery.data ?? "off";
  const loaded = modeQuery.data !== undefined;
  const loadError = modeQuery.error != null ? String(modeQuery.error) : null;
  const [error, setError] = useState<string | null>(null);

  async function save(m: AutoSummarize) {
    setError(null);
    try {
      await commitMutation(api.setAutoSummarize(m));
    } catch (e) {
      setError(String(e));
    }
  }

  const shownError = error ?? loadError;
  return (
    <div className="grp">
      <SetRow title={t("summarySettings.auto")} htmlFor="auto-summarize" desc={t("summarySettings.autoDesc")}>
        <select id="auto-summarize" className="select" value={valueOf(mode)} disabled={!loaded} onChange={(e) => void save(modeOf(e.target.value))}>
          <option value="off">{t("summarySettings.off")}</option>
          <option value="all">{t("summarySettings.all")}</option>
          {THRESHOLDS.map((n) => (
            <option key={n} value={n}>
              {t("summarySettings.important", { n })}
            </option>
          ))}
        </select>
      </SetRow>
      {shownError && (
        <p className="msg error-text" role="alert">
          {t.msg(shownError)}
        </p>
      )}
    </div>
  );
}
