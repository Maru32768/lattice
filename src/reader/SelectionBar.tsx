import type { StickyKind, VocabCapture } from "../api";
import { useT } from "../i18n";
import { FloatingSurface } from "../ui/Floating";
import { ActionKey, Icon } from "../ui/Icon";
import { MAX_QUOTE, STICKY_KINDS, type Passage } from "./stickies";
import type { SelectionBarState } from "./selection";

export function SelectionBar({
  cap,
  onAsk,
  onCopyRef,
  onSaveWord,
}: {
  cap: SelectionBarState;
  onAsk: (kind: StickyKind, passage: Passage) => void;
  onCopyRef: (cap: SelectionBarState, ref: string) => void;
  onSaveWord: (cap: SelectionBarState & { capture: VocabCapture }) => void;
}) {
  const t = useT();
  const { passage, capture, agentRef } = cap;
  // Characters as the backend counts them, not UTF-16 units.
  const passageTooLong = !!passage && Array.from(passage.quote).length > MAX_QUOTE;
  return (
    <FloatingSurface
      className="vw-cap"
      measureKey={`${cap.x},${cap.y}`}
      style={{ left: cap.x, top: cap.y }}
      role={cap.status || cap.error ? "status" : undefined}
    >
      {cap.status ? (
        <span className="msg">{cap.status}</span>
      ) : cap.error ? (
        <span className="msg error-text">{t.msg(cap.error)}</span>
      ) : (
        <>
          {passage &&
            STICKY_KINDS.map((kind) => (
              <button
                key={kind}
                className="btn sm"
                disabled={passageTooLong}
                title={passageTooLong ? t("be.stickies.badQuote", { max: MAX_QUOTE }) : undefined}
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => onAsk(kind, passage)}
              >
                {t(`stickies.${kind}`)}
              </button>
            ))}
          {agentRef && (
            // An icon, not a label: the bar is kept in the window for a width of 380px, which the asks and 単語を登録 fill.
            <button
              className="btn sm"
              aria-label={t("articleMenu.copyRef")}
              title={t("articleMenu.copyRef")}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => onCopyRef(cap, agentRef)}
            >
              <Icon name="copy" size="sm" />
            </button>
          )}
          {capture && (
            <button className="btn sm pri" onMouseDown={(e) => e.preventDefault()} onClick={() => onSaveWord({ ...cap, capture })}>
              {t("vocab.save")}
              <ActionKey id="saveWord" />
            </button>
          )}
        </>
      )}
    </FloatingSurface>
  );
}
