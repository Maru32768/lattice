import { useEffect, useState } from "react";
import {
  api,
  type ArticleEncounters,
  type ArticleView,
  type ComprehensionFeedback,
  type ComprehensionPrompt,
  type ConceptRow,
  type EncounterConcept,
  type EncounterVocab,
  type ExerciseHint,
  type UserDocHit,
} from "../api";
import { useCommitMutation } from "../queries/provider";
import { DOC_LABEL } from "../search/SearchPane";
import { useT } from "../i18n";
import { conceptKey, groupDue, vocabKey, type EncounterGroup } from "./encounterMarks";
import { addToNote } from "./NotePanel";

/** What the 学習 tab and the Reader's marks share for one article: what it holds to recall, and what was answered here. */
export interface Learning {
  encounters: ArticleEncounters | null;
  related: UserDocHit[];
  /** Answered on this page, by `conceptKey`/`vocabKey`: true when recalled. */
  done: ReadonlyMap<string, boolean>;
  groups: EncounterGroup[];
  record: (item: EncounterConcept | EncounterVocab, kind: "concept" | "vocab", recalled: boolean) => void;
  error: string | null;
  /** For the tab's count: what is left to recall, and the earlier writing found. */
  count: number;
  /** Loads them again: a concept was kept, which the article may name. */
  reload: () => void;
}

const NONE: ArticleEncounters = { concepts: [], vocab: [] };

/** Loads what the article of `view` holds to recall, and the user's earlier writing close to it; nothing calls a model. */
export function useLearning(view: ArticleView | null): Learning {
  const articleId = view?.article.id ?? null;
  // The text they are found in: extracted after the article opened, or a study site's page kept again.
  const blocks = view?.blocks ?? [];
  const revision = `${blocks.length}:${blocks[0]?.id}:${blocks.at(-1)?.id}`;
  const [reloads, setReloads] = useState(0);
  const commitMutation = useCommitMutation();
  const [loaded, setLoaded] = useState<{ id: number; encounters: ArticleEncounters; related: UserDocHit[] } | null>(null);
  const [done, setDone] = useState<ReadonlyMap<string, boolean>>(new Map());
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    if (articleId == null) {
      return;
    }
    let live = true;
    void Promise.all([api.articleEncounters(articleId).catch(() => NONE), api.relatedKnowledge(articleId).catch(() => [])]).then(([encounters, related]) => {
      if (live) {
        setLoaded({ id: articleId, encounters, related });
      }
    });
    return () => {
      live = false;
    };
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- a new text or a reload is the trigger
  }, [articleId, revision, reloads]);
  const mine = loaded?.id === articleId ? loaded : null;
  const encounters = mine?.encounters ?? null;
  const groups = encounters ? groupDue(encounters, new Set(done.keys())) : [];
  const record = (item: EncounterConcept | EncounterVocab, kind: "concept" | "vocab", recalled: boolean) => {
    const key = kind === "concept" ? conceptKey(item as EncounterConcept) : vocabKey(item as EncounterVocab);
    setError(null);
    setDone((d) => new Map(d).set(key, recalled));
    const saving = kind === "concept" ? api.recordConceptEncounter(item.id, recalled) : commitMutation(api.vocabRecordEncounter(item.id, recalled));
    saving.catch((e: unknown) => {
      setError(String(e));
      setDone((d) => {
        const next = new Map(d);
        next.delete(key);
        return next;
      });
    });
  };
  const left = groups.reduce((n, g) => n + g.concepts.length + g.vocab.length, 0);
  const reload = () => setReloads((n) => n + 1);
  return { encounters, related: mine?.related ?? [], done, groups, record, error, count: left + (mine?.related.length ?? 0), reload };
}

/** One spelling's due concepts and words: each answer hidden until asked, recalled or not in one click. */
export function EncounterCard({ group, onRecord }: { group: EncounterGroup; onRecord: Learning["record"] }) {
  const t = useT();
  const [shown, setShown] = useState(false);
  return (
    <div className="enc-card" aria-label={t("learn.recallOf", { term: group.term })}>
      <div className="enc-h">
        <b className="enc-term">{group.term}</b>
        {!shown && (
          <button className="tb" onClick={() => setShown(true)}>
            {t("learn.reveal")}
          </button>
        )}
      </div>
      {group.concepts.map((c) => (
        <div key={conceptKey(c)} className="enc-item">
          <span className="chip">{t("learn.concept")}</span> {c.name}
          {shown && (
            <>
              {c.definition && <p className="enc-a">{c.definition}</p>}
              {c.edge_cases && (
                <p className="enc-a">
                  <span className="muted">{t("knowledgeView.edgeCases")}: </span>
                  {c.edge_cases}
                </p>
              )}
            </>
          )}
          <Answer label={c.name} onRecord={(r) => onRecord(c, "concept", r)} />
        </div>
      ))}
      {group.vocab.map((v) => (
        <div key={vocabKey(v)} className="enc-item">
          <span className="chip">{t("learn.word")}</span> {v.headword}
          {shown && (
            <p className="enc-a">
              {v.ipa && <span className="muted">{v.ipa} </span>}
              {v.meaning}
              {v.definition && <span className="muted"> · {v.definition}</span>}
            </p>
          )}
          <Answer label={v.headword} onRecord={(r) => onRecord(v, "vocab", r)} />
        </div>
      ))}
    </div>
  );
}

