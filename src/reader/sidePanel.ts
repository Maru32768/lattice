import { useEffect, useState } from "react";

// The Reader unmounts when another screen (処理状況, 設定, …) or tab is shown; the open panels outlive it here,
// by article id, until the app restarts.
const openPanels = new Map<number, SidePanel>();

/** The panels beside an article; one at a time, so the article keeps its width. */
export type SidePanel = "note";

/** Which panel (メモ) is open beside the article, remembered across Reader remounts. */
export function useSidePanel(id: number) {
  const [open, setOpen] = useState<SidePanel | null>(() => openPanels.get(id) ?? null);
  useEffect(() => {
    if (open) {
      openPanels.set(id, open);
    } else {
      openPanels.delete(id);
    }
  }, [id, open]);
  const toggle = (p: SidePanel) => setOpen((o) => (o === p ? null : p));
  return [open, toggle, () => setOpen(null)] as const;
}
