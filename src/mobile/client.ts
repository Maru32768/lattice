// The phone page's side of the API (design-review §32) and what it remembers on the device.
import type {
  ArticleDoc,
  ArticleRow,
  ChatMessage,
  ChatScope,
  ChatThread,
  MobileAnswer,
  MobileAsk,
  MobileAskKind,
  MobileAskState,
  MobileIcons,
  MobileIndex,
  MobileOp,
  MobileOpKind,
  Sticky,
} from "../bindings";
import type { LanguageMode } from "../reader/mixed.ts";

/** The documents this page can read. `mobile::FORMAT`: a page and its documents can differ for a while, across an update. */
const FORMAT = 2;
const TOKEN = "lattice.mobile.token";
const LIBRARY = "lattice.mobile.library";
const LANGUAGE = "lattice.mobile.language";
const PAGED = "lattice.mobile.paged";
const SMART = "lattice.mobile.smartMix";
const OPS = "lattice.mobile.ops";
const ASKS = "lattice.mobile.asks";
const CHAT = "lattice.mobile.chat";
const LIVE = "lattice.mobile.live";
const ORIGIN_AI = "lattice.mobile.originAi";
const DOCS = "lattice-docs";
/** Articles kept for reading without a connection, newest first. */
const KEEP_DOCS = 200;
/** A PC that is off must not hold up the snapshot: this long, then the snapshot. */
const PROBE_MS = 2500;
/** An answer from the PC is good for this long. */
const LIVE_ANSWER_MS = 30_000;
/** A PC that went to sleep never answers; a long list on a slow connection still gets through. */
const TIMEOUT_MS = 30_000;
/** On a poor connection the saved copy shows after this. */
const SAVED_AFTER_MS = 3000;
/**
 * An operation no list has shown after this is given up on, sent or not. Well under the 90 days the PC
 * remembers what it applied (`KEEP_APPLIED_SECS`): sent any later, one could undo what changed since.
 */
const KEEP_OPS_MS = 60 * 24 * 60 * 60 * 1000;

