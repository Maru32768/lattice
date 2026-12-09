import { useEffect, useRef, type KeyboardEventHandler, type MouseEventHandler, type ReactNode, type RefObject } from "react";
import { createPortal } from "react-dom";
import { coverStyle, useCover } from "./Popover";

const FOCUSABLE = 'a[href], button:not(:disabled), input:not(:disabled), select:not(:disabled), textarea:not(:disabled), [tabindex]:not([tabindex="-1"])';

function focusablesIn(root: HTMLElement): HTMLElement[] {
  return [...root.querySelectorAll<HTMLElement>(FOCUSABLE)].filter((el) => el.offsetParent !== null || el.getClientRects().length > 0);
}

/**
 * Modal dialog base (design-review §44 D7): hides overlapping child webviews before showing,
 * traps keyboard focus inside the panel (Tab, Shift+Tab, and `focusin`), closes on backdrop click
 * or Escape, and restores prior focus without scrolling the underlying document.
 */
export function Dialog({
  label,
  onClose,
  className,
  initialFocusRef,
  onKeyDown,
  onMouseDown,
  children,
}: {
  label: string;
  onClose: () => void;
  className?: string;
  initialFocusRef?: RefObject<HTMLElement | null>;
  /** Runs before default Escape/Tab focus-trap handling; call `e.preventDefault()` to claim a key. */
  onKeyDown?: KeyboardEventHandler<HTMLDivElement>;
  onMouseDown?: MouseEventHandler<HTMLDivElement>;
  children: ReactNode;
}) {
  const scrim = useRef<HTMLDivElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const clear = useCover(scrim, true);

  useEffect(() => {
    const prev = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    (initialFocusRef?.current ?? panel.current)?.focus();

    const containFocus = (e: FocusEvent) => {
      const root = panel.current;
      if (!root) {
        return;
      }
      if (e.target instanceof Node && root.contains(e.target)) {
        return;
      }
      if (e.target instanceof Element) {
        const modal = e.target.closest('[role="dialog"], [role="alertdialog"]');
        // Yield to a newer topmost modal (e.g. McpApprovals AlertDialog) opened above this Dialog.
        if (modal && modal !== root && (root.compareDocumentPosition(modal) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0) {
          return;
        }
      }
      (initialFocusRef?.current ?? focusablesIn(root)[0] ?? root).focus({ preventScroll: true });
    };
    document.addEventListener("focusin", containFocus);
    return () => {
      document.removeEventListener("focusin", containFocus);
      prev?.focus?.({ preventScroll: true });
    };
  }, [initialFocusRef]);

  const handleKeyDown: KeyboardEventHandler<HTMLDivElement> = (e) => {
    onKeyDown?.(e);
    if (e.defaultPrevented) {
      return;
    }
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      onClose();
      return;
    }
    if (e.key === "Tab" && panel.current) {
      e.preventDefault();
      const items = focusablesIn(panel.current);
      if (items.length === 0) {
        (initialFocusRef?.current ?? panel.current).focus();
        return;
      }
      const idx = items.indexOf(document.activeElement as HTMLElement);
      const next = idx < 0 ? (e.shiftKey ? items.length - 1 : 0) : (idx + (e.shiftKey ? -1 : 1) + items.length) % items.length;
      items[next]?.focus();
    }
  };

  return createPortal(
    <div
      ref={scrim}
      className="pal-scrim"
      style={coverStyle(clear)}
      onPointerDown={(e) => {
        if (e.target === e.currentTarget) {
          onClose();
        }
      }}
    >
      <div
        ref={panel}
        className={className ? `pal ${className}` : "pal"}
        role="dialog"
        aria-modal="true"
        aria-label={label}
        tabIndex={-1}
        onKeyDown={handleKeyDown}
        onMouseDown={onMouseDown}
      >
        {children}
      </div>
    </div>,
    document.body,
  );
}
