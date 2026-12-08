import { useState } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { api, type VocabContext, type VocabEntry } from "../api";
import { shownEntries, findWord } from "./vocab";
import { useVocabMarks } from "./useVocabMarks";
import { useCommitMutation } from "../queries/provider";
import { EMPTY_VOCAB, vocabListQueryOptions } from "../queries/vocab";
import { Menu } from "../ui/Popover";
import { Icon } from "../ui/Icon";
import { ConfirmDialog } from "../ui/ConfirmDialog";
import { Switch } from "../ui/SetRow";
import "../ui/manage.css";
import "./vocab.css";
import { useT } from "../i18n";
import { useDirty } from "../lib/dirty";

/** The captured sentence, the form in bold. Page text: text nodes only. */
function Context({ c }: { c: VocabContext }) {
  const [s, e] = findWord(c.sentence, c.surface)[0] ?? [0, 0];
  return (
    <>
      {c.sentence.slice(0, s)}
      <b>{c.sentence.slice(s, e)}</b>
      {c.sentence.slice(e)}
    </>
  );
}

/** One meaning being edited. */
function MeaningEdit({ entry, onSave, onCancel }: { entry: VocabEntry; onSave: (meaning: string) => void; onCancel: () => void }) {
  const t = useT();
  const [v, setV] = useState(entry.meaning);
  useDirty(v !== entry.meaning);
  return (
    <form
      className="meaning-edit"
      onSubmit={(e) => {
        e.preventDefault();
        onSave(v);
      }}
    >
      <input
        className="input sm"
        value={v}
        autoFocus
        maxLength={300}
        aria-label={t("vocabView.meaningOf", { word: entry.headword })}
        onChange={(e) => setV(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Escape") {
            e.preventDefault();
            e.stopPropagation();
            onCancel();
          }
        }}
      />
      <button type="submit" className="btn sm pri" disabled={!v.trim()}>
        {t("common.save")}
      </button>
      <button type="button" className="btn sm" onClick={onCancel}>
        {t("common.cancel")}
      </button>
    </form>
  );
}