function Answer({ label, onRecord }: { label: string; onRecord: (recalled: boolean) => void }) {
  const t = useT();
  return (
    <div className="enc-acts">
      <button className="btn sm pri" onClick={() => onRecord(true)} aria-label={t("learn.recalledOf", { name: label })}>
        {t("learn.recalled")}
      </button>
      <button className="btn sm" onClick={() => onRecord(false)} aria-label={t("learn.forgotOf", { name: label })}>
        {t("learn.forgot")}
      </button>
    </div>
  );
}

/** The 学習 tab beside a document, the Reader's or the page's alike. */
export function LearnPane({
  view,
  learning,
  suggestCheck,
  exercise,
  onDoc,
  onConcept,
}: {
  view: ArticleView;
  learning: Learning;
  /** A place to stop and check (a study site's page, the end of a chapter): the check is offered. */
  suggestCheck: boolean;
  /** A coding exercise is open: the hint ladder shows. */
  exercise: boolean;
  onDoc: (d: UserDocHit) => void;
  /** Opens a concept in 知識. */
  onConcept: (name: string) => void;
}) {
  const t = useT();
  const { encounters, related, done, groups, record } = learning;
  const answered = [
    ...(encounters?.concepts ?? []).map((c) => [conceptKey(c), c.name] as const),
    ...(encounters?.vocab ?? []).map((v) => [vocabKey(v), v.headword] as const),
  ]
    .filter(([key]) => done.has(key))
    .map(([key, name]) => ({ key, name, recalled: done.get(key)! }));
  const known = (encounters?.concepts ?? []).filter((c) => !c.due || done.has(conceptKey(c)));
  return (
    <div className="learn">
      <section className="cp-sec" aria-label={t("learn.encounters")}>
        <h3>{t("learn.encounters")}</h3>
        {!encounters ? (
          <p className="muted">{t("learn.loading")}</p>
        ) : groups.length === 0 && answered.length === 0 ? (
          <p className="muted">{t("learn.noDue")}</p>
        ) : null}
        {groups.map((g) => (
          <EncounterCard key={g.term.toLowerCase()} group={g} onRecord={record} />
        ))}
        {answered.map((a) => (
          <p key={a.key} className="enc-done" role="status">
            {t(a.recalled ? "learn.doneRecalled" : "learn.doneForgot", { name: a.name })}
          </p>
        ))}
        {learning.error && <p className="error-text">{t.msg(learning.error)}</p>}
        {known.length > 0 && (
          <div className="art-chips enc-known" aria-label={t("learn.known")}>
            <span className="muted">{t("learn.known")}</span>
            {known.map((c) => (
              <button key={c.id} className="chip" onClick={() => onConcept(c.name)} title={c.definition}>
                {c.name}
              </button>
            ))}
          </div>
        )}
      </section>
      <section className="cp-sec" aria-label={t("learn.related")}>
        <h3>{t("learn.related")}</h3>
        {related.length === 0 ? (
          <p className="muted">{t("learn.noRelated")}</p>
        ) : (
          <ul className="learn-related">
            {related.map((d) => (
              <li key={d.doc_id}>
                <button onClick={() => onDoc(d)}>
                  <span className="chip">{t(DOC_LABEL[d.kind])}</span> <b>{d.title || d.article_title}</b>
                  <span className="muted learn-snip">{d.text}</span>
                </button>
              </li>
            ))}
          </ul>
        )}
      </section>
      <Check
        key={`check-${view.article.id}`}
        articleId={view.article.id}
        suggest={suggestCheck}
        concepts={encounters?.concepts ?? []}
        onKept={learning.reload}
      />
      {exercise && <Hints key={`hints-${view.article.id}`} view={view} />}
    </div>
  );
}

type CheckState =
  | { stage: "idle" }
  | { stage: "asking" }
  | { stage: "asked"; prompt: ComprehensionPrompt; evaluating: boolean }
  | { stage: "evaluated"; prompt: ComprehensionPrompt; feedback: ComprehensionFeedback };

