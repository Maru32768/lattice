import { useEffect, useState } from "react";
import { api, type TagCount } from "../api";
import { ConfirmDialog } from "../ui/ConfirmDialog";
import { dropSaved, pruneDrafts } from "./drafts";
import { useT } from "../i18n";

/** Genres with counts: add, rename, merge (rename onto an existing genre), delete unused ones. */
export function GenreSettings({ onChanged }: { onChanged: () => void }) {
  const t = useT();
  const [genres, setGenres] = useState<TagCount[]>([]);
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  /** The name in ジャンルを追加. */
  const [adding, setAdding] = useState("");
  const [status, setStatus] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [merging, setMerging] = useState<{ from: TagCount; into: TagCount; to: string } | null>(null);

  const applyGenres = (list: TagCount[]) => {
    setGenres(list);
    setDrafts((d) => pruneDrafts(d, new Set(list.map((g) => g.name))));
  };
  const load = () =>
    api
      .listGenres()
      .then(applyGenres)
      .catch((e: unknown) => setError(String(e)));
  useEffect(() => {
    api
      .listGenres()
      .then(applyGenres)
      .catch((e: unknown) => setError(String(e)));
  }, []);

  /** `saved` drops the draft that was saved; the other rows keep theirs. */
  async function act(task: Promise<void>, done: string, saved?: () => void) {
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
    void load();
    onChanged();
  }

  function row(g: TagCount) {
    const to = (drafts[g.name] ?? g.name).trim();
    const into = genres.find((x) => x.name !== g.name && x.name.toLowerCase() === to.toLowerCase());
    const changed = to !== "" && to !== g.name;
    const submit = () => {
      if (!changed) {
        return;
      }
      if (into) {
        setMerging({ from: g, into, to });
      } else {
        void act(api.renameGenre(g.name, to), t("genreSettings.renamed", { name: g.name, to }), () => setDrafts((d) => dropSaved(d, g.name, to)));
      }
    };
    return (
      <form
        key={g.name}
        className="set"
        onSubmit={(e) => {
          e.preventDefault();
          submit();
        }}
      >
        <div className="h">
          <input
            className="input sm"
            list="genre-manage-options"
            value={drafts[g.name] ?? g.name}
            aria-label={t("genreSettings.newName", { name: g.name })}
            onChange={(e) => setDrafts((d) => ({ ...d, [g.name]: e.target.value }))}
          />
        </div>
        <div className="d">
          {t("genreSettings.count", { count: g.count })}
          {into && t("genreSettings.willMerge", { name: into.name, count: g.count })}
        </div>
        <div className="ctl">
          <button type="submit" className="btn" disabled={!changed}>
            {into ? t("genreSettings.merge") : t("genreSettings.rename")}
          </button>
          {g.count === 0 && (
            <button
              type="button"
              className="btn ghost"
              onClick={() => act(api.deleteGenre(g.name), t("genreSettings.deleted", { name: g.name }))}
              aria-label={t("genreSettings.deleteLabel", { name: g.name })}
            >
              {t("common.delete")}
            </button>
          )}
        </div>
      </form>
    );
  }

  const name = adding.trim();
  const existing = genres.find((g) => g.name.toLowerCase() === name.toLowerCase());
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
            void act(api.addGenre(name), t("genreSettings.added", { name }));
          }
        }}
      >
        <div className="h">
          <input
            className="input sm"
            value={adding}
            placeholder={t("genreSettings.addPlaceholder")}
            aria-label={t("genreSettings.addLabel")}
            onChange={(e) => setAdding(e.target.value)}
          />
        </div>
        <div className="d">{existing ? t("genreSettings.exists", { name: existing.name }) : t("genreSettings.addDesc")}</div>
        <div className="ctl">
          <button type="submit" className="btn" disabled={!name || !!existing}>
            {t("genreSettings.add")}
          </button>
        </div>
      </form>
      <datalist id="genre-manage-options">
        {genres.map((g) => (
          <option key={g.name} value={g.name} />
        ))}
      </datalist>
      {genres.length === 0 && <p className="muted">{t("genreSettings.none")}</p>}
      <div className="grp">{genres.map(row)}</div>
      {merging && (
        <ConfirmDialog
          title={t("genreSettings.confirmMerge", { name: merging.from.name, name2: merging.into.name })}
          confirm={t("genreSettings.merge")}
          onConfirm={() => {
            const { from, into, to } = merging;
            setMerging(null);
            void act(api.renameGenre(from.name, to), t("genreSettings.merged", { name: from.name, name2: into.name }), () =>
              setDrafts((d) => dropSaved(d, from.name, to)),
            );
          }}
          onCancel={() => setMerging(null)}
        >
          <p>{t("genreSettings.mergeDesc", { name: merging.from.name, name2: merging.into.name, count: merging.from.count })}</p>
        </ConfirmDialog>
      )}
    </>
  );
}
