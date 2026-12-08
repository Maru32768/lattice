import { useEffect, useState } from "react";
import type { GroupRow } from "../api";
import { ConfirmDialog } from "../ui/ConfirmDialog";
import { dropSaved } from "./drafts";
import { useT } from "../i18n";
import { useDirty } from "../lib/dirty";
import "../ui/manage.css";

/** `MAX_DESCRIPTION_CHARS` in groups.rs. */
const GROUP_DESCRIPTION_MAX = 2000;

/** The library's groups, listed with their counts. Feeds keep their own screen. */
export function OrganizeView({
  groups,
  onCreateGroup,
  onRenameGroup,
  onDescribeGroup,
  onDeleteGroup,
  describing,
  onDescribed,
}: {
  groups: GroupRow[];
  onCreateGroup: (name: string) => Promise<unknown>;
  onRenameGroup: (id: number, name: string) => Promise<unknown>;
  onDescribeGroup: (id: number, description: string) => Promise<unknown>;
  onDeleteGroup: (id: number) => Promise<void>;
  /** A group whose description field takes focus, then `onDescribed`. */
  describing: number | null;
  onDescribed: () => void;
}) {
  const t = useT();
  return (
    <main className="manage organize">
      <div className="wrap">
        <header className="head">
          <h1>{t("organizeView.title")}</h1>
        </header>
        <p className="sub organize-lead">{t("organizeView.groupsLead")}</p>
        <Groups
          groups={groups}
          onCreate={onCreateGroup}
          onRename={onRenameGroup}
          onDescribe={onDescribeGroup}
          onDelete={onDeleteGroup}
          describing={describing}
          onDescribed={onDescribed}
        />
      </div>
    </main>
  );
}

/** Groups with counts: create, rename, describe, delete (the articles stay). */
function Groups({
  groups,
  onCreate,
  onRename,
  onDescribe,
  onDelete,
  describing,
  onDescribed,
}: {
  groups: GroupRow[];
  onCreate: (name: string) => Promise<unknown>;
  onRename: (id: number, name: string) => Promise<unknown>;
  onDescribe: (id: number, description: string) => Promise<unknown>;
  onDelete: (id: number) => Promise<void>;
  describing: number | null;
  onDescribed: () => void;
}) {
  const t = useT();
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const [about, setAbout] = useState<Record<string, string>>({});
  useEffect(() => {
    if (describing != null) {
      document.getElementById(`group-desc-${describing}`)?.focus();
      onDescribed();
    }
  }, [describing, onDescribed]);
  const [adding, setAdding] = useState("");
  const [deleting, setDeleting] = useState<GroupRow | null>(null);
  const [status, setStatus] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const hasDraft = groups.some((g) => {
    const k = `${g.id}@${g.created_at}`;
    const renamed = (drafts[k] ?? g.name).trim() !== g.name;
    const described = (about[k] ?? g.description ?? "").trim() !== (g.description ?? "");
    return renamed || described;
  });
  useDirty(hasDraft || adding.trim() !== "");
  const taken = (name: string, except?: number) => groups.find((g) => g.id !== except && g.name.toLowerCase() === name.toLowerCase());

  /** `saved` drops the draft that was saved; the other rows keep theirs. */
  async function act(task: Promise<unknown>, done: string, saved?: () => void) {
    setError(null);
    setStatus(null);
    const ok = await task.then(
      () => true,
      (e: unknown) => {
        setError(String(e));
        return false;
      },
    );
    if (ok) {
      setStatus(done);
      saved?.();
    }
  }

  function row(g: GroupRow) {
    const k = `${g.id}@${g.created_at}`;
    const to = (drafts[k] ?? g.name).trim();
    const clash = taken(to, g.id);
    const changed = to !== "" && to !== g.name && !clash;
    const description = (about[k] ?? g.description ?? "").trim();
    const described = description !== (g.description ?? "");
    const label = t("organizeView.description", { name: g.name });
    return (
      <form
        key={g.id}
        className="set"
        onSubmit={(e) => {
          e.preventDefault();
          if (changed) {
            void act(onRename(g.id, to), t("genreSettings.renamed", { name: g.name, to }), () => setDrafts((d) => dropSaved(d, k, to)));
          }
        }}
      >
        <div className="h">
          <input
            className="input sm"
            value={drafts[k] ?? g.name}
            aria-label={t("genreSettings.newName", { name: g.name })}
            onChange={(e) => setDrafts((d) => ({ ...d, [k]: e.target.value }))}
          />
        </div>
        <div className="d">
          {t("genreSettings.count", { count: g.count })}
          {clash && t("organizeView.groupExists", { name: clash.name })}
        </div>
        <div className="ctl">
          <button type="submit" className="btn" disabled={!changed}>
            {t("genreSettings.rename")}
          </button>
          <button type="button" className="btn ghost" onClick={() => setDeleting(g)} aria-label={t("genreSettings.deleteLabel", { name: g.name })}>
            {t("common.delete")}
          </button>
        </div>
        <div className="about">
          <textarea
            id={`group-desc-${g.id}`}
            className="input"
            rows={2}
            maxLength={GROUP_DESCRIPTION_MAX}
            value={about[k] ?? g.description ?? ""}
            placeholder={t("organizeView.descriptionPlaceholder")}
            aria-label={label}
            onChange={(e) => setAbout((d) => ({ ...d, [k]: e.target.value }))}
          />
          <button
            type="button"
            className="btn"
            disabled={!described}
            onClick={() =>
              void act(onDescribe(g.id, description), t("organizeView.descriptionSaved", { name: g.name }), () => setAbout((d) => dropSaved(d, k, description)))
            }
          >
            {t("organizeView.saveDescription")}
          </button>
        </div>
      </form>
    );
  }

  const name = adding.trim();
  const existing = taken(name);
  return (
    <>
      {(status || error) && (
        <div className="organize-msgs">
          {status && (
            <p role="status" className="msg">
              {status}
            </p>
          )}
          {error && (
            <p className="msg error-text" role="alert">
              {t.msg(error)}
            </p>
          )}
        </div>
      )}
      <form
        className="set"
        onSubmit={(e) => {
          e.preventDefault();
          if (name && !existing) {
            setAdding("");
            void act(onCreate(name), t("genreSettings.added", { name }));
          }
        }}
      >
        <div className="h">
          <input
            className="input sm"
            value={adding}
            placeholder={t("organizeView.addGroupPlaceholder")}
            aria-label={t("nav.createGroup")}
            onChange={(e) => setAdding(e.target.value)}
          />
        </div>
        <div className="d">{existing ? t("genreSettings.exists", { name: existing.name }) : t("organizeView.addGroupDesc")}</div>
        <div className="ctl">
          <button type="submit" className="btn" disabled={!name || !!existing}>
            {t("genreSettings.add")}
          </button>
        </div>
      </form>
      {groups.length === 0 && <p className="muted">{t("organizeView.noGroups")}</p>}
      <div className="grp">{groups.map(row)}</div>
      {deleting && (
        <ConfirmDialog
          title={t("nav.deleteGroup", { name: deleting.name })}
          confirm={t("common.delete")}
          onConfirm={() => {
            const g = deleting;
            setDeleting(null);
            void act(onDelete(g.id), t("genreSettings.deleted", { name: g.name }));
          }}
          onCancel={() => setDeleting(null)}
        >
          <p>{t("nav.deleteGroupDesc")}</p>
        </ConfirmDialog>
      )}
    </>
  );
}