/** 単語帳: the words captured in the Reader and pages, with search, editing and the CSV export. */
export function VocabView({
  onSource,
}: {
  /** Opens where a word was captured. */
  onSource: (c: VocabContext) => void;
}) {
  const t = useT();
  const vocabQuery = useQuery(vocabListQueryOptions());
  const vocabLoaded = vocabQuery.data !== undefined;
  const entries = vocabQuery.data ?? EMPTY_VOCAB;
  const [marks, setMarks] = useVocabMarks();
  const commitMutation = useCommitMutation();
  const [query, setQuery] = useState("");
  const [editing, setEditing] = useState<number | null>(null);
  const [deleting, setDeleting] = useState<VocabEntry | null>(null);
  const [status, setStatus] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const shown = shownEntries(entries, query);
  const shownError = error ?? (vocabQuery.isError ? String(vocabQuery.error) : null);

  // Destructure the referentially stable `mutate` so React Compiler does not re-invalidate memos on the fresh wrapper object per render.
  const { mutate: runSetMeaning } = useMutation({
    mutationFn: ({ id, meaning }: { id: number; meaning: string }) => commitMutation(api.vocabSetMeaning(id, meaning)),
    meta: { errorDisplay: "inline" },
    onMutate: () => setError(null),
    onSuccess: () => setEditing(null),
    onError: (e: unknown) => setError(String(e)),
  });
  const { mutate: runSuspend } = useMutation({
    mutationFn: ({ id, suspended }: { id: number; suspended: boolean }) => commitMutation(api.vocabSuspend(id, suspended)),
    meta: { errorDisplay: "inline" },
    onMutate: () => setError(null),
    onError: (e: unknown) => setError(String(e)),
  });
  const { mutate: runRetry } = useMutation({
    mutationFn: (id: number) => commitMutation(api.vocabRetry(id)),
    meta: { errorDisplay: "inline" },
    onMutate: () => setError(null),
    onError: (e: unknown) => setError(String(e)),
  });
  const { mutate: runRemove } = useMutation({
    mutationFn: (id: number) => commitMutation(api.vocabDelete(id)),
    meta: { errorDisplay: "inline" },
    onMutate: () => setError(null),
    onError: (e: unknown) => setError(String(e)),
  });
  const { mutate: runExportCsv } = useMutation({
    mutationFn: () => api.exportVocabCsv(),
    meta: { errorDisplay: "inline" },
    onMutate: () => setError(null),
    onSuccess: (path) => setStatus(t("vocabView.exported", { path })),
    onError: (e: unknown) => setError(String(e)),
  });
  const state = (e: VocabEntry) =>
    e.suspended ? (
      <span className="bd">{t("vocabView.suspended")}</span>
    ) : e.state === "pending" ? (
      <span className="bd run">{t("vocabView.pending")}</span>
    ) : e.state === "failed" ? (
      <span className="bd err">{t("vocabView.failed")}</span>
    ) : e.graduated ? (
      <span className="bd run">{t("vocabView.graduated")}</span>
    ) : e.encounters > 0 ? (
      <span className="bd" title={t("vocabView.encounters", { n: e.encounters })}>
        {t("vocabView.interval", { n: e.interval_days })}
      </span>
    ) : null;

  return (
    <main className="manage">
      <div className="wrap vocab">
        <header className="head base">
          <h1>{t("vocabView.title")}</h1>
          {vocabLoaded && <span className="sub">{t("vocabView.count", { n: entries.length })}</span>}
          <span className="aside">{t("vocabView.hint")}</span>
        </header>
        <div className="filter">
          <input
            className="input"
            type="search"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={t("vocabView.search")}
            aria-label={t("vocabView.search")}
          />
          <span className="marks">
            <Switch id="vocab-marks" checked={marks} onChange={setMarks} />
            <label htmlFor="vocab-marks">{t("vocabView.marks")}</label>
          </span>
          <div className="acts">
            <button className="btn" onClick={() => runExportCsv()} disabled={entries.length === 0} title={t("vocabView.exportHint")}>
              {t("vocabView.export")}
            </button>
          </div>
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

        {vocabLoaded && entries.length === 0 ? (
          <p className="muted">{t("vocabView.empty")}</p>
        ) : entries.length > 0 ? (
          <div className="card scroll">
            <table className="tbl dense">
              <thead>
                <tr>
                  <th>{t("vocabView.word")}</th>
                  <th>{t("vocabView.meaning")}</th>
                  <th>{t("vocabCard.context")}</th>
                  <th>{t("library.state")}</th>
                  <th>
                    <span className="vh">{t("common.actions")}</span>
                  </th>
                </tr>
              </thead>
              <tbody>
                {shown.map((e) => {
                  // The sentence a 用語 sticky explained says the most, else the latest.
                  const c = e.contexts.findLast((x) => x.explanation) ?? e.contexts.at(-1);
                  return (
                    <tr key={e.id} className={e.suspended ? "off" : undefined}>
                      <td>
                        <span className="hw" lang="en">
                          {e.headword}
                        </span>
                        {(e.ipa || e.pos) && <span className="hw-sub">{[e.ipa && `/${e.ipa}/`, e.pos].filter(Boolean).join(" · ")}</span>}
                      </td>
                      <td>
                        {editing === e.id ? (
                          <MeaningEdit entry={e} onCancel={() => setEditing(null)} onSave={(meaning) => runSetMeaning({ id: e.id, meaning })} />
                        ) : (
                          <>
                            {e.meaning || <span className="muted">—</span>}
                            {e.definition && (
                              <span className="def" lang="en">
                                {e.definition}
                              </span>
                            )}
                          </>
                        )}
                      </td>
                      <td className="ctx" lang="en">
                        {c && <Context c={c} />}
                        {c?.explanation && (
                          <span className="explain" lang="ja" title={c.explanation}>
                            {c.explanation}
                          </span>
                        )}
                        {e.contexts.length > 1 && <span className="more">{t("vocabView.moreContexts", { n: e.contexts.length - 1 })}</span>}
                      </td>
                      <td className="m">
                        {state(e)}
                        {e.auto_candidate && <span className="bd">{t("vocabView.autoCandidate")}</span>}
                      </td>
                      <td className="r">
                        <Menu
                          className="ib"
                          label={t("vocabView.actions", { word: e.headword })}
                          align="right"
                          trigger={<Icon name="more" />}
                          items={[
                            { label: t("vocabView.editMeaning"), onSelect: () => setEditing(e.id) },
                            { label: t("vocabCard.source"), onSelect: () => c && onSource(c), disabled: !c || (c.article_id == null && !c.url) },
                            ...(e.state === "failed"
                              ? [{ label: t("vocabView.retry"), onSelect: () => runRetry(e.id) }]
                              : e.state === "ready"
                                ? [
                                    {
                                      label: t("vocabView.regenerate"),
                                      hint: t("vocabView.regenerateHint"),
                                      onSelect: () => runRetry(e.id),
                                    },
                                  ]
                                : []),
                            {
                              label: e.suspended ? t("vocabView.resume") : t("vocabView.suspend"),
                              onSelect: () => runSuspend({ id: e.id, suspended: !e.suspended }),
                            },
                            "-",
                            { label: <span className="error-text">{t("common.delete")}</span>, onSelect: () => setDeleting(e) },
                          ]}
                        />
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        ) : null}
        {shown.length === 0 && entries.length > 0 && <p className="muted">{t("vocabView.noMatch")}</p>}
      </div>
      {deleting && (
        <ConfirmDialog
          title={t("vocabView.confirmDelete", { word: deleting.headword })}
          confirm={t("common.delete")}
          onConfirm={() => {
            const id = deleting.id;
            setDeleting(null);
            runRemove(id);
          }}
          onCancel={() => setDeleting(null)}
        >
          <p>{t("vocabView.deleteDesc")}</p>
        </ConfirmDialog>
      )}
    </main>
  );
}
