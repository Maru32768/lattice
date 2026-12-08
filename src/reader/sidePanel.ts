import { useEffect, useState } from "react";
import type { CompanionState, CompanionTab } from "../layout/layout";

export type { CompanionTab };
export type CompanionSnapshot = CompanionState;

/** `seq`: the last jump to a summary's source that opened the summary, so a remount does not open it again. */
interface Companion {
  open: boolean;
  tab: CompanionTab;
  seq: number;
}

// The Reader unmounts when another tab is shown, and a page tab turns into a Reader: the companion outlives both here,
// by layout tab, so each pane keeps its own until the app restarts.
const companions = new Map<number, Companion>();

/** Whether `tabId` has mounted and recorded live companion state in this window. */
export function hasCompanion(tabId: number): boolean {
  return companions.has(tabId);
}

/** Returns the open companion panel of `tabId` for cross-window transfer; undefined when closed. */
export function companionOf(tabId: number): CompanionSnapshot | undefined {
  const c = companions.get(tabId);
  return c?.open ? { open: true, tab: c.tab } : undefined;
}

/** Drops remembered companion state for a closed or transferred tab. */
export function forgetCompanion(tabId: number) {
  companions.delete(tabId);
}

/** The companion of layout tab `tabId`, showing one of `tabs` (the first when its own is not among them). */
export function useCompanion(tabId: number, tabs: readonly CompanionTab[], initial?: CompanionSnapshot) {
  const [c, setC] = useState<Companion>(
    () => companions.get(tabId) ?? (initial ? { open: initial.open, tab: initial.tab, seq: 0 } : { open: false, tab: "note", seq: 0 }),
  );
  useEffect(() => {
    companions.set(tabId, c);
  }, [tabId, c]);
  const tab = tabs.includes(c.tab) ? c.tab : tabs[0]!;
  return {
    open: c.open,
    tab,
    toggle: () => setC((x) => ({ ...x, open: !x.open })),
    close: () => setC((x) => ({ ...x, open: false })),
    show: (to: CompanionTab) => setC((x) => ({ ...x, open: true, tab: to })),
    /** Shows `to`, or closes the companion when it shows that already (a shortcut's second press). */
    toggleTab: (to: CompanionTab) => setC((x) => (x.open && x.tab === to ? { ...x, open: false } : { ...x, open: true, tab: to })),
    /** Shows `to` for a jump the companion has not answered yet. */
    showFor: (seq: number, to: CompanionTab) => setC((x) => (seq > x.seq ? { open: true, tab: to, seq } : x)),
  };
}
