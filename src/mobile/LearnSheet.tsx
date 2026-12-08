import { type ReactNode, useState } from "react";
import type { ConceptRow } from "../bindings";
import { useT } from "../i18n";
import type { MetConcept, MetWord } from "./learn";
import { Sheet } from "./Sheet";

/** The reader's own note on a concept, as written on the PC. */
export function ConceptNote({ concept }: { concept: ConceptRow }) {
  const t = useT();
  return (
    <article className="m-concept">
      <h3>{concept.name}</h3>
      {concept.aliases.length > 0 && <p className="m-concept-aliases">{concept.aliases.join(" · ")}</p>}
      {concept.definition && <p className="m-concept-text">{concept.definition}</p>}
      {concept.edge_cases && (
        <>
          <h4>{t("mobile.edgeCases")}</h4>
          <p className="m-concept-text">{concept.edge_cases}</p>
        </>
      )}
    </article>
  );
}

export function ConceptsSheet({ open, onClose, concepts }: { open: boolean; onClose: () => void; concepts: ConceptRow[] }) {
  const t = useT();
  return (
    <Sheet open={open} onClose={onClose} title={t("mobile.concepts")}>
      {concepts.length === 0 && <p className="m-none">{t("mobile.noConcepts")}</p>}
      {concepts.map((c) => (
        <ConceptNote key={c.id} concept={c} />
      ))}
    </Sheet>
  );
}

/** One thing to recall: the term first, the answer a tap away, and one tap to say how it went. */
function Card({ term, answer, writable, onAnswer }: { term: string; answer: ReactNode; writable: boolean; onAnswer: (recalled: boolean) => void }) {
  const t = useT();
  const [shown, setShown] = useState(false);
  return (
    <section className="m-card" aria-label={term}>
      <p className="m-card-term">{term}</p>
      {shown ? (
        answer
      ) : (
        <button className="btn" onClick={() => setShown(true)}>
          {t("mobile.reveal")}
        </button>
      )}
      {writable && (
        <div className="m-card-acts">
          <button className="btn pri" onClick={() => onAnswer(true)}>
            {t("mobile.recalled")}
          </button>
          <button className="btn" onClick={() => onAnswer(false)}>
            {t("mobile.forgot")}
          </button>
        </div>
      )}
    </section>
  );
}

/** What the article names that the reader is learning: the due ones to recall once, and the notes to read. */
export function LearnSheet({
  open,
  onClose,
  concepts,
  words,
  writable,
  onConcept,
  onWord,
}: {
  open: boolean;
  onClose: () => void;
  concepts: MetConcept[];
  words: MetWord[];
  writable: boolean;
  onConcept: (id: number, recalled: boolean) => void;
  onWord: (id: number, recalled: boolean) => void;
}) {
  const t = useT();
  const due = concepts.filter((c) => c.due);
  return (
    <Sheet open={open} onClose={onClose} title={t("mobile.learn")}>
      <h3>{t("mobile.review")}</h3>
      {due.length + words.length === 0 && <p className="m-none">{t("mobile.nothingDue")}</p>}
      {due.map(({ concept, term }) => (
        <Card
          key={`c${concept.id}`}
          term={term}
          answer={<ConceptNote concept={concept} />}
          writable={writable}
          onAnswer={(recalled) => onConcept(concept.id, recalled)}
        />
      ))}
      {words.map(({ entry, term }) => (
        <Card
          key={`v${entry.id}`}
          term={term}
          answer={
            <div className="m-concept">
              <h3>{entry.headword}</h3>
              <p className="m-concept-text">{entry.meaning}</p>
              {entry.definition && <p className="m-concept-text">{entry.definition}</p>}
            </div>
          }
          writable={writable}
          onAnswer={(recalled) => onWord(entry.id, recalled)}
        />
      ))}
      {concepts.length > 0 && (
        <>
          <h3>{t("mobile.conceptsHere")}</h3>
          {concepts.map(({ concept }) => (
            <ConceptNote key={concept.id} concept={concept} />
          ))}
        </>
      )}
    </Sheet>
  );
}
