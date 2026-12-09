import { useEffect, useEffectEvent, useRef, useState, useSyncExternalStore } from "react";
import type { ArticleRow, ChatMessage, ChatThread, GroupRow, MobileAnswer } from "../bindings";
import { useT } from "../i18n";
import { splitCitations } from "../lib/citations";
import { relTime } from "../lib/time";
import { ALL, chatScopeLabel } from "./chatScope";
import {
  answeredInChat,
  askInChat,
  currentChat,
  discardAsks,
  isChatAsk,
  loadMessages,
  loadThreads,
  localAsks,
  openChat,
  retryAsk,
  subscribeAnswers,
  subscribeOps,
  watchAsks,
} from "./client";
import { Icon } from "../ui/Icon";
import { Menu } from "./Menu";
import { Sheet } from "./Sheet";
import { AskForm, AskStatus } from "./Stickies";

// The answer is model output over untrusted pages: rendered as text only. A number opens the article it cites when the phone has it.
function Answer({ m, articles }: { m: ChatMessage; articles: ArticleRow[] }) {
  const t = useT();
  const byN = new Map(m.citations.map((c) => [c.n, c]));
  return (
    <p className="m-sticky-a">
      {/* Mode "none": nothing in scope, and the answer is the backend's coded message. */}
      {splitCitations(m.mode === "none" ? t.msg(m.answer) : m.answer, new Set(byN.keys())).map((p, i) => {
        const id = typeof p === "string" ? null : byN.get(p.n)!.article_id;
        return typeof p === "string" ? p : articles.some((a) => a.id === id) ? <a key={i} href={`#/a/${id}`}>{`[${p.n}]`}</a> : `[${p.n}]`;
      })}
    </p>
  );
}

const NONE: ChatMessage[] = [];

const fail = (e: unknown) => (e instanceof Error ? e.message : "");

/** N4 on the phone: a chat of the PC's, asked from here and answered there. */
export function ChatPage({ articles, groups, onBack }: { articles: ArticleRow[]; groups: GroupRow[]; onBack: (e: React.MouseEvent) => void }) {
  const t = useT();
  const chat = useSyncExternalStore(subscribeOps, currentChat);
  const asks = useSyncExternalStore(subscribeOps, localAsks);
  const waiting = asks.find(isChatAsk);
  const thread = chat?.thread ?? null;
  const [loaded, setLoaded] = useState<{ thread: number; messages: ChatMessage[]; error: string | null } | null>(null);
  const messages = loaded && loaded.thread === thread ? loaded.messages : NONE;
  const [list, setList] = useState<{ threads: ChatThread[] | null; error: string | null } | null>(null);
  /** Grows with each load: a slower answer for a thread left since must not land under the next. */
  const loads = useRef(0);

  const load = useEffectEvent((id: number) => {
    const seq = ++loads.current;
    loadMessages(id).then(
      (ms) => seq === loads.current && setLoaded({ thread: id, messages: ms, error: null }),
      (e: unknown) => seq === loads.current && setLoaded({ thread: id, messages: [], error: fail(e) }),
    );
  });
  useEffect(() => {
    if (thread != null) {
      load(thread);
    }
  }, [thread]);
  // Opened with no chat (the address typed in, another tab disconnected): the whole library's.
  useEffect(() => {
    if (!chat) {
      openChat({ thread: null, scope: ALL });
    }
  }, [chat]);

  const onAnswer = useEffectEvent((answer: MobileAnswer) => {
    if ("chat" in answer && answer.chat.thread_id === currentChat()?.thread) {
      const m = answer.chat;
      setLoaded((old) => ({
        thread: m.thread_id,
        messages: [...(old?.thread === m.thread_id ? old.messages.filter((x) => x.id !== m.id) : []), m],
        error: null,
      }));
    }
  });
  useEffect(() => {
    // Those asked before this page was closed.
    void watchAsks();
    return subscribeAnswers((_, answer) => onAnswer(answer));
  }, []);
  // A question the PC forgot (it restarted) may have been answered before: then its answer is in the thread.
  useEffect(() => {
    if (waiting && answeredInChat(messages, waiting)) {
      discardAsks((a) => a.id === waiting.id);
    }
  }, [waiting, messages]);

  const scope = chat?.scope ?? messages[messages.length - 1]?.scope ?? null;
  const showList = () => {
    setList({ threads: null, error: null });
    loadThreads().then(
      (threads) => setList((old) => old && { threads, error: null }),
      (e: unknown) => setList((old) => old && { threads: [], error: fail(e) }),
    );
  };
  const error = loaded?.thread === thread ? loaded.error : null;
  return (
    <>
      <header className="m-bar">
        <a className="m-icon m-back" href="#/" onClick={onBack} aria-label={t("mobile.back")}>
          <Icon name="left" />
        </a>
        <h1 className="m-chat-title">{scope ? chatScopeLabel(scope, articles, groups, t) : ""}</h1>
        <Menu
          items={[
            { label: t("chatPane.newChat"), onSelect: () => openChat({ thread: null, scope: scope ?? ALL }) },
            { label: t("chatPane.pickThread"), onSelect: showList },
          ]}
        />
      </header>
      <main className="m-chat">
        {error != null && (
          <p className="m-note" role="alert">
            {error ? t.msg(error) : t("mobile.loadFailed")}
          </p>
        )}
        {messages.length === 0 && !waiting && error == null && <p className="m-note">{t("mobile.chatIntro")}</p>}
        {messages.map((m) => (
          <section key={m.id} className="m-sticky">
            <p className="m-sticky-q">{m.question}</p>
            <Answer m={m} articles={articles} />
          </section>
        ))}
        {waiting && (
          <section className="m-sticky">
            <p className="m-sticky-q">{waiting.ask.question}</p>
            <AskStatus
              ask={waiting}
              lost={waiting.ask.type === "chat" ? t("mobile.chatLost") : undefined}
              onRetry={(id) => void retryAsk(id)}
              onDiscard={(id) => discardAsks((a) => a.id === id)}
            />
          </section>
        )}
        {/* Gone while a question waits, so what was sent is not left in it. */}
        {!waiting && (
          <AskForm
            label={t("chatPane.question")}
            placeholder={scope?.kind === "article" ? t("chatPane.askArticle") : t("chatPane.askSaved")}
            onSend={(q) => void askInChat(q.trim())}
          />
        )}
      </main>
      <Sheet open={list != null} onClose={() => setList(null)} title={t("chatPane.pickThread")}>
        {list?.error != null && (
          <p className="m-note" role="alert">
            {list.error ? t.msg(list.error) : t("mobile.loadFailed")}
          </p>
        )}
        {list && !list.threads && <p className="m-note">{t("mobile.loading")}</p>}
        {list?.threads?.length === 0 && !list.error && <p className="m-note">{t("mobile.noChats")}</p>}
        <ul className="m-threads">
          {list?.threads?.map((th) => (
            <li key={th.id}>
              <button
                aria-current={th.id === thread ? "true" : undefined}
                onClick={() => {
                  if (th.id !== thread) {
                    openChat({ thread: th.id, scope: null });
                  }
                  setList(null);
                }}
              >
                <span>{th.title}</span>
                <span className="m-note">{relTime(th.updated_at, t)}</span>
              </button>
            </li>
          ))}
        </ul>
      </Sheet>
    </>
  );
}
