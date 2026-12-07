import { useEffect, useRef, useState } from "react";
import { SetRow, Switch } from "../ui/SetRow";
import { AUTO_KEY, autoplay, setAutoplay } from "../vocab/speech";
import { api, type ReviewSettings } from "../api";
import { useT } from "../i18n";
import { useSynced } from "../lib/prefs";
import { MIN_INTERVAL_MAX, UNITS, minIntervalOf, unitOf, wholeNumber } from "./quizInterval";

type Count = "new_per_day" | "reviews_per_day" | "max_interval_days";

/** Settings › 復習: the daily limits and the interval bounds of spaced repetition, and whether word cards speak. */
export function QuizSettings() {
  const t = useT();
  const [value, setValue] = useState<ReviewSettings | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [auto, setAuto] = useSynced(AUTO_KEY, autoplay);
  // What is typed is kept apart from what is saved, so a cleared or half-typed field neither saves nor moves the unit.
  const [drafts, setDrafts] = useState<Partial<Record<Count | "min", string>>>({});
  const [unit, setUnit] = useState<number | null>(null);
  const saveSeq = useRef(0);

  useEffect(() => {
    api
      .reviewSettings()
      .then(setValue)
      .catch((e: unknown) => setError(String(e)));
  }, []);

  async function save(next: ReviewSettings) {
    const seq = ++saveSeq.current;
    setError(null);
    try {
      await api.setReviewSettings(next);
      if (seq === saveSeq.current) {
        setValue(next);
      }
    } catch (e) {
      if (seq === saveSeq.current) {
        setError(String(e));
      }
    }
  }

  if (!value) {
    return error ? (
      <p className="msg error-text" role="alert">
        {t.msg(error)}
      </p>
    ) : null;
  }
  const size = unit ?? unitOf(value.min_interval_minutes);
  const minText = drafts.min ?? String(value.min_interval_minutes / size);
  const num = (id: string, key: Count, lo: number, hi: number) => (
    <input
      id={id}
      className="input sm num"
      type="number"
      min={lo}
      max={hi}
      step={1}
      value={drafts[key] ?? value[key]}
      onChange={(e) => {
        const text = e.target.value;
        setDrafts((d) => ({ ...d, [key]: text }));
        const n = wholeNumber(text);
        if (n != null) {
          void save({ ...value, [key]: n });
        }
      }}
      onBlur={() => settle(key)}
    />
  );
  const minInterval = (text: string, unitSize: number) => {
    setDrafts((d) => ({ ...d, min: text }));
    setUnit(unitSize);
    const minutes = minIntervalOf(text, unitSize);
    if (minutes != null) {
      void save({ ...value, min_interval_minutes: minutes });
    }
  };
  /** Leaving a field shows what is saved again; the shortest interval keeps its unit only when it was saved in it. */
  const settle = (key: Count | "min") => {
    if (key === "min") {
      const minutes = minIntervalOf(minText, size);
      if (minutes == null || minutes !== value.min_interval_minutes) {
        setUnit(null);
      }
    }
    setDrafts((d) => ({ ...d, [key]: undefined }));
  };
  const leaveMin = (e: React.FocusEvent<HTMLElement>) => {
    if (!e.currentTarget.parentElement?.contains(e.relatedTarget as Node | null)) {
      settle("min");
    }
  };

  return (
    <div className="grp">
      <SetRow title={t("quizSettings.newPerDay")} htmlFor="review-new" desc={t("quizSettings.newPerDayDesc")}>
        {num("review-new", "new_per_day", 0, 9999)}
        <span className="muted">{t("quizSettings.cards")}</span>
      </SetRow>
      <SetRow title={t("quizSettings.reviewsPerDay")} htmlFor="review-max" desc={t("quizSettings.reviewsPerDayDesc")}>
        {num("review-max", "reviews_per_day", 0, 9999)}
        <span className="muted">{t("quizSettings.cards")}</span>
      </SetRow>
      <SetRow title={t("quizSettings.minInterval")} htmlFor="review-min" desc={t("quizSettings.minIntervalDesc")}>
        <input
          id="review-min"
          className="input sm num"
          type="number"
          min={1}
          max={MIN_INTERVAL_MAX / size}
          step={1}
          value={minText}
          onChange={(e) => minInterval(e.target.value, size)}
          onBlur={leaveMin}
        />
        <select
          className="select"
          aria-label={t("quizSettings.minIntervalUnit")}
          value={size}
          onChange={(e) => minInterval(minText, Number(e.target.value))}
          onBlur={leaveMin}
        >
          {UNITS.map(([label, size]) => (
            <option key={size} value={size}>
              {t(label)}
            </option>
          ))}
        </select>
      </SetRow>
      <SetRow title={t("quizSettings.maxInterval")} htmlFor="review-longest" desc={t("quizSettings.maxIntervalDesc")}>
        {num("review-longest", "max_interval_days", 1, 36500)}
        <span className="muted">{t("quizSettings.days")}</span>
      </SetRow>
      <SetRow title={t("quizSettings.autoplay")} htmlFor="review-autoplay" desc={t("quizSettings.autoplayDesc")}>
        <Switch
          id="review-autoplay"
          checked={auto}
          onChange={(on) => {
            setAuto(on);
            setAutoplay(on);
          }}
        />
      </SetRow>
      {error && (
        <p className="msg error-text" role="alert">
          {t.msg(error)}
        </p>
      )}
    </div>
  );
}
