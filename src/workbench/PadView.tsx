import { Suspense, useState } from "react";
import type { PadSave, WorkbenchRow } from "../api";
import { useT } from "../i18n";
import { VimEditor, VimMode, useVimEnabled } from "../vim/vim";
import { isNewer, savePad, setDraft, storedPad, usePad } from "./padStore";

/** A workbench's pad in a tab of its own: the same writing as the drawer's header shows, with room to write. */
export function PadView({
  desk,
  loaded,
  onSavePad,
  onClose,
}: {
  /** Gone when the workbench was deleted. */
  desk: WorkbenchRow | undefined;
  /** False while workbenches are loading or failed to load, so a missing row does not read as deleted. */
  loaded: boolean;
  onSavePad: (desk: WorkbenchRow, body: string, revision: number) => Promise<PadSave>;
  /** Vim's `:q`. */
  onClose: () => void;
}) {
  const t = useT();
  const vimOn = useVimEnabled();
  const [vimMode, setVimMode] = useState("NORMAL");
  const state = usePad(desk?.id ?? -1);
  // The stored revision the Vim editor last took from outside: it keeps its own text, so a pad saved elsewhere while
  // nothing is written here makes it anew, but a save of this window's does not (that would lose the cursor).
  const [outside, setOutside] = useState(desk?.pad_revision ?? 0);
  if (!desk) {
    return loaded ? <p className="doc-empty muted">{t("padView.gone")}</p> : null;
  }
  const { draft, error } = state;
  const pad = storedPad(desk, state);
  if (!draft && pad.revision !== outside && state.saved?.revision !== pad.revision) {
    setOutside(pad.revision);
  }
  const newer = isNewer(desk, state);
  const text = draft?.body ?? pad.body;
  const changed = draft != null && draft.body !== pad.body;
  const type = (body: string, typed = false) => setDraft(desk.id, { body, base: draft?.base ?? pad.revision }, typed);
  const send = (body: string, revision: number) => onSavePad(desk, body, revision);
  const save = () => {
    if (draft && changed && !newer) {
      void savePad(desk.id, draft, send);
    }
  };
  const name = desk.is_scratch ? t("drawer.scratch") : desk.name;
  return (
    <div className="pad-view">
      <div className="pad-tools">
        <strong className="grow">{t("padView.title", { name })}</strong>
        <span className="muted" role="status">
          {changed ? t("padView.unsaved") : ""}
        </span>
        {vimOn && <VimMode mode={vimMode} />}
        <button className="btn sm" onClick={save} disabled={!changed || newer}>
          {t("common.save")}
        </button>
      </div>
      {newer && draft && (
        <div className="note warn col" role="alert">
          <span>{t("deskHeader.newer")}</span>
          <div className="btn-row">
            <button className="btn sm" onClick={() => void savePad(desk.id, { ...draft, base: pad.revision }, send)}>
              {t("deskHeader.keepMine")}
            </button>
            <button className="btn sm" onClick={() => setDraft(desk.id, { body: pad.body, base: pad.revision })}>
              {t("deskHeader.loadSaved")}
            </button>
          </div>
        </div>
      )}
      {vimOn ? (
        <Suspense fallback={<div className="pad-text vim-editor" />}>
          <VimEditor
            key={`${desk.id}:${state.epoch}:${outside}`}
            className="pad-text vim-editor"
            initial={text}
            label={t("deskHeader.pad")}
            placeholder={t("padView.placeholder")}
            onChange={(body) => type(body, true)}
            onWrite={save}
            onQuit={onClose}
            onMode={setVimMode}
          />
        </Suspense>
      ) : (
        <textarea
          className="input pad-text"
          value={text}
          spellCheck={false}
          placeholder={t("padView.placeholder")}
          aria-label={t("deskHeader.pad")}
          onChange={(e) => type(e.target.value)}
        />
      )}
      {error != null && (
        <p className="err" role="alert">
          {t.msg(error)}
        </p>
      )}
    </div>
  );
}
