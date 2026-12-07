import { useEffect, useState } from "react";
import { api, type ConceptInput, type ConceptRow, type VocabContext, type VocabEntry } from "../api";
import { VocabView } from "../vocab/VocabView";
import { ConfirmDialog } from "../ui/ConfirmDialog";
import { Menu } from "../ui/Popover";
import { Icon } from "../ui/Icon";
import type { KnowledgeTab } from "../layout/layout";
import { useT } from "../i18n";
import "../ui/manage.css";
import "./knowledge.css";

const EMPTY: ConceptInput = { name: "", aliases: [], definition: "", edge_cases: "", source_refs: [] };

/** The concepts whose name, aliases or definition hold every word of `query`. */
export function matchConcepts(concepts: ConceptRow[], query: string): ConceptRow[] {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  return concepts.filter((c) => {
    const text = [c.name, ...c.aliases, c.definition, c.edge_cases].join("\n").toLowerCase();
    return words.every((w) => text.includes(w));
  });
}

/** The aliases as typed: comma-separated, blanks dropped. */
export const parseAliases = (s: string) =>
  s
    .split(/[,、]/)
    .map((a) => a.trim())
    .filter(Boolean);

function ConceptForm({ initial, onSave, onCancel }: { initial: ConceptInput; onSave: (c: ConceptInput) => Promise<void>; onCancel: () => void }) {
  const t = useT();
  const [name, setName] = useState(initial.name);
  const [aliases, setAliases] = useState(initial.aliases.join(", "));
  const [definition, setDefinition] = useState(initial.definition);
  const [edge, setEdge] = useState(initial.edge_cases);
  const [busy, setBusy] = useState(false);
  return (
    <form
      className="card concept-form"
      aria-label={initial.name ? t("knowledgeView.editOf", { name: initial.name }) : t("knowledgeView.add")}
      onSubmit={(e) => {
        e.preventDefault();
        setBusy(true);
        void onSave({ ...initial, name, aliases: parseAliases(aliases), definition, edge_cases: edge }).finally(() => setBusy(false));
      }}
    >
      <label>
        {t("knowledgeView.name")}
        <input className="input" value={name} autoFocus onChange={(e) => setName(e.target.value)} />
      </label>
      <label>
        {t("knowledgeView.aliases")}
        <input className="input" value={aliases} onChange={(e) => setAliases(e.target.value)} />
      </label>
      <label>
        {t("knowledgeView.definition")}
        <textarea className="input" rows={4} value={definition} onChange={(e) => setDefinition(e.target.value)} />
      </label>
      <label>
        {t("knowledgeView.edgeCases")}
        <textarea className="input" rows={3} value={edge} onChange={(e) => setEdge(e.target.value)} />
      </label>
      <div className="acts">
        <button type="submit" className="btn pri" disabled={busy || !name.trim()}>
          {t("common.save")}
        </button>
        <button type="button" className="btn" onClick={onCancel}>
          {t("common.cancel")}
        </button>
      </div>
    </form>
  );
}

