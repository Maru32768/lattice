import { useEffect, useState } from "react";
import { api, type CustomInstructions } from "../api";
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
  const [value, setValue] = useState(EMPTY);
  const [saved, setSaved] = useState(EMPTY);
  const [status, setStatus] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    api
      .customInstructions()
      .then((v) => {
        setValue(v);
        setSaved(v);
      })
      .catch((e: unknown) => setError(String(e)));
  }, []);

  function save() {
    setError(null);
    setStatus(null);
    const sent = value;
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
          return api.setCustomInstructions(trimmed).then(() => trimmed);
        })
        .then(
          (trimmed) => {
            // What was typed while saving stays, and stays unsaved.
            setValue((v) => ({ ...v, ...Object.fromEntries(fields.filter((k) => v[k] === sent[k]).map((k) => [k, trimmed[k]])) }));
            setSaved(trimmed);
            setStatus(t("common.saved"));
            onSaved?.();
          },
          (e: unknown) => setError(String(e)),
        ),
    );
  }

  const shown = FIELDS.filter(({ key }) => fields.includes(key));
  const changed = shown.some(({ key }) => value[key].trim() !== saved[key]);
  useDirty(changed);
  return (
    <div className="grp">
      {shown.map(({ key, label, desc, placeholder }) => (
        <div className="set wide" key={key}>
          <label className="h" htmlFor={`ci-${key}`}>
            {t(label)}
          </label>
          <div className="d">{t(desc)}</div>
          <textarea
            id={`ci-${key}`}
            value={value[key]}
            rows={key === "profile" ? 5 : 3}
            maxLength={MAX_CHARS}
            placeholder={t(placeholder)}
            onChange={(e) => {
              setValue((v) => ({ ...v, [key]: e.target.value }));
              setStatus(null);
            }}
          />
          <div className="acts">
            <span className="muted">
              {value[key].length} / {MAX_CHARS}
            </span>
          </div>
        </div>
      ))}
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
      {error && (
        <p className="msg error-text" role="alert">
          {t.msg(error)}
        </p>
      )}
    </div>
  );
}
