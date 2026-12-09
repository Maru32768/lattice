import { useEffect, useEffectEvent, useRef, useState } from "react";
import { useT } from "../i18n";
import type { Id } from "../layout/layout";
import { tabHandles } from "../shell/handles";
import { splitDisplayUrl } from "./webviewBounds";

/** https:// + host emphasized + the rest; a click (or `tabHandles.urlBar(tabId)?.focusAndSelect()`) edits it, with the whole URL selected. */
export function UrlBar({ tabId, url, onGo }: { tabId: Id; url: string; onGo: (input: string) => void }) {
  const t = useT();
  const [draft, setDraft] = useState<string | null>(null);
  const startEdit = useEffectEvent(() => setDraft(url));
  useEffect(
    () =>
      tabHandles.registerUrlBar(tabId, {
        focusAndSelect: () => startEdit(),
      }),
    [tabId],
  );
  const input = useRef<HTMLInputElement>(null);
  const editing = draft != null;
  useEffect(() => {
    if (editing) {
      input.current?.select();
    }
  }, [editing]);
  if (editing) {
    return (
      <input
        ref={input}
        className="url-pill"
        value={draft}
        autoFocus
        spellCheck={false}
        aria-label={t("browserView.urlPlaceholder")}
        onChange={(e) => setDraft(e.target.value)}
        onBlur={() => setDraft(null)}
        onKeyDown={(e) => {
          if (e.nativeEvent.isComposing || (e.key !== "Enter" && e.key !== "Escape")) {
            return;
          }
          e.preventDefault();
          if (e.key === "Enter") {
            onGo(draft);
          }
          setDraft(null);
        }}
      />
    );
  }
  const parts = splitDisplayUrl(url);
  return (
    <button type="button" className="url-pill" title={url} onClick={() => setDraft(url)}>
      <span className="vh">{t("browserView.urlLabel")}</span>
      {parts ? (
        <>
          {parts.scheme}
          <b>{parts.host}</b>
          {parts.rest}
        </>
      ) : (
        url
      )}
    </button>
  );
}