/** 区切りの理解チェック: one question to answer in one's own words, the gaps found, and a click to keep them in a concept. */
function Check({ articleId, suggest, concepts, onKept }: { articleId: number; suggest: boolean; concepts: EncounterConcept[]; onKept: () => void }) {
  const t = useT();
  const [state, setState] = useState<CheckState>({ stage: "idle" });
  const [edge, setEdge] = useState(false);
  const [answer, setAnswer] = useState("");
  const [error, setError] = useState<string | null>(null);
  const fail = (e: unknown) => setError(String(e));
  const start = () => {
    setError(null);
    setState({ stage: "asking" });
    api.comprehensionQuestion(articleId, edge).then(
      (prompt) => setState({ stage: "asked", prompt, evaluating: false }),
      (e: unknown) => {
        fail(e);
        setState({ stage: "idle" });
      },
    );
  };
  const evaluate = (prompt: ComprehensionPrompt) => {
    setError(null);
    setState({ stage: "asked", prompt, evaluating: true });
    api.comprehensionEvaluate(articleId, prompt.question, answer, prompt.edge_case_prompt).then(
      (feedback) => setState({ stage: "evaluated", prompt, feedback }),
      (e: unknown) => {
        fail(e);
        setState({ stage: "asked", prompt, evaluating: false });
      },
    );
  };
  return (
    <section className="cp-sec learn-check" aria-label={t("learn.check")}>
      <h3>{t("learn.check")}</h3>
      {state.stage === "idle" && (
        <>
          {suggest && (
            <p className="learn-banner" role="note">
              {t("learn.checkSuggest")}
            </p>
          )}
          <label className="learn-opt">
            <input type="checkbox" checked={edge} onChange={(e) => setEdge(e.target.checked)} />
            {t("learn.withEdgeCase")}
          </label>
          <button className="btn sm" onClick={start}>
            {t("learn.checkStart")}
          </button>
        </>
      )}
      {state.stage === "asking" && <p className="muted">{t("learn.asking")}</p>}
      {(state.stage === "asked" || state.stage === "evaluated") && (
        <>
          <p className="learn-q">{state.prompt.question}</p>
          {state.prompt.edge_case_prompt && (
            <p className="learn-q">
              <span className="muted">{t("learn.edgeCase")}: </span>
              {state.prompt.edge_case_prompt}
            </p>
          )}
          <External note={state.prompt.external_knowledge_note} />
        </>
      )}
      {state.stage === "asked" && (
        <>
          <textarea rows={5} value={answer} onChange={(e) => setAnswer(e.target.value)} aria-label={t("learn.answer")} placeholder={t("learn.answerHint")} />
          <button className="btn sm pri" onClick={() => evaluate(state.prompt)} disabled={state.evaluating || !answer.trim()}>
            {state.evaluating ? t("learn.evaluating") : t("learn.evaluate")}
          </button>
        </>
      )}
      {state.stage === "evaluated" && <Feedback articleId={articleId} feedback={state.feedback} concepts={concepts} onKept={onKept} />}
      {error && <p className="error-text">{t.msg(error)}</p>}
    </section>
  );
}

function External({ note }: { note: string | null }) {
  const t = useT();
  return note ? (
    <p className="learn-external" role="note">
      <span className="chip">{t("learn.external")}</span> {note}
    </p>
  ) : null;
}

