import { Suspense, useEffect, useEffectEvent, useRef, useState } from "react";
import { listen } from "@tauri-apps/api/event";
import { api, type ChatMessage, type ChatThread, type Citation } from "../api";
import { newKey, type PendingChat } from "../layout/layout";
import { toChoice, toEntry } from "../settings/providers";
import { OPEN_ALL, type OpenDoc, openKey, scopeOf, scopeSections, splitCitations, withQuote } from "./chat";
import { ScopePicker } from "./ScopePicker";
import { type Choice, ModelMenu } from "./ModelMenu";
import type { FilterGroup } from "../library/scopes";
import { Menu } from "../ui/Popover";
import { ConfirmDialog } from "../ui/ConfirmDialog";
import { Icon } from "../ui/Icon";
import { VimEditor, VimMode, useVimEnabled } from "../vim/vim";
import { plainEnterSends, sendsOn, useSendKey } from "./sendKey";
import { onMiddle } from "../lib/middle";
import { useLatest } from "../lib/useLatest";
import { useT, type PlainKey } from "../i18n";

const MODE_LABEL = { full: "chatPane.modeFull", retrieval: "chatPane.modeRetrieval", none: null } as const satisfies Record<string, PlainKey | null>;

/** `newTab`: Ctrl / middle click. */
type OnCite = (c: Citation, newTab: boolean) => void;

/** Click props for a citation: Ctrl / middle click opens it in a new tab, as in the list. */
const citeClick = (c: Citation, onCite: OnCite) => ({
  onClick: (e: React.MouseEvent) => onCite(c, e.ctrlKey || e.metaKey),
  ...onMiddle(() => onCite(c, true)),
});

function Cite({ c, onCite }: { c: Citation; onCite: OnCite }) {
  const t = useT();
  const where = `${c.title}${c.heading ? ` › ${c.heading}` : ""}`;
  return (
    <button className="cite" {...citeClick(c, onCite)} title={where} aria-label={t("chatPane.cite", { n: c.n, where })}>
      {c.n}
    </button>
  );
}

// The answer is model output over untrusted pages: rendered as text nodes only, never as HTML.
function Answer({ m, onCite }: { m: ChatMessage; onCite: OnCite }) {
  const t = useT();
  const byN = new Map(m.citations.map((c) => [c.n, c]));
  return (
    <div className="answer">
      {/* Mode "none": no sources in scope, and the answer is the backend's coded message. */}
      <p>
        {splitCitations(m.mode === "none" ? t.msg(m.answer) : m.answer, new Set(byN.keys())).map((p, i) =>
          typeof p === "string" ? p : <Cite key={i} c={byN.get(p.n)!} onCite={onCite} />,
        )}
      </p>
      {m.citations.length > 0 && (
        <ol className="sources">
          {m.citations.map((c) => (
            <li key={c.n}>
              <Cite c={c} onCite={onCite} />
              <button className="source" {...citeClick(c, onCite)}>
                <span className="source-title">
                  {c.title}
                  {c.heading && ` › ${c.heading}`}
                </span>
                <span className="source-text">{c.text}</span>
              </button>
            </li>
          ))}
        </ol>
      )}
      <div className="answer-meta">
        {m.model && <span>{m.model}</span>}
        {MODE_LABEL[m.mode] && <span>{t(MODE_LABEL[m.mode]!)}</span>}
        {m.citations.length > 0 && <span>{t("chatPane.citations", { length: m.citations.length })}</span>}
      </div>
    </div>
  );
}

/** What a conversation tab had when it went out of view: another tab taking its place unmounts the pane, and it carries on from here. */
interface Kept {
  threadId: number | null;
  choice: Choice;
  scopeKey: string;
  picked: boolean;
  question: string;
  pending: string | null;
  sendId: string | null;
  unsent: string | null;
  error: string | null;
  requestSeq: number | undefined;
}
/** Cross-window completion notice for an in-flight `chat_ask` call whose tab moved to another window. */
interface ChatSettled {
  sendId: string;
  threadId?: number;
  message?: ChatMessage;
  error?: string;
}
// Per tab of this window, until the app restarts; a tab moved to another window starts there from its thread, draft, and pending send.
const keptByTab = new Map<number, Kept>();
/** Send ids initiated by this window: handled directly by `ask()`, so `chat-settled` events never double-settle them. */
const ownedSendIds = new Set<string>();
/** The mounted pane of each tab, taking what an answer that came back while it was out of view left in its `kept`. */
const resyncs = new Map<number, () => void>();

