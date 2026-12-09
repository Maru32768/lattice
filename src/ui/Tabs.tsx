import type { KeyboardEvent, ReactNode } from "react";
import styles from "./Tabs.module.css";

export interface TabOption<V extends string> {
  value: V;
  label: ReactNode;
  id?: string;
  controls?: string;
  disabled?: boolean;
}

/** Shared tablist primitive with `aria-selected`, roving `tabIndex`, and Arrow/Home/End navigation. */
export function Tabs<V extends string>({
  label,
  options,
  value,
  onChange,
  className,
}: {
  label: string;
  options: readonly TabOption<V>[];
  value: V;
  onChange: (v: V) => void;
  className?: string;
}) {
  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    const enabled = options.filter((o) => !o.disabled);
    if (enabled.length === 0) {
      return;
    }
    const idx = enabled.findIndex((o) => o.value === value);
    let next: TabOption<V> | undefined;
    if (e.key === "ArrowRight") {
      next = enabled[(idx + 1 + enabled.length) % enabled.length];
    } else if (e.key === "ArrowLeft") {
      next = enabled[(idx - 1 + enabled.length) % enabled.length];
    } else if (e.key === "Home") {
      next = enabled[0];
    } else if (e.key === "End") {
      next = enabled[enabled.length - 1];
    } else {
      return;
    }
    if (!next) {
      return;
    }
    e.preventDefault();
    onChange(next.value);
    const tabs = [...e.currentTarget.querySelectorAll<HTMLElement>('[role="tab"]:not(:disabled)')];
    tabs[enabled.indexOf(next)]?.focus();
  };

  return (
    <div className={className ? `${styles.list} ${className}` : styles.list} role="tablist" aria-label={label} onKeyDown={onKeyDown}>
      {options.map((o) => {
        const selected = o.value === value;
        return (
          <button
            key={o.value}
            id={o.id}
            type="button"
            role="tab"
            className={styles.tab}
            aria-selected={selected}
            aria-controls={selected ? o.controls : undefined}
            tabIndex={selected ? 0 : -1}
            disabled={o.disabled}
            onClick={() => onChange(o.value)}
          >
            {o.label}
          </button>
        );
      })}
    </div>
  );
}
