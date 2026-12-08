import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { SetRow, Switch } from "../ui/SetRow";
import { api } from "../api";
import { autoRenderQueryOptions } from "../queries/settings";
import { useCommitMutation } from "../queries/provider";
import { useT } from "../i18n";

export function RenderSettings() {
  const t = useT();
  const commitMutation = useCommitMutation();
  const renderQuery = useQuery(autoRenderQueryOptions());
  const on = renderQuery.data ?? true;
  const loaded = renderQuery.data !== undefined;
  const loadError = renderQuery.error != null ? String(renderQuery.error) : null;
  const [error, setError] = useState<string | null>(null);

  async function toggle(value: boolean) {
    setError(null);
    try {
      await commitMutation(api.setAutoRender(value));
    } catch (e) {
      setError(String(e));
    }
  }

  const shownError = error ?? loadError;
  return (
    <div className="grp">
      <SetRow title={t("renderSettings.auto")} htmlFor="auto-render" desc={t("renderSettings.autoDesc")}>
        <Switch id="auto-render" checked={on} disabled={!loaded} onChange={toggle} />
      </SetRow>
      {shownError && (
        <p className="msg error-text" role="alert">
          {t.msg(shownError)}
        </p>
      )}
    </div>
  );
}
