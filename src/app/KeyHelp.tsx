import { useRef } from "react";
import { IconButton } from "../ui/Button";
import { Dialog } from "../ui/Dialog";
import { Icon, Kbd } from "../ui/Icon";
import { useT } from "../i18n";
import { useBindings } from "../lib/keys";
import { ACTION_GROUPS, actionLabel, keyLabel, keyOf } from "../lib/keymap";
import { scrollDoc, type DocScroll } from "../docnav/scroll";

const SCROLLS: DocScroll[] = ["scrollDown", "scrollUp", "halfDown", "halfUp", "pageDown", "pageUp"];

/** Every binding, by what it is for, as Settings › Shortcuts has them. */
export function KeyHelp({ onClose }: { onClose: () => void }) {
  const t = useT();
  const bindings = useBindings();
  const body = useRef<HTMLDivElement>(null);
  const close = useRef<HTMLButtonElement>(null);

  function keys(e: React.KeyboardEvent) {
    const k = keyOf(e.nativeEvent);
    if (k && bindings.keyHelp.includes(k)) {
      e.preventDefault();
      e.stopPropagation();
      onClose();
      return;
    }
    if (e.key === "Tab") {
      e.preventDefault();
      (document.activeElement === close.current ? body.current : close.current)?.focus();
      return;
    }
    // The document's scroll keys, one key each: a chord such as gg would need the key machine for one dialog.
    const move = k ? SCROLLS.find((id) => bindings[id].includes(k)) : undefined;
    if (move && body.current && e.target !== close.current) {
      e.preventDefault();
      e.stopPropagation();
      scrollDoc(body.current, move, 1);
    }
  }

  return (
    <Dialog label={t("keys.keyHelp")} onClose={onClose} className="key-help" initialFocusRef={body} onKeyDown={keys}>
      <div className="key-help-head">
        <h2>{t("keys.keyHelp")}</h2>
        <IconButton ref={close} label={t("common.close")} onClick={onClose}>
          <Icon name="x" />
        </IconButton>
      </div>
      <div className="pal-list" ref={body} tabIndex={-1}>
        {ACTION_GROUPS.map((g) => ({ ...g, actions: g.actions.filter((a) => bindings[a.id].length > 0) }))
          .filter((g) => g.actions.length > 0)
          .map((g) => (
            <section key={g.id}>
              <h3 className="gh">{t(g.title)}</h3>
              {g.actions.map((a) => (
                <div className="it" key={a.id}>
                  <span className="it-l">{actionLabel(t, a.id)}</span>
                  {a.scope && <span className="s">{t(`keys.scope.${a.scope}`)}</span>}
                  <span className="r">
                    {bindings[a.id].map((k) => (
                      <Kbd key={k}>{keyLabel(k)}</Kbd>
                    ))}
                  </span>
                </div>
              ))}
            </section>
          ))}
      </div>
    </Dialog>
  );
}
