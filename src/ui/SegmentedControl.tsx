import type { ReactNode } from "react";
import styles from "./SegmentedControl.module.css";

export interface SegmentedOption<V extends string> {
  value: V;
  label: ReactNode;
  disabled?: boolean;
  title?: string;
  ariaLabel?: string;
}

/** Shared segmented toggle group backed by `aria-pressed` (design-review §44 D7). */
export function SegmentedControl<V extends string>({
  label,
  options,
  value,
  onChange,
  size,
  wrap,
  className,
}: {
  label: string;
  options: readonly SegmentedOption<V>[];
  value: V;
  onChange: (v: V) => void;
  size?: "sm" | "md";
  wrap?: boolean;
  className?: string;
}) {
  const controlSize = size ?? "md";
  return (
    <div
      className={className ? `${styles.root} ${className}` : styles.root}
      data-size={controlSize === "md" ? undefined : controlSize}
      data-wrap={wrap ? "true" : undefined}
      role="group"
      aria-label={label}
    >
      {options.map((o) => (
        <button
          key={o.value}
          type="button"
          className={styles.item}
          aria-pressed={o.value === value}
          aria-label={o.ariaLabel}
          title={o.title}
          disabled={o.disabled}
          onClick={() => onChange(o.value)}
        >
          {o.label}
        </button>
      ))}
    </div>
  );
}