/** The technical concepts the user keeps: list, search, add, edit and delete. */
function Concepts({ initial }: { initial?: string }) {
  const t = useT();
  const [concepts, setConcepts] = useState<ConceptRow[]>([]);
  const [query, setQuery] = useState(initial ?? "");
  /** The concept being edited, or "new". */
  const [editing, setEditing] = useState<number | "new" | null>(null);
  const [deleting, setDeleting] = useState<ConceptRow | null>(null);
  const [error, setError] = useState<string | null>(null);
  const load = () =>
    api
      .listConcepts()
      .then(setConcepts)
      .catch((e: unknown) => setError(String(e)));
  useEffect(() => {
    void load();
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- once on mount
  }, []);

  function save(id: number | null, input: ConceptInput): Promise<void> {
    setError(null);
    const saving = id == null ? api.createConcept(input) : api.updateConcept(id, input);
    return saving.then(
      () => {
        setEditing(null);
        return load();
      },
      (e: unknown) => setError(String(e)),
    );
  }

  const shown = matchConcepts(concepts, query);
  return (
    <>
      <div className="filter">
        <input
          className="input"
          type="search"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder={t("knowledgeView.search")}
          aria-label={t("knowledgeView.search")}
        />
        <span className="muted">{t("knowledgeView.count", { n: concepts.length })}</span>
        <div className="acts">
          <button className="btn pri" onClick={() => setEditing("new")} disabled={editing === "new"}>
            {t("knowledgeView.add")}
          </button>
        </div>
      </div>
      {error && (
        <p role="alert" className="msg error-text">
          {t.msg(error)}
        </p>
      )}
      {editing === "new" && <ConceptForm initial={EMPTY} onSave={(c) => save(null, c)} onCancel={() => setEditing(null)} />}
      {concepts.length === 0 && editing !== "new" && <p className="muted">{t("knowledgeView.empty")}</p>}
      <ul className="concepts">
        {shown.map((c) =>
          editing === c.id ? (
            <li key={c.id}>
              <ConceptForm initial={c} onSave={(input) => save(c.id, input)} onCancel={() => setEditing(null)} />
            </li>
          ) : (
            <li key={c.id} className="card concept" aria-label={c.name}>
              <header>
                <h3>{c.name}</h3>
                {c.aliases.length > 0 && <span className="muted">{c.aliases.join(", ")}</span>}
                <Menu
                  className="ib push"
                  label={t("knowledgeView.actions", { name: c.name })}
                  align="right"
                  trigger={<Icon name="more" />}
                  items={[
                    { label: t("knowledgeView.edit"), onSelect: () => setEditing(c.id) },
                    "-",
                    { label: <span className="error-text">{t("common.delete")}</span>, onSelect: () => setDeleting(c) },
                  ]}
                />
              </header>
              {c.definition && <p>{c.definition}</p>}
              {c.edge_cases && (
                <p className="edge">
                  <span className="muted">{t("knowledgeView.edgeCases")}: </span>
                  {c.edge_cases}
                </p>
              )}
            </li>
          ),
        )}
      </ul>
      {shown.length === 0 && concepts.length > 0 && <p className="muted">{t("knowledgeView.noMatch")}</p>}
      {deleting && (
        <ConfirmDialog
          title={t("knowledgeView.confirmDelete", { name: deleting.name })}
          confirm={t("common.delete")}
          onConfirm={() => {
            const id = deleting.id;
            setDeleting(null);
            void api
              .deleteConcept(id)
              .then(load)
              .catch((e: unknown) => setError(String(e)));
          }}
          onCancel={() => setDeleting(null)}
        >
          <p>{t("knowledgeView.deleteDesc")}</p>
        </ConfirmDialog>
      )}
    </>
  );
}

/** The Knowledge tab: the user's concepts and the word book. */
export function KnowledgeView({
  tab,
  concept,
  onTab,
  vocab,
}: {
  tab: KnowledgeTab;
  /** A concept to show: the list opens filtered by its name. */
  concept?: string;
  onTab: (tab: KnowledgeTab) => void;
  vocab: { entries: VocabEntry[]; marks: boolean; onMarks: (on: boolean) => void; onChanged: () => void; onSource: (c: VocabContext) => void };
}) {
  const t = useT();
  return (
    <div className="knowledge">
      <div className="seg knowledge-tabs" role="group" aria-label={t("knowledgeView.title")}>
        <button className={tab === "concepts" ? "on" : ""} aria-pressed={tab === "concepts"} onClick={() => onTab("concepts")}>
          {t("knowledgeView.concepts")}
        </button>
        <button className={tab === "vocab" ? "on" : ""} aria-pressed={tab === "vocab"} onClick={() => onTab("vocab")}>
          {t("vocabView.title")}
        </button>
      </div>
      {tab === "vocab" ? (
        <VocabView {...vocab} />
      ) : (
        <main className="manage">
          <div className="wrap">
            <header className="head base">
              <h1>{t("knowledgeView.concepts")}</h1>
            </header>
            {/* shortcut: the same concept opened again after the search was changed is not searched again; key by the request if that matters. */}
            <Concepts key={concept ?? ""} initial={concept} />
          </div>
        </main>
      )}
    </div>
  );
}
