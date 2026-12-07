import { useState } from "react";
import type { WorkbenchRow } from "../api";
import { Icon } from "../ui/Icon";
import { useT } from "../i18n";

/** Above a workbench's list: what the desk is for, and its pad to read and write in place. */
export function DeskHeader({ desk, onDescribe, onSavePad }: { desk: WorkbenchRow; onDescribe: () => void; onSavePad: (body: string) => Promise<void> }) {
  const t = useT();
  /** The pad being written; null while it is closed. */
  const [draft, setDraft] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const save = (body: string) =>
    onSavePad(body).then(
      () => {
        setDraft(null);
        setError(null);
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
        <button className={`tb${draft != null ? " on" : ""}`} onClick={() => setDraft((d) => (d == null ? desk.pad_body : null))} aria-expanded={draft != null}>
          <Icon name="note" size="sm" />
          {t("deskHeader.pad")}
        </button>
      </div>
      {draft != null && (
        <div className="desk-pad">
          <textarea className="input" value={draft} onChange={(e) => setDraft(e.target.value)} aria-label={t("deskHeader.pad")} rows={6} />
          {error && (
            <p className="err" role="alert">
              {error}
            </p>
          )}
          <div className="desk-pad-tools">
            <button className="btn sm" onClick={() => void save(draft)} disabled={draft === desk.pad_body}>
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
