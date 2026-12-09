import type { PadSave, WorkbenchRow } from "../api";
import { Icon } from "../ui/Icon";
import { useT } from "../i18n";
import { isNewer, savePad, setDraft, storedPad, usePad, type Draft } from "../workbench/padStore";

/** Above a workbench's list: what the desk is for, switching to it, and its pad to read and write in place. */
export function DeskHeader({
  desk,
  active,
  onDescribe,
  onSwitch,
  onOpenPad,
  onSavePad,
}: {
  desk: WorkbenchRow;
  /** The main window's workbench is this one. */
  active: boolean;
  onDescribe: () => void;
  /** Absent outside the main window, which alone switches workbenches. */
  onSwitch?: () => void;
  onOpenPad: () => void;
  /** Saves `body` over the pad at `revision`; a newer pad stays, and comes back in `desk`. */
  onSavePad: (body: string, revision: number) => Promise<PadSave>;
}) {
  const t = useT();
  const state = usePad(desk.id);
  const { draft, error } = state;
  const pad = storedPad(desk, state);
  const newer = isNewer(desk, state);
  const save = (d: Draft) => void savePad(desk.id, d, onSavePad);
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
        {onSwitch &&
          (active ? (
            <span className="desk-on">{t("workbench.active")}</span>
          ) : (
            <button className="btn sm" onClick={onSwitch}>
              {t("workbench.switchHere")}
            </button>
          ))}
        <button
          className="tb"
          data-active={draft != null ? "true" : undefined}
          onClick={() => setDraft(desk.id, draft == null ? { body: pad.body, base: pad.revision } : null)}
          aria-expanded={draft != null}
        >
          <Icon name="note" size="sm" />
          {t("deskHeader.pad")}
        </button>
        <button className="ib sm" onClick={onOpenPad} aria-label={t("workbench.openPad")} title={t("workbench.openPad")}>
          <Icon name="page" size="sm" />
        </button>
      </div>
      {draft != null && (
        <div className="desk-pad">
          {newer && (
            <div className="note warn col" role="alert">
              <span>{t("deskHeader.newer")}</span>
              <div className="btn-row">
                <button className="btn sm" onClick={() => save({ ...draft, base: pad.revision })}>
                  {t("deskHeader.keepMine")}
                </button>
                <button className="btn sm" onClick={() => setDraft(desk.id, { body: pad.body, base: pad.revision })}>
                  {t("deskHeader.loadSaved")}
                </button>
              </div>
            </div>
          )}
          <textarea
            className="input"
            value={draft.body}
            onChange={(e) => setDraft(desk.id, { ...draft, body: e.target.value })}
            aria-label={t("deskHeader.pad")}
            rows={6}
          />
          {error != null && (
            <p className="err" role="alert">
              {t.msg(error)}
            </p>
          )}
          <div className="desk-pad-tools">
            <button className="btn sm" onClick={() => save(draft)} disabled={newer || draft.body === pad.body}>
              {t("common.save")}
            </button>
            <button className="btn sm ghost" onClick={() => setDraft(desk.id, null)}>
              {t("common.cancel")}
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
