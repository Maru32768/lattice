import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { api, type CustomInstructions, type CustomInstructionsPatch } from "../api";
import { customInstructionsQueryOptions, settingsKeys } from "../queries/settings";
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

/** The free-text instructions `fields` names: 自分について and 要約・対話 each have one of these, on the same settings page. */
export function InstructionSettings({ fields, onSaved }: { fields: (keyof CustomInstructions)[]; onSaved?: () => void }) {
  const t = useT();
  const queryClient = useQueryClient();
  const commitMutation = useCommitMutation();
  const instructionsQuery = useQuery(customInstructionsQueryOptions());
  const saved = instructionsQuery.data ?? EMPTY;
  const loaded = instructionsQuery.data !== undefined;
  const loadError = instructionsQuery.error != null ? String(instructionsQuery.error) : null;
  const [draft, setDraft] = useState<Partial<CustomInstructions>>({});
  const [status, setStatus] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const valueOf = (key: keyof CustomInstructions) => draft[key] ?? saved[key];

  async function save() {
    if (!loaded) {
      return;
    }
    setError(null);
    setStatus(null);
    const sent: Partial<CustomInstructions> = {};
    const patch: CustomInstructionsPatch = {};
    for (const key of fields) {
      const text = valueOf(key);
      sent[key] = text;
      patch[key] = text.trim();
    }
    let ok = false;
    try {
      // Patch only this block's fields atomically in Rust so concurrent saves across blocks or windows never overwrite each other.
      const merged = await commitMutation(api.setCustomInstructions(patch));
      queryClient.setQueryData(settingsKeys.customInstructions(), merged);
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
      ok = true;
    } catch (e) {
      setError(String(e));
    }
    if (ok) {
      onSaved?.();
    }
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
          <button className="btn sm" onClick={() => void save()} disabled={!changed}>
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