/** The unsent input of conversation tab `tab`, for the tab to take to another window. */
export const draftOf = (tab: number) => keptByTab.get(tab)?.question;

/** The in-flight question of conversation tab `tab`, for the tab to take to another window. */
export function pendingOf(tab: number): PendingChat | undefined {
  const k = keptByTab.get(tab);
  return k?.pending && k.sendId ? { id: k.sendId, question: k.pending } : undefined;
}

/** Updates the tab's `kept` as soon as `q` settles so an unmount racing with React's commit cannot strand `pending`. */
function settle(tab: number, q: string, patch: Partial<Kept>, notify: boolean) {
  const kept = keptByTab.get(tab);
  if (kept?.pending !== q) {
    return;
  }
  keptByTab.set(tab, { ...kept, ...patch });
  if (notify) {
    resyncs.get(tab)?.();
  }
}

/** A conversation tab: chat over saved articles. `article` is the one last open in a Reader or Page tab of this window. */
export function ChatPane({
  tab,
  saved,
  onSaved,
  article,
  open,
  groups,
  loading,
  current,
  request,
  onCite,
}: {
  /** The tab's id: what it keeps while out of view. */
  tab: number;
  /** The tab's thread and scope as stored with the layout, and any draft or in-flight send brought from another window. */
  saved: { threadId: number | null; scopeKey?: string; draft?: string; pending?: PendingChat };
  /** The thread or the scope picked changed: stored with the tab. */
  onSaved: (s: { threadId: number | null; scopeKey?: string }) => void;
  article: { id: number; title: string } | null;
  /** The saved articles open in tabs, in this window and the document windows. */
  open: OpenDoc[];
  groups: FilterGroup[];
  /** The library's reads are still out: `groups` may lack some of its scopes. */
  loading: boolean;
  /** The list's current scope as a chat scope option (filterKey + label); null when it is 全記事. */
  current: { key: string; label: string } | null;
  /** A scope chosen from outside (Reader 質問, palette); `seq` re-applies the same key. `quote` goes into the input, for the user to ask about. */
  request: { key: string; seq: number; quote?: string } | null;
  onCite: OnCite;
}) {
  const t = useT();
  // One per tab: conversations side by side each have their own input to label, focus and leave.
  const inputId = `chat-q-${tab}`;
  const kept = keptByTab.get(tab);
  const [threads, setThreads] = useState<ChatThread[]>([]);
  const [threadId, setThreadId] = useState<number | null>(kept ? kept.threadId : saved.threadId);
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [choice, setChoice] = useState<Choice>(kept?.choice ?? null);
  /** The AI came from the menu, not with a conversation opened: a model ID box it shows takes the keyboard. */
  const [aiPicked, setAiPicked] = useState(false);
  // A scope left unpicked follows the article open now, as on a first opening.
  const [scopeKey, setScopeKey] = useState(kept?.picked ? kept.scopeKey : (request?.key ?? saved.scopeKey ?? (article ? "article" : "all")));
  const [picked, setPicked] = useState(kept ? kept.picked : request != null || saved.scopeKey != null);
  const [question, setQuestion] = useState(kept ? kept.question : request?.quote ? withQuote(saved.draft ?? "", request.quote) : (saved.draft ?? ""));
  const [pending, setPending] = useState<string | null>(kept ? kept.pending : (saved.pending?.question ?? null));
  const [sendId, setSendId] = useState<string | null>(kept ? kept.sendId : (saved.pending?.id ?? null));
  /** The question of a failed send that found a new draft in the input: the log keeps it to copy from. */
  const [unsent, setUnsent] = useState<string | null>(kept?.unsent ?? null);
  const [error, setError] = useState<string | null>(kept?.error ?? null);
  const [deleting, setDeleting] = useState(false);
  const vimOn = useVimEnabled();
  const sendKey = useSendKey();
  const [vimMode, setVimMode] = useState("INSERT");
  /** `seq` grows when the question is set from here: the Vim editor starts over on the new text, in insert mode. `focus`: it takes the keyboard. */
  const [editor, setEditor] = useState({ seq: 0, focus: request != null });
  const latestQuestion = useLatest(question);
  const log = useRef<HTMLDivElement>(null);
  /** False once the pane unmounted: a send still out then reports to `kept` and the pane mounted since. */
  const alive = useRef(true);

  const fail = (e: unknown) => setError(String(e));
  const loadThreads = () => api.chatThreads().then(setThreads).catch(fail);
  useEffect(() => {
    api
      .chatThreads()
      .then(setThreads)
      .catch((e: unknown) => setError(String(e)));
  }, []);
  useEffect(() => {
    log.current?.scrollTo({ top: log.current.scrollHeight });
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- new turns are drawn below: follow them
  }, [messages, pending]);
  // A request the unmounted pane already took is not taken again; one made since is.
  const [requestSeq, setRequestSeq] = useState(kept ? kept.requestSeq : request?.seq);
  useEffect(() => {
    keptByTab.set(tab, { threadId, choice, scopeKey, picked, question, pending, sendId, unsent, error, requestSeq });
  }, [tab, threadId, choice, scopeKey, picked, question, pending, sendId, unsent, error, requestSeq]);
  const onSavedEvent = useEffectEvent(onSaved);
  const savedScope = picked ? scopeKey : undefined;
  useEffect(() => {
    onSavedEvent({ threadId, scopeKey: savedScope });
  }, [threadId, savedScope]);
  if (request && request.seq !== requestSeq) {
    setRequestSeq(request.seq);
    setPicked(true);
    setScopeKey(request.key);
    if (request.quote) {
      setQuestion(withQuote(question, request.quote));
    }
    setEditor({ seq: editor.seq + (request.quote ? 1 : 0), focus: true });
  }
  useEffect(() => {
    if (requestSeq != null) {
      document.getElementById(inputId)?.focus();
    }
  }, [inputId, requestSeq]);
  // The chat window learns the current article after it mounts: take it while the user has not picked a scope.
  const hasArticle = article != null;
  const [hadArticle, setHadArticle] = useState(hasArticle);
  if (hasArticle !== hadArticle) {
    setHadArticle(hasArticle);
    if (hasArticle && !picked && scopeKey === "all") {
      setScopeKey("article");
    }
  }
  // A picked article whose tab closed: the scope widens to what is still open.
  if (scopeKey.startsWith("open:") && !open.some((d) => openKey(d.id) === scopeKey)) {
    setScopeKey(open.length ? OPEN_ALL : "all");
  }

  /** Grows with each thread pick: a slower load for an earlier pick must not land under the later one. */
  const openSeq = useRef(0);
  async function showMessages(id: number | null) {
    const seq = ++openSeq.current;
    const ms =
      id == null
        ? []
        : await api.chatMessages(id).catch((e: unknown) => {
            fail(e);
            return [];
          });
    if (seq === openSeq.current) {
      setMessages(ms);
    }
  }
  const onSettled = useEffectEvent((ev: ChatSettled) => {
    if (!sendId || ev.sendId !== sendId || !pending || ownedSendIds.has(ev.sendId)) {
      return;
    }
    const q = pending;
    setPending(null);
    setSendId(null);
    if (ev.error) {
      setError(ev.error);
      if (latestQuestion.current.trim()) {
        setUnsent(q);
      } else {
        setQuestion(q);
        const inInput = document.activeElement?.id === inputId;
        setEditor((ed) => ({ seq: ed.seq + 1, focus: inInput }));
      }
      return;
    }
    if (ev.threadId != null) {
      setThreadId(ev.threadId);
    }
    if (ev.message) {
      const m = ev.message;
      setMessages((ms) => (ms.some((x) => x.id === m.id) ? ms : [...ms, m]));
    } else if (ev.threadId != null) {
      void showMessages(ev.threadId);
    }
    void loadThreads();
  });
  const onOrphanedPending = useEffectEvent((id: string) => {
    if (!sendId || sendId !== id || !pending || ownedSendIds.has(id)) {
      return;
    }
    const q = pending;
    setPending(null);
    setSendId(null);
    if (latestQuestion.current.trim()) {
      setUnsent(q);
    } else {
      setQuestion(q);
      const inInput = document.activeElement?.id === inputId;
      setEditor((ed) => ({ seq: ed.seq + 1, focus: inInput }));
    }
  });
  useEffect(() => {
    if (!sendId || ownedSendIds.has(sendId)) {
      return;
    }
    let active = true;
    const sub = listen<ChatSettled>("chat-settled", (e) => onSettled(e.payload));
    void api
      .chatAskStatus(sendId)
      .then((status) => {
        if (!active) {
          return;
        }
        if (status === null) {
          onOrphanedPending(sendId);
        } else if (status.state === "done") {
          onSettled({ sendId, threadId: status.threadId, message: status.message });
        } else if (status.state === "failed") {
          onSettled({ sendId, error: status.error });
        }
      })
      .catch(() => {});
    return () => {
      active = false;
      void sub.then((f) => f());
    };
  }, [sendId]);
  async function openThread(id: number | null) {
    setError(null);
    setUnsent(null);
    setThreadId(id);
    const llm = threads.find((t) => t.id === id)?.llm;
    setChoice(llm ? toChoice(llm) : null);
    setAiPicked(false);
    await showMessages(id);
  }
  const firstThread = useRef(threadId);
  const showMessagesEvent = useEffectEvent(showMessages);
  const loadThreadsEvent = useEffectEvent(loadThreads);
  useEffect(() => {
    alive.current = true;
    void showMessagesEvent(firstThread.current);
    const resync = () => {
      const k = keptByTab.get(tab)!;
      setThreadId(k.threadId);
      setPending(k.pending);
      setSendId(k.sendId);
      setUnsent(k.unsent);
      setError(k.error);
      if (k.question !== latestQuestion.current) {
        setQuestion(k.question);
        setEditor((ed) => ({ seq: ed.seq + 1, focus: document.activeElement?.id === inputId }));
      }
      void showMessagesEvent(k.threadId);
      void loadThreadsEvent();
    };
    resyncs.set(tab, resync);
    return () => {
      alive.current = false;
      resyncs.delete(tab);
    };
  }, [inputId, latestQuestion, tab]);

  async function removeThread() {
    if (threadId == null) {
      return;
    }
    try {
      await api.chatDeleteThread(threadId);
      await Promise.all([openThread(null), loadThreads()]);
    } catch (e) {
      fail(e);
    }
  }

  const scope = () => scopeOf(scopeKey, article, open);

  async function ask(text: string) {
    const q = text.trim();
    const s = scope();
    if (!q || !s || pending) {
      return;
    }
    const id = newKey();
    ownedSendIds.add(id);
    setPending(q);
    setSendId(id);
    const prevKept = keptByTab.get(tab);
    keptByTab.set(tab, {
      threadId,
      choice,
      scopeKey,
      picked,
      question: "",
      pending: q,
      sendId: id,
      unsent: null,
      error: null,
      requestSeq: prevKept?.requestSeq ?? requestSeq,
    });
    setQuestion("");
    setEditor((e) => ({ seq: e.seq + 1, focus: true }));
    setError(null);
    setUnsent(null);
    const llm = choice && toEntry(choice);
    try {
      const m = await api.chatAsk(threadId, q, s, llm, id);
      settle(tab, q, { threadId: m.thread_id, pending: null, sendId: null }, !alive.current);
      if (!alive.current) {
        ownedSendIds.delete(id);
        return;
      }
      setThreadId(m.thread_id);
      setMessages((ms) => (ms.some((x) => x.id === m.id) ? ms : [...ms, m]));
      void loadThreads();
    } catch (e) {
      const hasDraft = (alive.current ? latestQuestion.current : (keptByTab.get(tab)?.question ?? "")).trim().length > 0;
      const errText = String(e);
      settle(tab, q, { error: errText, pending: null, sendId: null, ...(hasDraft ? { unsent: q } : { question: q }) }, !alive.current);
      if (!alive.current) {
        ownedSendIds.delete(id);
        return;
      }
      fail(e);
      if (latestQuestion.current.trim()) {
        setUnsent(q);
      } else {
        setQuestion(q);
        // The failure can come long after the send, with the keyboard gone elsewhere.
        const inInput = document.activeElement?.id === inputId;
        setEditor((ed) => ({ seq: ed.seq + 1, focus: inInput }));
      }
    }
    ownedSendIds.delete(id);
    setPending(null);
    setSendId(null);
  }

  const title = threads.find((t) => t.id === threadId)?.title ?? t("chatPane.newChat");
  const last = messages[messages.length - 1];
  const askHint = scopeKey === "article" || scopeKey.startsWith("open:") ? t("chatPane.askArticle") : t("chatPane.askSaved");
  return (
    <>
      <section className="chat" aria-label={t("common.chat")}>
        <header className="chat-h">
          <Menu
            className="thread-btn"
            menuClass="threads"
            label={t("chatPane.pickThread")}
            title={t("chatPane.saved")}
            trigger={
              <>
                <span className="thread-title">{title}</span>
                <Icon name="down" />
              </>
            }
            items={[
              { label: t("chatPane.newChat"), onSelect: () => void openThread(null), checked: threadId == null, disabled: !!pending },
              ...(threads.length ? [t("chatPane.savedGroup")] : []),
              ...threads.map((t) => ({ label: t.title, onSelect: () => void openThread(t.id), checked: t.id === threadId, disabled: !!pending })),
              "-",
              { label: t("chatPane.deleteThread"), onSelect: () => setDeleting(true), disabled: !!pending || threadId == null, danger: true },
            ]}
          />
          <span className="muted saved">{t("chatPane.savedCount", { length: threads.length })}</span>
          <button
            className="ib push"
            onClick={() => openThread(null)}
            disabled={!!pending || threadId == null}
            aria-label={t("chatPane.newChat")}
            title={t("chatPane.newChat")}
          >
            <Icon name="plus" />
          </button>
        </header>
        <div className="chat-scope">
          {t("chatPane.scope")}
          <ScopePicker
            value={scopeKey}
            sections={scopeSections(t, article, open, current, groups)}
            loading={loading}
            onChange={(key) => {
              setPicked(true);
              setScopeKey(key);
            }}
          />
          {last && MODE_LABEL[last.mode] && <span className="push">{t(MODE_LABEL[last.mode]!)}</span>}
        </div>
        <div className="chat-log" ref={log}>
          {messages.length === 0 && !pending && !unsent && <p className="muted chat-hint">{t("chatPane.intro")}</p>}
          {messages.map((m) => (
            <div key={m.id} className="turn">
              <p className="question">{m.question}</p>
              <Answer m={m} onCite={onCite} />
            </div>
          ))}
          {pending && (
            <div className="turn">
              <p className="question">{pending}</p>
              <p className="pending" role="status">
                <span className="dot" />
                {t("chatPane.answering")}
              </p>
            </div>
          )}
          {unsent && (
            <div className="turn">
              <p className="question">{unsent}</p>
            </div>
          )}
          {error && (
            <p className="error-text" role="alert">
              {t.msg(error)}
            </p>
          )}
        </div>
        <form
          className="chat-f"
          onSubmit={(e) => {
            e.preventDefault();
            void ask(question);
          }}
        >
          <label className="vh" htmlFor={inputId}>
            {t("chatPane.question")}
          </label>
          {vimOn ? (
            <Suspense fallback={<div className="vim-editor" />}>
              <VimEditor
                key={editor.seq}
                id={inputId}
                className="vim-editor"
                initial={question}
                label={t("chatPane.question")}
                placeholder={askHint}
                autoFocus={editor.focus}
                onChange={setQuestion}
                onWrite={(text) => void ask(text)}
                onQuit={() => document.getElementById(inputId)?.blur()}
                onMode={setVimMode}
                enterWrites={(text) => plainEnterSends(sendKey, text)}
              />
            </Suspense>
          ) : (
            <textarea
              id={inputId}
              value={question}
              onChange={(e) => setQuestion(e.target.value)}
              rows={3}
              placeholder={askHint}
              onKeyDown={(e) => {
                if (sendsOn(sendKey, question, e.nativeEvent)) {
                  e.preventDefault();
                  void ask(question);
                }
              }}
            />
          )}
          <div className="chat-f-row">
            {vimOn && <VimMode mode={vimMode} />}
            {choice?.custom && (
              <input
                // Mounted again for another provider, so its emptied box takes the keyboard as the first pick's did.
                key={choice.kind}
                className="input sm mono"
                value={choice.model}
                onChange={(e) => setChoice({ ...choice, model: e.target.value })}
                placeholder={t("modelSettings.modelId")}
                aria-label={t("chatPane.llmModelId")}
                spellCheck={false}
                autoFocus={aiPicked}
                // In the form, Enter would submit it and send the question; only the send key sends.
                onKeyDown={(e) => {
                  if (e.key === "Enter") {
                    e.preventDefault();
                  }
                }}
              />
            )}
            <span className="push" />
            <ModelMenu
              choice={choice}
              onChange={(c) => {
                setChoice(c);
                setAiPicked(true);
              }}
            />
            <button type="submit" className="btn sm pri" disabled={!question.trim() || !!pending || !scope()}>
              {pending ? t("chatPane.sending") : t("chatPane.send")}
            </button>
          </div>
        </form>
      </section>
      {deleting && (
        <ConfirmDialog
          title={t("chatPane.confirmDelete")}
          confirm={t("common.delete")}
          onConfirm={() => {
            setDeleting(false);
            void removeThread();
          }}
          onCancel={() => setDeleting(false)}
        >
          <p>{t("chatPane.deleteDesc")}</p>
        </ConfirmDialog>
      )}
    </>
  );
}
