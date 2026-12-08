import { useState } from "react";
import { useQuery, useQueryClient, type QueryKey, type UseQueryOptions } from "@tanstack/react-query";
import { SetRow, Switch } from "../ui/SetRow";
import { api, type Mutated } from "../api";
import { autostartQueryOptions, closeToTrayQueryOptions, taskbarBadgeQueryOptions } from "../queries/settings";
import { useCommitMutation } from "../queries/provider";
import { useT, type PlainKey } from "../i18n";

export function TaskbarSettings() {
  return (
    <div className="grp">
      <Toggle
        id="autostart"
        title="taskbarSettings.autostart"
        desc="taskbarSettings.autostartDesc"
        initial={false}
        options={autostartQueryOptions()}
        save={api.setAutostart}
      />
      <Toggle
        id="close-to-tray"
        title="taskbarSettings.tray"
        desc="taskbarSettings.trayDesc"
        initial={false}
        options={closeToTrayQueryOptions()}
        save={api.setCloseToTray}
      />
      <Toggle
        id="taskbar-badge"
        title="taskbarSettings.badge"
        desc="taskbarSettings.badgeDesc"
        initial={true}
        options={taskbarBadgeQueryOptions()}
        save={api.setTaskbarBadge}
      />
    </div>
  );
}

function Toggle<K extends QueryKey>({
  id,
  title,
  desc,
  initial,
  options,
  save,
}: {
  id: string;
  title: PlainKey;
  desc: PlainKey;
  initial: boolean;
  options: UseQueryOptions<boolean, Error, boolean, K>;
  save: (on: boolean) => Promise<Mutated<null>>;
}) {
  const t = useT();
  const queryClient = useQueryClient();
  const commitMutation = useCommitMutation();
  const query = useQuery(options);
  const [pending, setPending] = useState<boolean | null>(null);
  const on = pending ?? query.data ?? initial;
  const loaded = query.data !== undefined;
  const loadError = query.error != null ? String(query.error) : null;
  const [error, setError] = useState<string | null>(null);

  async function toggle(value: boolean) {
    setPending(value);
    setError(null);
    try {
      await commitMutation(save(value));
      const key: QueryKey = options.queryKey;
      queryClient.setQueryData<boolean>(key, value);
    } catch (e) {
      setError(String(e));
    }
    setPending((cur) => (cur === value ? null : cur));
  }

  const shownError = error ?? loadError;
  return (
    <>
      <SetRow title={t(title)} htmlFor={id} desc={t(desc)}>
        <Switch id={id} checked={on} disabled={!loaded} onChange={toggle} />
      </SetRow>
      {shownError && (
        <p className="msg error-text" role="alert">
          {t.msg(shownError)}
        </p>
      )}
    </>
  );
}
