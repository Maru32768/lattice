import { useEffect, useEffectEvent, useMemo, useRef, useState } from "react";
import { api, type WorkbenchRow } from "../api";
import { fireAndForget } from "../lib/fireAndForget";
import { parseDesk, serialize, type Workspace } from "../layout/layout";
import { useCommitMutation } from "../queries/provider";

/** The main window's workbench, to come back to after a restart. */
const ACTIVE_KEY = "lattice.workbench";
const SAVE_MS = 800;

function storedId(): number | null {
  try {
    const v = Number(localStorage.getItem(ACTIVE_KEY));
    return Number.isInteger(v) && v > 0 ? v : null;
  } catch {
    return null;
  }
}

/**
 * The workbench whose tabs and panes the main window shows (design-review §43): its layout is stored with it as it
 * changes, and switching puts another's in its place. Pop-outs keep theirs: a switch never reaches them (`on` false).
 */
export function useWorkbench({
  on,
  desks,
  layout,
  layoutRef,
  setLayout,
  fail,
}: {
  on: boolean;
  /** Empty until the library loads; the scratch desk is always among them then. */
  desks: WorkbenchRow[];
  layout: Workspace;
  layoutRef: { current: Workspace };
  setLayout: (l: Workspace) => void;
  fail: (e: unknown) => void;
}) {
  const commitMutation = useCommitMutation();
  const [chosen, setChosen] = useState(() => (on ? storedId() : null));
  const scratch = desks.find((d) => d.is_scratch);
  const known = chosen != null && desks.some((d) => d.id === chosen);
  // None while the desks load, or while a deleted desk's layout is still on screen: that is stored with no desk.
  const active = known ? chosen : chosen == null ? (scratch?.id ?? null) : null;

  useEffect(() => {
    if (on && active != null) {
      try {
        localStorage.setItem(ACTIVE_KEY, String(active));
      } catch {
        // Blocked storage: the scratch desk comes back after a restart.
      }
    }
  }, [on, active]);

  const json = useMemo(() => serialize(layout), [layout]);
  const timer = useRef(0);
  useEffect(() => {
    if (!on || active == null) {
      return;
    }
    const id = active;
    timer.current = window.setTimeout(
      // A desk deleted meanwhile refuses it; the window's own copy (localStorage) is what matters until then.
      () => fireAndForget(commitMutation(api.setWorkbenchLayout(id, json))),
      SAVE_MS,
    );
    return () => clearTimeout(timer.current);
  }, [on, active, json, commitMutation]);

  /** Counts switches: only the last one asked puts its layout on screen. */
  const seq = useRef(0);
  async function show(next: number, keepCurrent: boolean) {
    const n = ++seq.current;
    clearTimeout(timer.current);
    const current = keepCurrent ? active : null;
    const stored = serialize(layoutRef.current);
    // Stored before the next desk is read, so switching straight back finds this layout.
    if (current != null) {
      await commitMutation(api.setWorkbenchLayout(current, stored));
    }
    const desk = await api.getWorkbench(next);
    if (n === seq.current) {
      clearTimeout(timer.current);
      // Changed while the next desk was read: the save that change set off was just cleared.
      const latest = serialize(layoutRef.current);
      if (current != null && latest !== stored) {
        commitMutation(api.setWorkbenchLayout(current, latest)).catch(fail);
      }
      setLayout(parseDesk(desk.layout_json, undefined, layoutRef.current.askSeq));
      setChosen(next);
    }
  }
  const switchTo = (next: number) => {
    if (on && next !== active) {
      show(next, true).catch(fail);
    }
  };

  // The desk on screen was deleted (here, by an agent, or while the app was closed): the scratch desk takes its place.
  const gone = on && chosen != null && scratch != null && !known;
  const fallBack = useEffectEvent(() => {
    if (scratch) {
      show(scratch.id, false).catch(fail);
    }
  });
  useEffect(() => {
    if (gone) {
      fallBack();
    }
  }, [gone]);

  return { active: on ? active : null, switchTo };
}
