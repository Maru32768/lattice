import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { api, type CustomInstructions } from "../api";
import { customInstructionsQueryOptions } from "../queries/settings";
import { useCommitMutation } from "../queries/provider";
import { useT, type PlainKey } from "../i18n";
import { useDirty } from "../lib/dirty";

const MAX_CHARS = 2000;

const FIELDS: { key: keyof CustomInstructions; label: PlainKey; desc: PlainKey; placeholder: PlainKey }[] = [
  {
    key: "profile",
    label: "instructionSettings.profile",
    desc: "instructionSettings.profileDesc",
    placeholder: "instructionSettings.profilePlaceholder",
  },
  {
    key: "summary",
    label: "instructionSettings.summary",
    desc: "instructionSettings.summaryDesc",
    placeholder: "common.none",
  },
  {
    key: "chat",
    label: "instructionSettings.chat",
    desc: "instructionSettings.chatDesc",
    placeholder: "common.none",
  },
];

const EMPTY: CustomInstructions = { profile: "", summary: "", chat: "" };

let saving = Promise.resolve();

/** The free-text instructions `fields` names: 自分について and 要約・対話 each have one of these, on the same settings page. */
export function InstructionSettings({ fields, onSaved }: { fields: (keyof CustomInstructions)[]; onSaved?: () => void }) {
  const t = useT();
  const commitMutation = useCommitMutation();
  const instructionsQuery = useQuery(customInstructionsQueryOptions());
  const saved = instructionsQuery.data ?? EMPTY;
  const loaded = instructionsQuery.data !== undefined;
  const loadError = instructionsQuery.error != null ? String(instructionsQuery.error) : null;
  const [draft, setDraft] = useState<Partial<CustomInstructions>>({});
  const [status, setStatus] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const valueOf = (key: keyof CustomInstructions) => draft[key] ?? saved[key];

  function save() {
    if (!loaded) {
      return;
    }
    setError(null);
    setStatus(null);
    const sent: CustomInstructions = {
      profile: valueOf("profile"),
      summary: valueOf("summary"),
      chat: valueOf("chat"),
    };
    // Each block saves only its own fields: the others keep what is stored now, which the block beside it may have just saved.
    // The queue keeps two blocks' read-modify-writes from interleaving and undoing each other.
    saving = saving.then(() =>
      api
        .customInstructions()
        .then((stored) => {
          const trimmed = { ...stored };
          for (const key of fields) {
            trimmed[key] = sent[key].trim();
          }
          return commitMutation(api.setCustomInstructions(trimmed)).then(() => trimmed);
        })
        .then(
          () => {
            // What was typed while saving stays in the draft, and stays unsaved.
            setDraft((prev) => {
              const next: Partial<CustomInstructions> = { ...prev };
              for (const key of fields) {
                if (next[key] === sent[key]) {
                  delete next[key];
                }
              }
              return next;
            });
            setStatus(t("common.saved"));
            onSaved?.();
          },
          (e: unknown) => setError(String(e)),
        ),
    );
  }

  const shown = FIELDS.filter(({ key }) => fields.includes(key));
  const changed = loaded && shown.some(({ key }) => valueOf(key).trim() !== saved[key]);
  const shownError = error ?? loadError;
  useDirty(changed);
  return (
    <div className="grp">
      {shown.map(({ key, label, desc, placeholder }) => {
        const text = valueOf(key);
        return (
          <div className="set wide" key={key}>
            <label className="h" htmlFor={`ci-${key}`}>
              {t(label)}
            </label>
            <div className="d">{t(desc)}</div>
            <textarea
              id={`ci-${key}`}
              value={text}
              rows={key === "profile" ? 5 : 3}
              maxLength={MAX_CHARS}
              placeholder={t(placeholder)}
              disabled={!loaded}
              onChange={(e) => {
                setDraft((prev) => ({ ...prev, [key]: e.target.value }));
                setStatus(null);
              }}
            />
            <div className="acts">
              <span className="muted">
                {text.length} / {MAX_CHARS}
              </span>
            </div>
          </div>
        );
      })}
      <div className="set wide">
        <div className="acts">
          <button className="btn sm" onClick={save} disabled={!changed}>
            {t("common.save")}
          </button>
          {status && (
            <span className="muted" role="status">
              {status}
            </span>
          )}
        </div>
      </div>
      {shownError && (
        <p className="msg error-text" role="alert">
          {t.msg(shownError)}
        </p>
      )}
    </div>
  );
}
