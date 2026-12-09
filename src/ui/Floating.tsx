import { useRef, type CSSProperties, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { coverStyle, useCover } from "./Popover";

/**
 * Floating portal surface that registers its bounding rect with `CoverContext` so overlapping
 * child-browser webviews hide behind their still before this surface becomes visible (§44 D7).
 */
export function FloatingSurface({
  open,
  keys,
  measureKey,
  className,
  style,
  role,
  id,
  hidden,
  "aria-label": ariaLabel,
  children,
}: {
  open?: boolean;
  /** Whether the surface owns keyboard shortcuts while open (false for tooltips / selection bars). */
  keys?: boolean;
  /** Change this value when coordinates change while open so `useCover` re-measures. */
  measureKey?: string | number;
  className?: string;
  style?: CSSProperties;
  role?: React.AriaRole;
  id?: string;
  hidden?: boolean;
  "aria-label"?: string;
  children: ReactNode;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const active = (open ?? true) && !hidden;
  const clear = useCover(ref, active, keys ?? false, measureKey);
  const mergedStyle = active ? { ...style, ...coverStyle(clear) } : style;

  return createPortal(
    <div ref={ref} id={id} role={role} aria-label={ariaLabel} className={className} hidden={hidden} style={mergedStyle}>
      {children}
    </div>,
    document.body,
  );
}
