import { useState } from "react";
import { Popover } from "../ui/Popover";
import { SegmentedControl } from "../ui/SegmentedControl";
import { useT } from "../i18n";
import { MAX_SIZE, MAX_WIDTH, MIN_SIZE, MIN_WIDTH, STEPS, THEMES, useTypography, type Step } from "./typography";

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
      <SegmentedControl label={label} options={of.map((v) => ({ value: v, label: name(v) }))} value={value} onChange={onPick} wrap />
    </div>
  );
}

/** One numeric row with − / + step buttons and a live readout. */
function Stepper({
  label,
  value,
  min,
  max,
  display,
  decLabel,
  incLabel,
  onChange,
}: {
  label: string;
  value: number;
  min: number;
  max: number;
  display: string;
  decLabel: string;
  incLabel: string;
  onChange: (next: number) => void;
}) {
  return (
    <div className="ty-row">
      <span className="ty-label">{label}</span>
      <div className="seg" role="group" aria-label={label}>
        <button className="step" disabled={value <= min} onClick={() => onChange(value - 1)} aria-label={decLabel} title={decLabel}>
          −
        </button>
        <span className="ty-size mono" role="status">
          {display}
        </span>
        <button className="step" disabled={value >= max} onClick={() => onChange(value + 1)} aria-label={incLabel} title={incLabel}>
          +
        </button>
      </div>
    </div>
  );
}

/** Aa in the Reader's toolbar: the theme, typeface, size, line spacing and measure of the text. */
export function TypographyButton() {
  const t = useT();
  const [ty, set] = useTypography();
  const [anchor, setAnchor] = useState<HTMLElement | null>(null);
  const step = (s: Step) => t(`typography.${s}`);
  return (
    <>
      <button
        className="tb ty-btn"
        data-active={anchor ? "true" : undefined}
        aria-haspopup="dialog"
        aria-expanded={!!anchor}
        aria-label={t("typography.title")}
        title={t("typography.title")}
        onClick={(e) => setAnchor(anchor ? null : e.currentTarget)}
      >
        Aa
      </button>
      {anchor && (
        <Popover anchor={anchor} label={t("typography.title")} width={450} onClose={() => setAnchor(null)}>
          <div className="ty-pop">
            <Choices label={t("typography.theme")} of={THEMES} value={ty.theme} name={(v) => t(`typography.${v}`)} onPick={(theme) => set({ theme })} />
            <Choices
              label={t("typography.font")}
              of={["serif", "sans"] as const}
              value={ty.font}
              name={(v) => t(`typography.${v}`)}
              onPick={(font) => set({ font })}
            />
            <Stepper
              label={t("typography.size")}
              value={ty.size}
              min={MIN_SIZE}
              max={MAX_SIZE}
              display={`${ty.size}px`}
              decLabel={t("typography.smaller")}
              incLabel={t("typography.larger")}
              onChange={(size) => set({ size })}
            />
            <Choices label={t("typography.lineHeight")} of={STEPS} value={ty.lineHeight} name={step} onPick={(lineHeight) => set({ lineHeight })} />
            <Stepper
              label={t("typography.width")}
              value={ty.width}
              min={MIN_WIDTH}
              max={MAX_WIDTH}
              display={ty.width >= MAX_WIDTH ? t("typography.full") : `${ty.width}/${MAX_WIDTH}`}
              decLabel={t("typography.narrower")}
              incLabel={t("typography.wider")}
              onChange={(width) => set({ width })}
            />
          </div>
        </Popover>
      )}
    </>
  );
}