/** Blocked storage (a private window) must not break the page: it asks for the QR code again instead. */
function read(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

function write(key: string, value: string) {
  try {
    localStorage.setItem(key, value);
  } catch {
    // Forgotten at the next start.
  }
}

function forget(key: string) {
  try {
    localStorage.removeItem(key);
  } catch {
    // Nothing was stored, then.
  }
}

/** Only in a secure context: the local network's plain HTTP page has no caches, and does without. */
const docs = () => (typeof caches !== "undefined" ? caches.open(DOCS) : null);
const dropDocs = () => (typeof caches !== "undefined" ? caches.delete(DOCS) : Promise.resolve(false));

/** The `t=` and `l=` (the library's id) of an address fragment such as `#t=abc&l=def`. */
export function fragmentOf(fragment: string): { token: string; library: string | null } | null {
  const params = new URLSearchParams(fragment.replace(/^#/, ""));
  const token = params.get("t");
  return token ? { token, library: params.get("l") } : null;
}

/** The fragment of a pasted link, or of a bare `#t=…`. */
function hashOf(text: string): string {
  try {
    return new URL(text.trim(), location.href).hash;
  } catch {
    return "";
  }
}

/**
 * Takes the token from the address the QR code opened and removes it, so it stays out of history and screenshots, or
 * from a link pasted in. Says whether there was one, and whether it is of another library than before.
 */
export function adoptToken(pasted?: string): "same library" | "other library" | null {
  const found = fragmentOf(pasted === undefined ? location.hash : hashOf(pasted));
  // A link without l= (an older QR code) stores "": the same link again is of the same library.
  const other = found != null && (found.library ?? "") !== (read(LIBRARY) ?? "");
  if (found) {
    write(TOKEN, found.token);
    // Article ids mean something else in another library, so nothing kept from one may reach the other. A new token of the same library keeps it all.
    if (other) {
      session += 1;
      updateOps(() => []);
      updateAsks(() => []);
      setChat(null);
      void dropDocs();
      forget(LIVE);
      forget(ORIGIN_AI);
      live = null;
      originServesAi = null;
      liveAnswers = false;
      liveAskedAt = 0;
      write(LIBRARY, found.library ?? "");
    }
    if (pasted === undefined) {
      history.replaceState(null, "", location.pathname + location.search);
    }
  }
  return found ? (other ? "other library" : "same library") : null;
}

export const hasToken = () => read(TOKEN) != null;

/** The server turned the token down. It stays stored: this may be another server on the port, or a tunnel's own login. A new QR code replaces it. */
export class Unauthorized extends Error {}

/** A document of a format this page cannot read: one of the two is about to be replaced by the other's version. */
export class FormatMismatch extends Error {}

const authorization = () => ({ Authorization: `Bearer ${read(TOKEN) ?? ""}` });

function isOtherOrigin(url: string | null): boolean {
  if (url == null || typeof location === "undefined") {
    return false;
  }
  try {
    return new URL(url).origin !== location.origin;
  } catch {
    return false;
  }
}

/**
 * The PC's own address, as the list last said, and whether it answered the last time it was asked. A page
 * on the Worker then reads from the PC, which is up to date, and falls back on the snapshot whenever it does not answer.
 */
let live: string | null = (() => {
  const stored = read(LIVE);
  if (stored != null && !isOtherOrigin(stored)) {
    forget(LIVE);
    return null;
  }
  return stored;
})();
/** Bumped on library switch or disconnect so in-flight probes and sends cannot cross libraries. */
let session = 0;
/**
 * Whether this page's own origin serves AI (`true` = direct PC, `false` = snapshot Worker / AI off, `null` = not yet observed).
 * Persisted so a reload served by a reachable tunnel remembers whether its own origin can take over if the tunnel drops.
 */
let originServesAi: boolean | null = (() => {
  const stored = read(ORIGIN_AI);
  return stored === "1" ? true : stored === "0" ? false : null;
})();
let liveAnswers = false;
let liveAskedAt = 0;

function setOriginServesAi(serves: boolean) {
  originServesAi = serves;
  write(ORIGIN_AI, serves ? "1" : "0");
}

async function askLive() {
  const s = session;
  const target = live;
  const headers = authorization();
  liveAskedAt = Date.now();
  const ok =
    target != null &&
    isOtherOrigin(target) &&
    (await fetch(`${target}/api/ping`, { headers, signal: AbortSignal.timeout(PROBE_MS) }).then(
      (r) => r.ok,
      () => false,
    ));
  if (s === session && target === live) {
    liveAnswers = ok;
    liveAskedAt = Date.now();
  }
}

/** As of now: a PC that has gone to sleep since would hold up a request for the whole timeout. */
async function liveNow(): Promise<boolean> {
  if (live != null && Date.now() - liveAskedAt > LIVE_ANSWER_MS) {
    await askLive();
  }
  return live != null && liveAnswers;
}

/** The API by way of the PC if it answers, then of wherever this page came from. */
async function request(path: string): Promise<{ response: Response; fromLive: boolean }> {
  const s = session;
  if (await liveNow()) {
    if (s !== session) {
      throw new Error("session changed");
    }
    const target = live;
    if (target != null && isOtherOrigin(target)) {
      try {
        const response = await fetch(`${target}/${path}`, { headers: authorization(), signal: AbortSignal.timeout(TIMEOUT_MS) });
        if (response.status !== 401 && response.status < 500) {
          return { response, fromLive: true };
        }
      } catch {
        // Gone since it was last asked.
      }
      if (s === session && target === live) {
        liveAnswers = false;
      }
    }
  }
  if (s !== session) {
    throw new Error("session changed");
  }
  const response = await fetch(path, { headers: authorization(), signal: AbortSignal.timeout(TIMEOUT_MS) });
  if (response.status === 401) {
    throw new Unauthorized();
  }
  return { response, fromLive: false };
}

async function keep(path: string, doc: unknown) {
  const cache = await docs();
  // Not after `disconnect`, which an answer may arrive after.
  if (cache && hasToken()) {
    await cache.put(path, Response.json(doc));
    const keys = await cache.keys();
    await Promise.all(keys.slice(0, Math.max(0, keys.length - KEEP_DOCS)).map((k) => cache.delete(k)));
  }
}

/** A document as it crosses the network: its `format` says whether this page can read the rest. */
type Doc = MobileIndex | ArticleDoc | MobileIcons;

async function savedDoc(path: string): Promise<Doc | null> {
  try {
    const saved = await (await docs())?.match(path);
    const doc = saved ? ((await saved.json()) as Doc) : null;
    return doc?.format === FORMAT ? doc : null;
  } catch {
    return null;
  }
}

/**
 * A document from the network, kept for later. Null when the server says it is gone. An answer that is not a document of
 * ours, such as a tunnel's page with the PC off or a login page, throws: it must neither show nor replace the saved copy.
 */
async function fetched(path: string): Promise<{ doc: Doc | null; fromLive: boolean }> {
  const { response, fromLive } = await request(path);
  if (response.status === 404) {
    return { doc: null, fromLive };
  }
  if (!response.ok) {
    throw new Error(`HTTP ${response.status}`);
  }
  const doc = (await response.json()) as Doc | null;
  if (typeof doc !== "object" || doc === null || typeof doc.format !== "number") {
    throw new Error("not a document");
  }
  if (doc.format !== FORMAT) {
    throw new FormatMismatch();
  }
  await keep(path, doc).catch(() => {});
  return { doc, fromLive };
}

/** What `document` found: `saved` says it is the copy on this phone, because the network failed or was too slow. */
interface Found {
  doc: Doc | null;
  saved: boolean;
  fromLive: boolean;
}

async function document(path: string): Promise<Found> {
  const network = fetched(path).then((f): Found => ({ ...f, saved: false }));
  const saved = await savedDoc(path);
  if (!saved) {
    return network;
  }
  const fallback: Found = { doc: saved, saved: true, fromLive: false };
  // The answer still arrives later, and replaces the copy for next time.
  const late = new Promise<Found>((resolve) => setTimeout(() => resolve(fallback), SAVED_AFTER_MS));
  const answered = network.then(
    (f) => f,
    (e: unknown) => {
      if (e instanceof Unauthorized || e instanceof FormatMismatch) {
        throw e;
      }
      return fallback;
    },
  );
  return Promise.race([answered, late]);
}

/** The list, and whether it is the saved copy. */
export async function loadIndex(): Promise<{ index: MobileIndex; saved: boolean }> {
  const s = session;
  await askLive();
  let found = await document("api/index");
  if (found.doc == null) {
    throw new Error("no list yet");
  }
  // The snapshot says where the PC is. It may be there right now.
  const firstIndex = found.doc as MobileIndex;
  const named = firstIndex.live_url;
  if (s === session && !found.saved && !found.fromLive) {
    setOriginServesAi(firstIndex.ai === true);
    if (named && isOtherOrigin(named)) {
      if (named !== live) {
        live = named;
        write(LIVE, named);
        await askLive();
        if (s === session && liveAnswers) {
          const fromPc = await document("api/index").catch(() => null);
          // A saved copy here is the snapshot's list just read, and nothing newer.
          found = fromPc?.doc && !fromPc.saved ? fromPc : found;
        }
      }
    } else if (live != null) {
      live = null;
      liveAnswers = false;
      liveAskedAt = 0;
      forget(LIVE);
    }
  }
  const index = found.doc as MobileIndex;
  if (s !== session) {
    return { index, saved: found.saved };
  }
  appliedInList = new Set(index.applied_ops);
  // The PC's list settles only what the snapshot has too: if the PC goes off, the snapshot takes over, and the phone must go on
  // showing what it did. A saved copy settles nothing: it may be the PC's list, and settled what it could when it arrived.
  if (found.fromLive) {
    updateOps((local) => settledByPc(local, index.applied_ops, index.snapshot_at));
  } else if (!found.saved) {
    updateOps((local) => settled(local, index.applied_ops, Date.now()));
  }
  return { index, saved: found.saved };
}

/** The sites' icons by domain. None from a server that has no such document yet (an older app or Worker). */
export async function loadIcons(): Promise<Record<string, string>> {
  const { doc } = await document("api/icons");
  return (doc as MobileIcons | null)?.icons ?? {};
}

/**
 * An image block's stored image as a `blob:` URL (the caller revokes it), or null: the snapshot has none, nor has an
 * image the PC could not store. An `<img>` cannot send the token, so the page fetches it.
 */
export async function loadImage(blockId: number): Promise<string | null> {
  try {
    const { response } = await request(`api/images/${blockId}`);
    // A tunnel's page in place of the PC is no image.
    if (!response.ok || !response.headers.get("content-type")?.startsWith("image/")) {
      return null;
    }
    return URL.createObjectURL(await response.blob());
  } catch {
    return null;
  }
}

/** Null when the article is gone, and whether it is the saved copy. */
export async function loadArticle(id: number): Promise<{ doc: ArticleDoc | null; saved: boolean }> {
  const { doc, saved } = await document(`api/articles/${id}`);
  const article = doc as ArticleDoc | null;
  // A copy saved before documents carried stickies, or one from a snapshot not yet published again, has none.
  return { doc: article && { ...article, stickies: article.stickies ?? [] }, saved };
}

/** Leaves nothing of the library on this phone. Other tabs follow through `storage`. */
export async function disconnect() {
  session += 1;
  try {
    localStorage.clear();
  } catch {
    // Nothing was stored, then.
  }
  ops = [];
  asks = [];
  chat = null;
  live = null;
  originServesAi = null;
  liveAnswers = false;
  liveAskedAt = 0;
  listeners.forEach((l) => l());
  await dropDocs();
}

// ---- operations ---------------------------------------------------------------------------------

/**
 * An operation done on this phone, until a list shows it. `sent`: a server has it. `queued`: that server was the
 * Worker, so it waits in the inbox for the PC. `at` is this phone's clock.
 */
export interface LocalOp extends MobileOp {
  at: number;
  sent: boolean;
  /** When a server took it: an operation made offline reaches the PC long after `at`. */
  sentAt?: number;
  queued?: boolean;
}

function parseOps(text: string | null): LocalOp[] {
  try {
    const v = JSON.parse(text ?? "[]") as unknown;
    return Array.isArray(v) ? (v as LocalOp[]) : [];
  } catch {
    return [];
  }
}

let ops = parseOps(read(OPS));
/** The operations the last list reflects. */
let appliedInList = new Set<string>();
const listeners = new Set<() => void>();

/** Starts from what storage holds, not from this tab's copy: another tab may have added to it. */
function updateOps(change: (local: LocalOp[]) => LocalOp[]) {
  const stored = read(OPS);
  ops = change(stored == null ? ops : parseOps(stored));
  write(OPS, JSON.stringify(ops));
  listeners.forEach((l) => l());
}

function otherTabChanged(e: StorageEvent) {
  if (e.key === OPS || e.key === null) {
    ops = parseOps(e.newValue);
    listeners.forEach((l) => l());
  }
  if (e.key === ASKS || e.key === null) {
    asks = parseOps(e.newValue) as unknown[] as LocalAsk[];
    listeners.forEach((l) => l());
  }
  if (e.key === CHAT || e.key === null) {
    chat = parseChat(e.newValue);
    listeners.forEach((l) => l());
  }
}

export const subscribeOps = (changed: () => void) => {
  if (listeners.size === 0) {
    addEventListener("storage", otherTabChanged);
  }
  listeners.add(changed);
  return () => {
    listeners.delete(changed);
    if (listeners.size === 0) {
      removeEventListener("storage", otherTabChanged);
    }
  };
};
export const localOps = () => ops;

/** Not crypto.randomUUID, which needs a secure context: the local network's page has plain HTTP. */
export function newOpId(): string {
  return Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, "0")).join("");
}

/** What a list that reflects `applied` leaves of the local operations. */
export function settled(local: LocalOp[], applied: string[], now: number): LocalOp[] {
  const done = new Set(applied);
  return local.filter((op) => !done.has(op.id) && now - op.at <= KEEP_OPS_MS);
}

/** How far the phone's clock and the PC's may differ. */
const SKEW_MS = 5 * 60 * 1000;

/** What the PC's list leaves: what it shows and the snapshot, made since, shows too. */
export function settledByPc(local: LocalOp[], applied: string[], snapshotAt: number | null): LocalOp[] {
  const done = new Set(applied);
  return snapshotAt == null ? local : local.filter((op) => !(done.has(op.id) && snapshotAt * 1000 > (op.sentAt ?? op.at) + SKEW_MS));
}

/** A row as the operations not yet shown by a list will leave it. */
export function withOps(row: ArticleRow, local: LocalOp[]): ArticleRow {
  return local.reduce((r, { op }) => {
    if (op.kind === "set_read" && op.article_id === r.id) {
      return { ...r, read_status: op.read ? "read" : "unread" };
    }
    if (op.kind === "set_favorite" && op.article_id === r.id) {
      return { ...r, favorite: op.favorite };
    }
    if (op.kind === "set_kind" && op.article_id === r.id) {
      return { ...r, kind: op.article_kind };
    }
    return r;
  }, row);
}

export type SendResult = { status: "done"; queued: boolean } | { status: "wait" } | { status: "rejected"; error: string };

/** A message in the catalog's form (`msg!`): only Lattice itself answers with one. */
function isCoded(error: unknown): error is string {
  if (typeof error !== "string") {
    return false;
  }
  try {
    return typeof (JSON.parse(error) as { code?: unknown }).code === "string";
  } catch {
    return false;
  }
}

/**
 * What an answer to an operation means. Only Lattice's own word settles it: a captive portal's 200 page
 * took nothing, and a proxy's 403 refuses nothing. A read-only server may yet be restarted with writes on, so that waits too.
 */
export function resultOf(status: number, body: unknown): SendResult {
  const { status: said, error } = (body ?? {}) as { status?: unknown; error?: unknown };
  if (status >= 200 && status < 300 && (said === "applied" || said === "queued")) {
    return { status: "done", queued: said === "queued" };
  }
  return (status === 400 || status === 422) && isCoded(error) ? { status: "rejected", error } : { status: "wait" };
}

async function sendTo(base: string, op: MobileOp): Promise<SendResult> {
  try {
    const response = await fetch(`${base}api/ops`, {
      method: "POST",
      headers: { ...authorization(), "Content-Type": "application/json" },
      body: JSON.stringify({ id: op.id, op: op.op }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    return resultOf(response.status, await response.json().catch(() => null));
  } catch {
    return { status: "wait" };
  }
}

/** Whether what was sent earlier still waits in the inbox. The PC applies that later, so anything sent straight to it now would be overtaken. */
export const inboxWaits = (local: LocalOp[], applied: ReadonlySet<string>) => local.some((o) => o.queued && !applied.has(o.id));

/** To the PC if it answers, else to wherever this page came from. Both ways are safe together: the operation's id applies it once. */
async function sendOp(op: MobileOp): Promise<SendResult> {
  if (!inboxWaits(ops, appliedInList) && (await liveNow())) {
    const result = await sendTo(`${live}/`, op);
    if (result.status !== "wait") {
      return result;
    }
    liveAnswers = false;
  }
  return sendTo("", op);
}

let flushing: Promise<void> | null = null;
/** An operation turned down for good, and why, for the page to say. */
let onRejected: (op: MobileOp, error: string) => void = () => {};
export const whenRejected = (f: typeof onRejected) => {
  onRejected = f;
};

/** Sends what has not been sent, in order, stopping at the first that cannot get through for now. */
export function flushOps(): Promise<void> {
  flushing ??= (async () => {
    updateOps((local) => settled(local, [], Date.now()));
    for (let next = ops.find((o) => !o.sent); next; next = ops.find((o) => !o.sent)) {
      const sending = next;
      const result = await sendOp(sending);
      if (result.status === "wait") {
        break;
      }
      if (result.status === "rejected") {
        updateOps((local) => local.filter((o) => o.id !== sending.id));
        onRejected(sending, result.error);
      } else {
        updateOps((local) => local.map((o) => (o.id === sending.id ? { ...o, sent: true, sentAt: Date.now(), queued: result.queued } : o)));
      }
    }
  })().finally(() => {
    flushing = null;
  });
  return flushing;
}

/** Records the operation on this phone first, so it survives a closed page or a sleeping PC, then tries to send it. */
export function submit(op: MobileOpKind) {
  updateOps((local) => [...local, { id: newOpId(), op, at: Date.now(), sent: false }]);
  void flushOps();
}

/** For what can never get through, such as an operation a proxy always refuses. */
export function discardUnsent() {
  updateOps((local) => local.filter((o) => o.sent));
}

// ---- questions ----------------------------------------------------------------------------------

/** How often a question without an answer is looked up. */
const POLL_MS = 2000;

/**
 * A question sent from this phone, until its answer is in the article or the chat. Only the PC takes one, and answers it
 * whether or not this page stays open. `error`: it ended without an answer, as the PC's coded message says, or "" when it
 * never reached the PC. Never sent again by itself: each sending uses the PC's AI.
 */
export interface LocalAsk extends MobileAsk {
  /** The article of a sticky's question; 0 for a chat's, which no article page shows. */
  article: number;
  at: number;
  error?: string;
}

let asks = parseOps(read(ASKS)) as unknown[] as LocalAsk[];

function updateAsks(change: (local: LocalAsk[]) => LocalAsk[]) {
  const stored = read(ASKS);
  asks = change(stored == null ? asks : (parseOps(stored) as unknown[] as LocalAsk[]));
  write(ASKS, JSON.stringify(asks));
  listeners.forEach((l) => l());
}

/** Changes with the operations: `subscribeOps` tells of both. */
export const localAsks = () => asks;

/**
 * What an answer about a question says, or null when it is not Lattice's own word: a tunnel's page, a proxy's refusal.
 * Lattice's refusal is a failure with its reason.
 */
export function askStateOf(status: number, body: unknown): MobileAskState | null {
  const { status: said, error } = (body ?? {}) as { status?: unknown; error?: unknown };
  if (status >= 200 && status < 300 && (said === "pending" || said === "done" || said === "failed")) {
    return body as MobileAskState;
  }
  return status >= 400 && isCoded(error) ? { status: "failed", error } : null;
}

/** The PC no longer knows the question: it was started again since. A provider's failure comes as plain text. */
export const isLost = (error: string | undefined) => isCoded(error) && (JSON.parse(error) as { code: string }).code === "mobile.askLost";

/** Whether the PC may have answered a question that failed here: it never said, or no longer knows. Its own failure stored nothing. */
const maybeAnswered = (error: string | undefined) => error === "" || isLost(error);

/** Whether a sticky of `stickies` is the answer to `ask`, which failed without the PC's word on it. */
export function answeredIn(stickies: Sticky[], { ask, error }: Pick<LocalAsk, "ask" | "error">): boolean {
  const question = ask.question.trim();
  if (!maybeAnswered(error)) {
    return false;
  }
  return ask.type === "follow_up"
    ? stickies.some((s) => s.id === ask.sticky && s.messages.some((m) => m.question === question))
    : ask.type === "passage" &&
        stickies.some((s) => s.origin === "text" && s.kind === ask.kind && s.quote === ask.quote.trim() && (s.messages[0]?.question ?? "") === question);
}

/** Whether a chat question that failed without the PC's word on it is among the `messages` of its thread. */
export function answeredInChat(messages: ChatMessage[], { ask, error }: Pick<LocalAsk, "ask" | "error">): boolean {
  return ask.type === "chat_on" && maybeAnswered(error) && messages.some((m) => m.thread_id === ask.thread_id && m.question === ask.question.trim());
}

const answerListeners = new Set<(ask: LocalAsk, answer: MobileAnswer) => void>();
/** An answer that arrived: it is in no document this page has read. */
export const subscribeAnswers = (answered: (ask: LocalAsk, answer: MobileAnswer) => void) => {
  answerListeners.add(answered);
  return () => void answerListeners.delete(answered);
};

function settle(ask: LocalAsk, state: MobileAskState) {
  // Gone since: discarded here or in another tab, where the answer is of no use.
  if (!asks.some((a) => a.id === ask.id)) {
    return;
  }
  if (state.status === "done") {
    // The first answer of a new chat names its thread, which the chat goes on in. Questions of another chat are gone by then.
    if ("chat" in state && chat && chat.thread == null) {
      setChat({ thread: state.chat.thread_id, scope: chat.scope });
    }
    updateAsks((local) => local.filter((a) => a.id !== ask.id));
    answerListeners.forEach((l) => l(ask, state));
  } else if (state.status === "failed") {
    updateAsks((local) => local.map((a) => (a.id === ask.id ? { ...a, error: state.error } : a)));
  }
}

/** Whether a question request should skip falling back to this page's own origin (true only when this origin is known not to serve AI and the remote PC is unreachable). */
export function skipAskOnOrigin(opts: { remoteLive: boolean; originServesAi: boolean | null; liveReachable: boolean }): boolean {
  return opts.remoteLive && opts.originServesAi === false && !opts.liveReachable;
}

async function fetchAsk(
  base: string,
  ask: LocalAsk,
  send: boolean,
  headers: Record<string, string>,
): Promise<{ status: number; state: MobileAskState | null }> {
  const response = await fetch(`${base}api/asks${send ? "" : `/${ask.id}`}`, {
    ...(send ? { method: "POST", body: JSON.stringify({ id: ask.id, ask: ask.ask }) } : {}),
    headers: { ...headers, ...(send ? { "Content-Type": "application/json" } : {}) },
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  return { status: response.status, state: askStateOf(response.status, await response.json().catch(() => null)) };
}

async function askPc(ask: LocalAsk, send: boolean): Promise<MobileAskState | null> {
  const s = session;
  const remoteLive = isOtherOrigin(live);
  // Explicit sends (including manual retry) re-probe immediately instead of waiting out the cached negative probe.
  if (send && remoteLive && !liveAnswers) {
    await askLive();
  }
  const liveReachable = await liveNow();
  if (s !== session) {
    return null;
  }
  const target = live;
  const headers = authorization();
  if (liveReachable && target != null && isOtherOrigin(target)) {
    try {
      const { state } = await fetchAsk(`${target}/`, ask, send, headers);
      if (s !== session) {
        return null;
      }
      if (state != null) {
        return state;
      }
    } catch {
      // Tunnel dropped since the last ping.
    }
    if (s !== session) {
      return null;
    }
    if (target === live) {
      liveAnswers = false;
    }
    // The snapshot's server takes no questions and knows none: asking it every two seconds tells nothing.
    if (skipAskOnOrigin({ remoteLive: isOtherOrigin(live), originServesAi, liveReachable: false })) {
      return null;
    }
  } else if (skipAskOnOrigin({ remoteLive: isOtherOrigin(target), originServesAi, liveReachable: false })) {
    return null;
  }
  const { status, state } = await fetchAsk("", ask, send, headers);
  if (s !== session) {
    return null;
  }
  if (state != null && originServesAi !== true) {
    setOriginServesAi(true);
  } else if (state == null && send && (status === 404 || status === 405) && originServesAi == null) {
    setOriginServesAi(false);
  }
  return state;
}

/** The questions on their way to the PC: one looked up before the PC has it would seem lost. */
const sending = new Set<string>();
let watching = false;
/** Looks up the questions without an answer until each has one or has failed. */
export async function watchAsks() {
  if (watching) {
    return;
  }
  watching = true;
  const waiting = () => asks.filter((a) => a.error == null && !sending.has(a.id));
  while (waiting().length > 0) {
    await new Promise((resolve) => setTimeout(resolve, POLL_MS));
    for (const ask of waiting()) {
      // No word of Lattice's (the PC asleep, a tunnel's page) settles nothing: the PC may still be answering.
      const state = await askPc(ask, false).catch(() => null);
      if (state) {
        settle(ask, state);
      }
    }
  }
  watching = false;
}

async function sendAsk(ask: LocalAsk) {
  sending.add(ask.id);
  const state = await askPc(ask, true).catch(() => null);
  sending.delete(ask.id);
  settle(ask, state ?? { status: "failed", error: "" });
  void watchAsks();
}

/** Asks the PC about a passage of `article`, or on in one of its stickies. */
export function submitAsk(article: number, ask: MobileAskKind): string {
  const sent: LocalAsk = { id: newOpId(), ask, article, at: Date.now() };
  updateAsks((local) => [...local, sent]);
  void sendAsk(sent);
  return sent.id;
}

/**
 * Asks again what failed. As a new question when the PC said so, since it keeps the failure under the old id; as the
 * same one when it said nothing: it may have taken the question, and must not answer it twice.
 */
export function retryAsk(id: string): string | null {
  const failed = asks.find((a) => a.id === id);
  if (!failed) {
    return null;
  }
  const sent: LocalAsk = { ...failed, id: failed.error === "" ? failed.id : newOpId(), at: Date.now(), error: undefined };
  updateAsks((local) => local.map((a) => (a.id === id ? sent : a)));
  void sendAsk(sent);
  return sent.id;
}

export function discardAsks(drop: (ask: LocalAsk) => boolean) {
  if (asks.some(drop)) {
    updateAsks((local) => local.filter((a) => !drop(a)));
  }
}

// ---- chat --------------------------------------------------------------------------------------

/**
 * The chat this phone shows: a thread of the PC's, or a new one of `scope` until its first answer names its thread.
 * `scope` is null for a thread opened from the PC's list: its messages say what it asks over.
 */
export interface Chat {
  thread: number | null;
  scope: ChatScope | null;
}

function parseChat(text: string | null): Chat | null {
  try {
    const v = JSON.parse(text ?? "null") as Chat | null;
    return v && typeof v === "object" && (v.thread === null || typeof v.thread === "number") ? v : null;
  } catch {
    return null;
  }
}

let chat = parseChat(read(CHAT));

function setChat(next: Chat | null) {
  chat = next;
  if (next) {
    write(CHAT, JSON.stringify(next));
  } else {
    forget(CHAT);
  }
  listeners.forEach((l) => l());
}

/** Changes with the operations: `subscribeOps` tells of it. */
export const currentChat = () => chat;

export const isChatAsk = (a: LocalAsk) => a.ask.type === "chat" || a.ask.type === "chat_on";

/** Shows `next`. The PC still answers what was asked in the chat before, into its thread: it is only no longer watched here. */
export function openChat(next: Chat) {
  discardAsks(isChatAsk);
  setChat(next);
}

/** Asks in the chat shown. One at a time, as on the PC: a new chat has no thread to add a second question to yet. */
export function askInChat(question: string): string | null {
  if (!chat || asks.some(isChatAsk) || (chat.thread == null && chat.scope == null)) {
    return null;
  }
  const ask: MobileAskKind = chat.thread == null ? { type: "chat", scope: chat.scope!, question } : { type: "chat_on", thread_id: chat.thread, question };
  return submitAsk(0, ask);
}

async function chatDoc<T>(path: string): Promise<T> {
  const { response } = await request(path);
  if (!response.ok) {
    const { error } = ((await response.json().catch(() => null)) ?? {}) as { error?: unknown };
    // Lattice's coded reason, or none: a tunnel's page, the snapshot's server.
    throw new Error(isCoded(error) ? error : "");
  }
  return (await response.json()) as T;
}

/** The PC's chat threads, newest first. */
export const loadThreads = () => chatDoc<ChatThread[]>("api/chats");
export const loadMessages = (thread: number) => chatDoc<ChatMessage[]>(`api/chats/${thread}`);

// ---- language -----------------------------------------------------------------------------------

export interface LanguageChoice {
  mode: LanguageMode;
  percent: number;
}

/** Per device, like the Reader's choice on the PC. */
export function savedLanguage(): LanguageChoice {
  try {
    const v = JSON.parse(read(LANGUAGE) ?? "null") as Partial<LanguageChoice> | null;
    if (v && (v.mode === "original" || v.mode === "mixed" || v.mode === "bilingual" || v.mode === "translated") && typeof v.percent === "number") {
      return { mode: v.mode, percent: v.percent };
    }
  } catch {
    // A value this version cannot read: back to the default.
  }
  return { mode: "translated", percent: 50 };
}

export const saveLanguage = (choice: LanguageChoice) => write(LANGUAGE, JSON.stringify(choice));

/** Per device: whether articles turn a page at a time instead of scrolling. */
export const savedPaged = () => read(PAGED) === "1";

export const savePaged = (on: boolean) => write(PAGED, on ? "1" : "0");

/** Smart Mix, on unless turned off on this phone. Not the PC's setting, which the phone cannot write. */
export const savedSmart = () => read(SMART) !== "0";
export const saveSmart = (on: boolean) => write(SMART, on ? "1" : "0");
