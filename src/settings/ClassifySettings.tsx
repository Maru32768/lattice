import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { SetRow, Switch } from "../ui/SetRow";
import { api } from "../api";
import { autoClassifyQueryOptions } from "../queries/settings";
import { useCommitMutation } from "../queries/provider";
import { useT } from "../i18n";

export function ClassifySettings() {
  const t = useT();
  const commitMutation = useCommitMutation();
  const classifyQuery = useQuery(autoClassifyQueryOptions());
  const on = classifyQuery.data ?? true;
  const loaded = classifyQuery.data !== undefined;
  const loadError = classifyQuery.error != null ? String(classifyQuery.error) : null;
  const [status, setStatus] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  async function toggle(value: boolean) {
    setError(null);
    try {
      await commitMutation(api.setAutoClassify(value));
    } catch (e) {
      setError(String(e));
    }
  }

  async function classifyAll() {
    setError(null);
    try {
      setStatus(t("classifySettings.queued", { x: await commitMutation(api.classifyUnclassified()) }));
    } catch (e) {
      setError(String(e));
    }
  }

  const shownError = error ?? loadError;
  return (
    <div className="grp">
      <SetRow title={t("classifySettings.auto")} htmlFor="auto-classify" desc={t("classifySettings.autoDesc")}>
        <Switch id="auto-classify" checked={on} disabled={!loaded} onChange={toggle} />
      </SetRow>
      <SetRow title={t("classifySettings.unclassified")} desc={t("classifySettings.unclassifiedDesc")}>
        <button className="btn" onClick={classifyAll}>
          {t("classifySettings.classifyAll")}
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
