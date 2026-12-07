import { useState } from "react";
import { Popover } from "../ui/Popover";
import { useT } from "../i18n";
import { MAX_SIZE, MIN_SIZE, STEPS, THEMES, useTypography, type Step, type Typography } from "./typography";

/** One row of choices, as a segmented control. */
function Choices<V extends string>({
  label,
  of,
  value,
  name,
  onPick,
}: {
  label: string;
  of: readonly V[];
  value: V;
  name: (v: V) => string;
  onPick: (v: V) => void;
}) {
  return (
    <div className="ty-row">
      <span className="ty-label">{label}</span>
      <div className="seg" role="group" aria-label={label}>
        {of.map((v) => (
          <button key={v} className={v === value ? "on" : ""} aria-pressed={v === value} onClick={() => onPick(v)}>
            {name(v)}
          </button>
        ))}
      </div>
    </div>
  );
}

/** Aa in the Reader's toolbar: the theme, typeface, size, line spacing and measure of the text. */
export function TypographyButton() {
  const t = useT();
  const [ty, setTy] = useTypography();
  const [anchor, setAnchor] = useState<HTMLElement | null>(null);
  const set = (patch: Partial<Typography>) => setTy({ ...ty, ...patch });
  const step = (s: Step) => t(`typography.${s}`);
  return (
    <>
      <button
        className={`tb ty-btn${anchor ? " on" : ""}`}
        aria-haspopup="dialog"
        aria-expanded={!!anchor}
        aria-label={t("typography.title")}
        title={t("typography.title")}
        onClick={(e) => setAnchor(anchor ? null : e.currentTarget)}
      >
        Aa
      </button>
      {anchor && (
        <Popover anchor={anchor} label={t("typography.title")} width={340} onClose={() => setAnchor(null)}>
          <div className="ty-pop">
            <Choices label={t("typography.theme")} of={THEMES} value={ty.theme} name={(v) => t(`typography.${v}`)} onPick={(theme) => set({ theme })} />
            <Choices
              label={t("typography.font")}
              of={["serif", "sans"] as const}
              value={ty.font}
              name={(v) => t(`typography.${v}`)}
              onPick={(font) => set({ font })}
            />
            <div className="ty-row">
              <span className="ty-label">{t("typography.size")}</span>
              <div className="seg" role="group" aria-label={t("typography.size")}>
                <button
                  className="step"
                  disabled={ty.size <= MIN_SIZE}
                  onClick={() => set({ size: ty.size - 1 })}
                  aria-label={t("typography.smaller")}
                  title={t("typography.smaller")}
                >
                  −
                </button>
                <span className="ty-size mono" role="status">
                  {ty.size}px
                </span>
                <button
                  className="step"
                  disabled={ty.size >= MAX_SIZE}
                  onClick={() => set({ size: ty.size + 1 })}
                  aria-label={t("typography.larger")}
                  title={t("typography.larger")}
                >
                  +
                </button>
              </div>
            </div>
            <Choices label={t("typography.lineHeight")} of={STEPS} value={ty.lineHeight} name={step} onPick={(lineHeight) => set({ lineHeight })} />
            <Choices label={t("typography.width")} of={STEPS} value={ty.width} name={step} onPick={(width) => set({ width })} />
          </div>
        </Popover>
      )}
    </>
  );
}
