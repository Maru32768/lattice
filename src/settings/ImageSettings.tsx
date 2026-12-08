import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { SetRow, Switch } from "../ui/SetRow";
import { api, type ImageSettings as Value } from "../api";
import { imageSettingsQueryOptions, settingsKeys } from "../queries/settings";
import { useCommitMutation } from "../queries/provider";
import { useT } from "../i18n";

const DEFAULT_VALUE: Value = { save: true, max_mb: 5 };

export function ImageSettings() {
  const t = useT();
  const queryClient = useQueryClient();
  const commitMutation = useCommitMutation();
  const imageQuery = useQuery(imageSettingsQueryOptions());
  const [pending, setPending] = useState<Value | null>(null);
  const value = pending ?? imageQuery.data ?? DEFAULT_VALUE;
  const loaded = imageQuery.data !== undefined;
  const loadError = imageQuery.error != null ? String(imageQuery.error) : null;
  const [error, setError] = useState<string | null>(null);

  async function save(next: Value) {
    setPending(next);
    setError(null);
    try {
      await commitMutation(api.setImageSettings(next));
      queryClient.setQueryData(settingsKeys.imageSettings(), next);
    } catch (e) {
      setError(String(e));
    }
    setPending((cur) => (cur === next ? null : cur));
  }

  const shownError = error ?? loadError;
  return (
    <div className="grp">
      <SetRow title={t("imageSettings.save")} htmlFor="save-images" desc={t("imageSettings.saveDesc")}>
        <Switch id="save-images" checked={value.save} disabled={!loaded} onChange={(on) => save({ ...value, save: on })} />
      </SetRow>
      <SetRow title={t("imageSettings.maxMb")} htmlFor="image-max" desc={t("imageSettings.maxMbDesc")}>
        <input
          id="image-max"
          className="input sm num"
          type="number"
          min={1}
          max={20}
          value={value.max_mb}
          disabled={!loaded}
          onChange={(e) => save({ ...value, max_mb: Number(e.target.value) })}
        />
        <span className="muted">MB</span>
      </SetRow>
      {shownError && (
        <p className="msg error-text" role="alert">
          {t.msg(shownError)}
        </p>
      )}
    </div>
  );
}