/** The evaluation, and the draft of what to keep, appended to a concept or made into one in one click. */
function Feedback({
  articleId,
  feedback,
  concepts,
  onKept,
}: {
  articleId: number;
  feedback: ComprehensionFeedback;
  concepts: EncounterConcept[];
  onKept: () => void;
}) {
  const t = useT();
  const [all, setAll] = useState<ConceptRow[] | null>(null);
  const [draft, setDraft] = useState(feedback.concept_note_draft);
  const [target, setTarget] = useState<string | null>(null);
  const [name, setName] = useState(feedback.suggested_concept_name ?? "");
  const [kept, setKept] = useState<string | null>(null);
  const [keeping, setKeeping] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    api
      .listConcepts()
      .then(setAll)
      .catch(() => setAll([]));
  }, []);
  const wanted = (feedback.suggested_concept_name ?? "").toLowerCase();
  const named = all?.find((c) => c.name.toLowerCase() === wanted || c.aliases.some((a) => a.toLowerCase() === wanted));
  // The concept the question was about, a new one by that name when there is none, else the first one the article names.
  const picked = target ?? String(wanted ? (named?.id ?? "new") : (concepts[0]?.id ?? "new"));
  const keep = () => {
    setError(null);
    setKeeping(true);
    const text = draft.trim();
    const saving =
      picked === "new"
        ? api.createConcept({ name, aliases: [], definition: text, edge_cases: "", source_refs: [{ article_id: articleId }] }).then(() => name.trim())
        : api.appendConceptNote(Number(picked), text).then((c) => c.name);
    saving.then(
      (name) => {
        setKept(name);
        onKept();
      },
      (e: unknown) => {
        setError(String(e));
        setKeeping(false);
      },
    );
  };
  return (
    <div className="learn-feedback">
      <p>{feedback.feedback}</p>
      {feedback.gaps.length > 0 && (
        <ul aria-label={t("learn.gaps")}>
          {feedback.gaps.map((g, i) => (
            <li key={i}>{g}</li>
          ))}
        </ul>
      )}
      <External note={feedback.external_knowledge_note} />
      {kept ? (
        <p className="enc-done" role="status">
          {t("learn.kept", { name: kept })}
        </p>
      ) : (
        <>
          <textarea rows={4} value={draft} onChange={(e) => setDraft(e.target.value)} aria-label={t("learn.draft")} />
          <div className="learn-keep">
            <select value={picked} onChange={(e) => setTarget(e.target.value)} aria-label={t("learn.keepIn")}>
              {(all ?? []).map((c) => (
                <option key={c.id} value={c.id}>
                  {c.name}
                </option>
              ))}
              <option value="new">{t("learn.newConcept")}</option>
            </select>
            {picked === "new" && <input className="input sm" value={name} onChange={(e) => setName(e.target.value)} aria-label={t("knowledgeView.name")} />}
            <button className="btn sm pri" onClick={keep} disabled={keeping || !draft.trim() || (picked === "new" && !name.trim())}>
              {t(picked === "new" ? "learn.create" : "learn.append")}
            </button>
          </div>
        </>
      )}
      {error && <p className="error-text">{t.msg(error)}</p>}
    </div>
  );
}

/** ヒントの梯子 for a coding exercise, one level at a time, and a memo of 予想･実測･次の一手 for the article's note. */
function Hints({ view }: { view: ArticleView }) {
  const t = useT();
  const [stuck, setStuck] = useState("");
  const [hints, setHints] = useState<ExerciseHint[]>([]);
  const [asking, setAsking] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [memo, setMemo] = useState({ guess: "", measured: "", next: "" });
  const [noted, setNoted] = useState(false);
  const ask = (level: number) => {
    setError(null);
    setAsking(true);
    api.exerciseHint(view.article.id, level, stuck.trim() || null).then(
      (h) => {
        setHints((hs) => [...hs.filter((x) => x.level !== h.level), h].sort((a, b) => a.level - b.level));
        setAsking(false);
      },
      (e: unknown) => {
        setError(String(e));
        setAsking(false);
      },
    );
  };
  const reached = hints.reduce((n, h) => Math.max(n, h.level), 0);
  const memoText = [
    [t("learn.guess"), memo.guess],
    [t("learn.measured"), memo.measured],
    [t("learn.next"), memo.next],
  ]
    .filter(([, v]) => v!.trim())
    .map(([k, v]) => `${k}: ${v!.trim()}`)
    .join("\n");
  return (
    <section className="cp-sec learn-hints" aria-label={t("learn.hints")}>
      <h3>{t("learn.hints")}</h3>
      <textarea rows={2} value={stuck} onChange={(e) => setStuck(e.target.value)} aria-label={t("learn.stuck")} placeholder={t("learn.stuck")} />
      <div className="learn-levels">
        {[1, 2, 3].map((level) => (
          <button key={level} className="btn sm" onClick={() => ask(level)} disabled={asking || level > reached + 1}>
            {t(`learn.level${level}` as "learn.level1")}
          </button>
        ))}
      </div>
      {hints.map((h) => (
        <div key={h.level} className="learn-hint" aria-label={t(`learn.level${h.level}` as "learn.level1")}>
          <span className="chip">{t(`learn.level${h.level}` as "learn.level1")}</span>
          <p>{h.hint}</p>
        </div>
      ))}
      {error && <p className="error-text">{t.msg(error)}</p>}
      <div className="learn-memo">
        {(["guess", "measured", "next"] as const).map((k) => (
          <label key={k}>
            <span className="muted">{t(`learn.${k}`)}</span>
            <input className="input sm" value={memo[k]} onChange={(e) => setMemo((m) => ({ ...m, [k]: e.target.value }))} />
          </label>
        ))}
        <button
          className="btn sm"
          disabled={!memoText}
          onClick={() =>
            void addToNote(view, memoText).then((e) => {
              if (e) {
                setError(e);
              } else {
                setNoted(true);
                setMemo({ guess: "", measured: "", next: "" });
              }
            })
          }
        >
          {t("learn.toNote")}
        </button>
        {noted && (
          <span className="muted" role="status">
            {t("learn.noted")}
          </span>
        )}
      </div>
    </section>
  );
}
