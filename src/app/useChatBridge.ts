import { useEffect, useEffectEvent, useRef, useState } from "react";
import { emit, listen } from "@tauri-apps/api/event";
import { mergeDocs, type OpenDoc } from "../chat/chat";
import { HOST, IS_MAIN } from "./host";
import { toMain } from "./windows";

/** Runs `send` when `value` differs in content from what it last sent. */
function useSendOnChange<V>(value: V, send: (v: V) => void) {
  const sent = useRef<string | null>(null);
  const onSend = useEffectEvent(send);
  // Only when the value is a new object: stringifying every open doc on each App render added up.
  useEffect(() => {
    const key = JSON.stringify(value);
    if (key === sent.current) {
      return;
    }
    sent.current = key;
    onSend(value);
  }, [value]);
}

/**
 * The open documents of every window, for the conversations' 開いている記事: each document window reports its own to
 * main, which announces them all with its own (`open-docs`). `own`: this window's.
 */
export function useChatBridge(own: OpenDoc[]) {
  const [mainOpen, setMainOpen] = useState<OpenDoc[]>([]);
  const [docWindowsOpen, setDocWindowsOpen] = useState<Record<string, OpenDoc[]>>({});

  const docs = IS_MAIN ? mergeDocs([own, ...Object.values(docWindowsOpen)]) : mergeDocs([own, mainOpen]);
  useSendOnChange(own, (d) => {
    if (HOST.kind === "doc") {
      void toMain({ kind: "openDocs", label: HOST.label, docs: d });
    }
  });
  useSendOnChange(docs, (d) => {
    if (IS_MAIN) {
      void emit("open-docs", d);
    }
  });

  // react-doctor-disable-next-line react-doctor/effect-needs-cleanup -- `listen` resolves to the unlisten, which the cleanup calls
  useEffect(() => {
    if (IS_MAIN) {
      return;
    }
    const sub = listen<OpenDoc[]>("open-docs", (e) => setMainOpen(e.payload));
    void toMain({ kind: "docsWanted" });
    return () => void sub.then((f) => f());
  }, []);

  /** A document window asked for them (it just started). */
  const resend = () => void emit("open-docs", docs);
  /** A document window reported its open documents. */
  const docWindowOpen = (label: string, d: OpenDoc[]) => setDocWindowsOpen((m) => ({ ...m, [label]: d }));

  return { docs, resend, docWindowOpen };
}
