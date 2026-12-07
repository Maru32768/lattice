import { useState } from "react";
import type { PadSave, WorkbenchRow } from "../api";
import { Icon } from "../ui/Icon";
import { useT } from "../i18n";

/** A pad being written: its text, and the revision of the stored pad it was written from. */
interface Draft {
  body: string;
  base: number;
}
// Per desk of this window, until the app restarts: the unpinned drawer closing unmounts the header, not the writing.
const drafts = new Map<number, Draft>();

/** Above a workbench's list: what the desk is for, and its pad to read and write in place. */
export function DeskHeader({
  desk,
  onDescribe,
  onSavePad,
}: {
  desk: WorkbenchRow;
  onDescribe: () => void;
  /** Saves `body` over the pad at `revision`; a newer pad stays, and comes back in `desk`. */
  onSavePad: (body: string, revision: number) => Promise<PadSave>;
}) {
  const t = useT();
  /** The pad being written; null while it is closed. */
  const [draft, setDraftState] = useState<Draft | null>(drafts.get(desk.id) ?? null);
  const [error, setError] = useState<string | null>(null);
  const setDraft = (d: Draft | null) => {
    if (d) {
      drafts.set(desk.id, d);
    } else {
      drafts.delete(desk.id);
    }
    setDraftState(d);
  };
  // Saved elsewhere since it was opened: nothing saves over that until the user picks which to keep.
  const newer = draft != null && desk.pad_revision > draft.base;
  const save = (d: Draft) =>
    onSavePad(d.body, d.base).then(
      (saved) => {
        setError(null);
        const now = drafts.get(desk.id);
        if (saved.kind === "saved" && now) {
          // What was typed while it saved stays open, written from the pad this save left.
          setDraft(now.body === d.body ? null : { ...now, base: saved.revision });
        }
      },
      (e: unknown) => setError(t.msg(e)),
    );
  return (
    <div className="desk-h" role="group" aria-label={t("deskHeader.label", { name: desk.is_scratch ? t("drawer.scratch") : desk.name })}>
      <div className="desk-row">
        <span className={`desk-desc${desk.description ? "" : " muted"}`} title={desk.description ?? undefined}>
          {desk.description ?? t("deskHeader.noDescription")}
        </span>
        {/* shortcut: the scratch desk's description is edited nowhere yet (Organize lists the named desks); add it with the desk switching of Phase 3. */}
        {!desk.is_scratch && (
          <button className="link" onClick={onDescribe}>
            {t("nav.editDescription")}
          </button>
        )}
        <button
          className={`tb${draft != null ? " on" : ""}`}
          onClick={() => setDraft(draft == null ? { body: desk.pad_body, base: desk.pad_revision } : null)}
          aria-expanded={draft != null}
        >
          <Icon name="note" size="sm" />
          {t("deskHeader.pad")}
        </button>
      </div>
      {draft != null && (
        <div className="desk-pad">
          {newer && (
            <div className="note warn col" role="alert">
              <span>{t("deskHeader.newer")}</span>
              <div className="btn-row">
                <button className="btn sm" onClick={() => void save({ ...draft, base: desk.pad_revision })}>
                  {t("deskHeader.keepMine")}
                </button>
                <button className="btn sm" onClick={() => setDraft({ body: desk.pad_body, base: desk.pad_revision })}>
                  {t("deskHeader.loadSaved")}
                </button>
              </div>
            </div>
          )}
          <textarea
            className="input"
            value={draft.body}
            onChange={(e) => setDraft({ ...draft, body: e.target.value })}
            aria-label={t("deskHeader.pad")}
            rows={6}
          />
          {error && (
            <p className="err" role="alert">
              {error}
            </p>
          )}
          <div className="desk-pad-tools">
            <button className="btn sm" onClick={() => void save(draft)} disabled={newer || draft.body === desk.pad_body}>
              {t("common.save")}
            </button>
            <button className="btn sm ghost" onClick={() => setDraft(null)}>
              {t("common.cancel")}
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
