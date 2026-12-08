import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { api, type Settings } from "../api";
import { appSettingsQueryOptions, settingsKeys } from "../queries/settings";
import { useCommitMutation } from "../queries/provider";
import { SetRow } from "../ui/SetRow";
import { useT } from "../i18n";
import { useDirty } from "../lib/dirty";

export function BackupSection() {
  const t = useT();
  const queryClient = useQueryClient();
  const commitMutation = useCommitMutation();
  const settingsQuery = useQuery(appSettingsQueryOptions());
  const settings = settingsQuery.data ?? null;
  const loadError = settingsQuery.error != null ? String(settingsQuery.error) : null;
  const savedKeep = settings?.backup_keep ?? 30;
  const [keepDraft, setKeepDraft] = useState<number | null>(null);
  const keep = keepDraft ?? savedKeep;
  const [status, setStatus] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  useDirty(settings != null && keep !== savedKeep);

  async function backup() {
    setError(null);
    try {
      const b = await api.backup();
      setStatus(t("backupSection.created", { path: b.path }));
      if (b.warning) {
        setError(b.warning);
      }
    } catch (e) {
      setError(String(e));
    }
  }

  async function saveKeep() {
    if (!settings) {
      return;
    }
    setError(null);
    const sent = keepDraft;
    const nextKeep = keep;
    try {
      await commitMutation(api.setBackupKeep(nextKeep));
      queryClient.setQueryData<Settings>(settingsKeys.app(), (prev) => (prev ? { ...prev, backup_keep: nextKeep } : prev));
      setKeepDraft((cur) => (cur === sent ? null : cur));
      setStatus(t("backupSection.keepSaved", { keep: nextKeep }));
    } catch (e) {
      setError(String(e));
    }
  }

  const shownError = error ?? loadError;
  return (
    <>
      <div className="grp">
        <SetRow title={t("backupSection.local")} desc={t.rich("backupSection.location", { path: <code>{settings?.backup_dir}</code> })}>
          <button className="btn" onClick={backup}>
            {t("backupSection.backUpNow")}
          </button>
        </SetRow>
        <SetRow title={t("backupSection.keep")} htmlFor="backup-keep" desc={<>{t.rich("backupSection.keepDesc", { code: <code>lattice-*.db</code> })}</>}>
          <input
            id="backup-keep"
            className="input sm num"
            type="number"
            min={1}
            max={1000}
            value={keep}
            disabled={!settings}
            onChange={(e) => setKeepDraft(Number(e.target.value))}
          />
          <button className="btn" onClick={saveKeep} disabled={!settings}>
            {t("common.save")}
          </button>
        </SetRow>
      </div>
      {status && (
        <p role="status" className="msg">
          {status}
        </p>
      )}
      {shownError && (
        <p role="alert" className="msg error-text">
          {t.msg(shownError)}
        </p>
      )}
    </>
  );
}
