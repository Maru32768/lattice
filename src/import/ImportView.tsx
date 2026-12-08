import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { api, type GroupRow, type ImportSummary, type Mutated } from "../api";
import { useCommitMutation } from "../queries/provider";
import { GroupPicker } from "../library/GroupPicker";
import { Icon } from "../ui/Icon";
import "../ui/manage.css";
import { useT, type PlainKey } from "../i18n";
import { skippedLines } from "../lib/urlLines";
import { acceptsFile, fileStem, readUtf8 } from "../lib/files";
import { useFileDrop } from "../ui/useFileDrop";
import { useDirty } from "../lib/dirty";
import { readPref, savePref, useSynced } from "../lib/prefs";
import { beginPdfImportFile, endPdfImport, ensurePdfProgressListening, formatPdfProgress, pdfProgressPercent, usePdfImportProgress } from "../lib/pdfProgress";

export type ImportTab = "urls" | "markdown" | "pdf";

const URL_FILES = ".txt,.csv,.json,.html,.htm,.md";
const MARKDOWN_FILES = ".md,.markdown";
const EPUB_FILES = ".epub,application/epub+zip";
const PDF_FILES = `.pdf,application/pdf,${EPUB_FILES}`;
// The backend's limits (markdown::MAX_FILE_BYTES, pdf::MAX_BYTES and epub::MAX_BYTES): checked here too, before a huge file is read into memory.
const MARKDOWN_MAX_MB = 10;
const PDF_MAX_MB = 50;
const tooLarge = (file: File, mb: number) => file.size > mb * 1024 * 1024;

const NO_AUTO_KEY = "lattice.importNoAutoTranslate";
/** 自動で翻訳しない, shared by the Markdown and PDF tabs and kept for the next import: a book comes in as many files. */
const noAutoTranslate = () => readPref(NO_AUTO_KEY) === "on";

const SUB: Record<ImportTab, PlainKey> = {
  urls: "importView.urlsDesc",
  pdf: "importView.pdfDesc",
  markdown: "importView.markdownDesc",
};

/** Bulk import of URLs (anything containing them: a list, bookmarks HTML, CSV, JSON), one
 *  Markdown document (from a file or pasted), or PDF and EPUB files. */
export function ImportView({
  tab,
  onTab,
  onOpen,
  groups,
  initialGroups,
  onCreateGroup,
}: {
  tab: ImportTab;
  onTab: (t: ImportTab) => void;
  /** After a Markdown import or one PDF: the article it made (or already was). */
  onOpen: (id: number) => void;
  groups: GroupRow[];
  /** The groups imported articles go into at first (the list's group scope). */
  initialGroups: number[];
  onCreateGroup: (name: string) => Promise<number>;
}) {
  const t = useT();
  const commitMutation = useCommitMutation();
  // Opened again mid-run, the screen shows the groups the run files into, not the list scope it was opened from.
  const [into, setInto] = useState(() => (currentPdfRun().progress ? currentPdfRun().groups : initialGroups));
  const [manual, setManualState] = useSynced(NO_AUTO_KEY, noAutoTranslate);
  const pdfBusy = usePdfRun().progress !== null;
  const setManual = (on: boolean) => {
    setManualState(on);
    savePref(NO_AUTO_KEY, on ? "on" : "off");
  };
  /** Puts imported articles into the chosen groups (already-saved ones too). */
  const fileInto = async (ids: number[]) => {
    await Promise.all(into.map((g) => commitMutation(api.groupAdd(g, ids))));
  };
  return (
    <main className="manage">
      <div className="wrap">
        <header className="head">
          <div>
            <h1>{t("importView.title")}</h1>
            <p className="sub">{t(SUB[tab])}</p>
          </div>
          <div className="acts">
            <div className="seg" role="group" aria-label={t("importView.kind")}>
              <button className={tab === "urls" ? "on" : ""} aria-pressed={tab === "urls"} onClick={() => onTab("urls")}>
                {t("importView.urls")}
              </button>
              <button className={tab === "markdown" ? "on" : ""} aria-pressed={tab === "markdown"} onClick={() => onTab("markdown")}>
                Markdown
              </button>
              <button className={tab === "pdf" ? "on" : ""} aria-pressed={tab === "pdf"} onClick={() => onTab("pdf")}>
                {t("importView.pdfTab")}
              </button>
            </div>
          </div>
        </header>
        {/* A PDF run files into the groups chosen when it started: changing them meanwhile would show groups not in effect. */}
        {/* Made anew as the lock comes and goes: a picker left open closes, and does not come back by itself when the run ends. */}
        <GroupField key={pdfBusy ? "locked" : "open"} groups={groups} into={into} onInto={setInto} onCreate={onCreateGroup} disabled={pdfBusy} />
        {tab === "urls" ? (
          <UrlImport fileInto={fileInto} />
        ) : tab === "markdown" ? (
          <MarkdownImport onOpen={onOpen} fileInto={fileInto} manual={manual} onManual={setManual} pdfBusy={pdfBusy} />
        ) : (
          <PdfImport onOpen={onOpen} fileInto={fileInto} into={into} manual={manual} onManual={setManual} />
        )}
      </div>
    </main>
  );
}

/** グループ: where imported articles go; none by default. */
function GroupField({
  groups,
  into,
  onInto,
  onCreate,
  disabled,
}: {
  groups: GroupRow[];
  into: number[];
  onInto: (ids: number[]) => void;
  onCreate: (name: string) => Promise<number>;
  disabled: boolean;
}) {
  const t = useT();
  const [anchor, setAnchor] = useState<HTMLElement | null>(null);
  const names = groups.filter((g) => into.includes(g.id)).map((g) => g.name);
  return (
    <div className="import-groups">
      <span className="muted">{t("common.group")}</span>
      <button
        className={`chip${names.length ? " on" : " dashed"}`}
        disabled={disabled}
        aria-haspopup="dialog"
        aria-expanded={!!anchor}
        onClick={(e) => {
          const el = e.currentTarget;
          setAnchor((a) => (a ? null : el));
        }}
      >
        <Icon name="folder" size="sm" />
        {names.length ? names.join(" · ") : t("importView.noGroup")}
        <Icon name="down" size="sm" />
      </button>
      {anchor && (
        <GroupPicker
          groups={groups}
          selected={into}
          anchor={anchor}
          onClose={() => setAnchor(null)}
          onCreate={onCreate}
          onToggle={(id, on) => onInto(on ? [...into, id] : into.filter((x) => x !== id))}
        />
      )}
    </div>
  );
}

type FileInto = (ids: number[]) => Promise<void>;

function NoAutoTranslate({ checked, onChange, disabled }: { checked: boolean; onChange: (on: boolean) => void; disabled: boolean }) {
  const t = useT();
  return (
    <label className="ff-check">
      <input type="checkbox" checked={checked} disabled={disabled} onChange={(e) => onChange(e.target.checked)} />
      {t("importView.noAutoTranslate")}
    </label>
  );
}

function UrlImport({ fileInto }: { fileInto: FileInto }) {
  const t = useT();
  const commitMutation = useCommitMutation();
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<(ImportSummary & ReturnType<typeof skippedLines>) | null>(null);
  const [error, setError] = useState<string | null>(null);
  useDirty(text.trim() !== "");

  async function loadFile(file: File | undefined) {
    if (!file) {
      return;
    }
    setError(null);
    if (tooLarge(file, MARKDOWN_MAX_MB)) {
      setError(t("be.file.tooLarge", { max: MARKDOWN_MAX_MB }));
      return;
    }
    const content = await readUtf8(file).catch((e: unknown) => {
      setError(String(e));
      return undefined;
    });
    if (content === null) {
      setError(t("be.file.notUtf8"));
    } else if (content !== undefined) {
      setText(content);
    }
  }
  const { dragging, zone } = useFileDrop({
    accept: URL_FILES,
    onFiles: ([file]) => void loadFile(file),
    onReject: () => setError(t("common.wrongFile")),
    disabled: busy,
  });

  async function run() {
    setBusy(true);
    setError(null);
    try {
      const r = await commitMutation(api.importUrls(text));
      await fileInto(r.ids);
      setResult({ ...r, ...skippedLines(text) });
      setText("");
    } catch (e) {
      setError(String(e));
    }
    setBusy(false);
  }

  return (
    <section className={`card add${dragging ? " dropping" : ""}`} aria-label={t("importView.text")} {...zone}>
      <div className="line">
        <label className="btn">
          {t("importView.chooseFile")}
          <input
            type="file"
            className="vh"
            accept={URL_FILES}
            onChange={(e) => {
              const file = e.target.files?.[0];
              // Cleared so that picking the same file again still counts as a change.
              e.target.value = "";
              void loadFile(file);
            }}
          />
        </label>
        <span className="muted drop-hint">{t("common.dropOrPaste")}</span>
      </div>
      <textarea
        className="paste"
        value={text}
        onChange={(e) => setText(e.target.value)}
        rows={14}
        aria-label={t("importView.text")}
        placeholder={"https://example.com/post-1\nhttps://example.com/post-2"}
        spellCheck={false}
      />
      <div className="line">
        <button className="btn pri lg" onClick={run} disabled={busy || !text.trim()}>
          {busy ? t("importView.adding") : t("importView.import")}
        </button>
        {result && (
          <span role="status" className="msg">
            {t("importView.queued", { found: result.found, queued: result.queued })}
            {result.existing > 0 && t("importView.existing", { existing: result.existing })}
            {result.invalid > 0 && t("importView.invalid", { invalid: result.invalid })}
            {result.scheme > 0 && t("common.skippedScheme", { n: result.scheme })}
            {result.noUrl > 0 && t("common.skippedNoUrl", { n: result.noUrl })}
          </span>
        )}
        {error && (
          <span role="alert" className="msg error-text">
            {t.msg(error)}
          </span>
        )}
      </div>
    </section>
  );
}

interface Manual {
  manual: boolean;
  onManual: (on: boolean) => void;
}

function MarkdownImport({ onOpen, fileInto, manual, onManual, pdfBusy }: { onOpen: (id: number) => void; fileInto: FileInto; pdfBusy: boolean } & Manual) {
  const t = useT();
  const commitMutation = useCommitMutation();
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useDirty(text.trim() !== "");

  async function run(load: () => Promise<number | null>) {
    setBusy(true);
    setError(null);
    try {
      const id = await load();
      if (id != null) {
        await fileInto([id]);
        onOpen(id);
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
    setBusy(false);
  }

  // No path comes with a dropped file, so relative images show their alt text, as in pasted text.
  const { dragging, zone } = useFileDrop({
    accept: MARKDOWN_FILES,
    onFiles: ([file]) =>
      void run(async () => {
        if (tooLarge(file, MARKDOWN_MAX_MB)) {
          throw new Error(t("be.file.tooLarge", { max: MARKDOWN_MAX_MB }));
        }
        const content = await readUtf8(file);
        if (content === null) {
          throw new Error(t("be.file.notUtf8"));
        }
        return commitMutation(api.importMarkdown(content, fileStem(file.name), manual));
      }),
    onReject: () => setError(t("common.wrongFile")),
    disabled: busy,
  });

  return (
    <section className={`card add${dragging ? " dropping" : ""}`} aria-label="Markdown" {...zone}>
      <div className="line">
        <button className="btn" onClick={() => run(() => commitMutation(api.importMarkdownFile(manual)))} disabled={busy}>
          {t("importView.chooseFileEllipsis")}
        </button>
        <span className="muted drop-hint">{t("common.dropOrPaste")}</span>
      </div>
      <textarea
        className="paste"
        value={text}
        onChange={(e) => setText(e.target.value)}
        rows={14}
        aria-label="Markdown"
        placeholder={t("importView.markdownPlaceholder")}
        spellCheck={false}
      />
      <div className="line">
        <button className="btn pri lg" onClick={() => run(() => commitMutation(api.importMarkdown(text, undefined, manual)))} disabled={busy || !text.trim()}>
          {busy ? t("importView.importing") : t("importView.importMarkdown")}
        </button>
        {/* The box is the PDF tab's too: changed here mid-run, it would show the run a value it did not get. */}
        <NoAutoTranslate checked={manual} onChange={onManual} disabled={pdfBusy} />
        {error && (
          <span role="alert" className="msg error-text">
            {t.msg(error)}
          </span>
        )}
      </div>
    </section>
  );
}

interface Failed {
  name: string;
  error: string;
}

/**
 * The PDF tab's import, kept outside the component: switching tab or screen mid-import unmounts it, and on the way back
 * the run must still show, with the files that failed, and a second run must not start beside it and mix the books' order.
 */
interface PdfRun {
  /** The file being imported (1-based), how many there are, and whether it is an EPUB (which reports no phases); null when idle. */
  progress: { at: number; of: number; epub: boolean } | null;
  /** The groups the run files into, chosen when it started. */
  groups: number[];
  done: { imported: number; failed: Failed[] } | null;
  error: string | null;
}
let pdfRun: PdfRun = { progress: null, groups: [], done: null, error: null };
const pdfRunListeners = new Set<() => void>();
function setPdfRun(next: Partial<PdfRun>) {
  pdfRun = { ...pdfRun, ...next };
  pdfRunListeners.forEach((l) => l());
}
const subscribePdfRun = (l: () => void) => {
  pdfRunListeners.add(l);
  return () => void pdfRunListeners.delete(l);
};
const currentPdfRun = () => pdfRun;
const usePdfRun = () => useSyncExternalStore(subscribePdfRun, currentPdfRun);

async function importPdfs(
  picked: File[],
  {
    manual,
    tooLargeError,
    commitMutation,
    fileInto,
    groups,
    onOpen,
  }: {
    manual: boolean;
    tooLargeError: string;
    commitMutation: <T>(p: Promise<Mutated<T>>) => Promise<T>;
    fileInto: FileInto;
    groups: number[];
    onOpen: (id: number) => void;
  },
) {
  if (pdfRun.progress) {
    return;
  }
  // "01 …", "02 …" and "2 …", "10 …" both go in chapter order, so the library lists them as the book does.
  const files = picked.toSorted((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));
  setPdfRun({ progress: { at: 1, of: files.length, epub: false }, groups, done: null, error: null });
  const ids: number[] = [];
  const failed: Failed[] = [];
  for (const [i, file] of files.entries()) {
    const epub = acceptsFile(file, EPUB_FILES);
    setPdfRun({ progress: { at: i + 1, of: files.length, epub } });
    // A file that cannot go in is listed, and the rest still go in.
    if (tooLarge(file, PDF_MAX_MB)) {
      failed.push({ name: file.name, error: tooLargeError });
      continue;
    }
    beginPdfImportFile();
    try {
      await ensurePdfProgressListening();
      ids.push(await commitMutation((epub ? api.importEpubBytes : api.importPdfBytes)(new Uint8Array(await file.arrayBuffer()), fileStem(file.name), manual)));
    } catch (e) {
      failed.push({ name: file.name, error: e instanceof Error ? e.message : String(e) });
    } finally {
      endPdfImport();
    }
  }
  // The backend keeps one article per file content: the same file twice, or one already saved, gives an id seen before.
  const articles = [...new Set(ids)];
  let error: string | null = null;
  // With nothing imported there is nothing to file, and a group deleted meanwhile would report an error of its own.
  if (articles.length > 0) {
    try {
      await fileInto(articles);
    } catch (e) {
      error = e instanceof Error ? e.message : String(e);
    }
  }
  setPdfRun({ progress: null });
  const [id] = ids;
  if (files.length === 1) {
    // As before the screen took several files: an article left out of its group stays here to say so.
    if (id !== undefined && error === null) {
      onOpen(id);
    } else {
      setPdfRun({ error: error ?? failed[0]?.error ?? null });
    }
    return;
  }
  setPdfRun({ done: { imported: articles.length, failed }, error });
}

/** One file opens in the Reader, as before; several (a book split into chapters) stay here with what came of each. */
function PdfImport({ onOpen, fileInto, into, manual, onManual }: { onOpen: (id: number) => void; fileInto: FileInto; into: number[] } & Manual) {
  const t = useT();
  const commitMutation = useCommitMutation();
  const picker = useRef<HTMLInputElement>(null);
  const { progress, done, error } = usePdfRun();
  const extractProgress = usePdfImportProgress();
  const busy = progress !== null;
  const pct = pdfProgressPercent(extractProgress);
  // A refused file or one PDF's failure is news of that moment and goes when the tab is left, as before; a batch's
  // count and the error that came with it stay, since that is what a book imported in the background leaves to see.
  useEffect(() => {
    if (!currentPdfRun().progress && !currentPdfRun().done) {
      setPdfRun({ error: null });
    }
  }, []);
  const importAll = (files: File[]) =>
    void importPdfs(files, { manual, tooLargeError: t("be.file.tooLarge", { max: PDF_MAX_MB }), commitMutation, fileInto, groups: into, onOpen });
  // A refused file replaces the last batch's count: it is no longer the latest news.
  const refuse = () => setPdfRun({ error: t("common.wrongFile"), done: null });

  const { dragging, zone } = useFileDrop({
    accept: PDF_FILES,
    onFiles: importAll,
    onReject: refuse,
    disabled: busy,
  });

  return (
    <section className={`card add drop-area${dragging ? " dropping" : ""}`} aria-label={t("importView.pdfTab")} {...zone}>
      <button className="btn pri lg" onClick={() => picker.current?.click()} disabled={busy}>
        {progress === null ? t("importView.choosePdf") : progress.of > 1 ? t("importView.importingOf", progress) : t("importView.importing")}
      </button>
      {progress !== null && !progress.epub && (
        <div className="pdf-prog" role="status">
          <span>{formatPdfProgress(extractProgress, t, "pdfProgress.model")}</span>
          <span className={`prog${pct === null ? " ind" : ""}`}>
            <b style={pct === null ? undefined : { width: `${pct}%` }} />
          </span>
        </div>
      )}
      <input
        ref={picker}
        type="file"
        className="vh"
        accept={PDF_FILES}
        multiple
        tabIndex={-1}
        aria-hidden
        onChange={(e) => {
          // The dialog's "All files" can bring other kinds: left out as a drop leaves them.
          const picked = Array.from(e.target.files ?? []);
          const files = picked.filter((f) => acceptsFile(f, PDF_FILES));
          // Cleared so that picking the same files again still counts as a change.
          e.target.value = "";
          if (files.length > 0) {
            importAll(files);
          } else if (picked.length > 0) {
            refuse();
          }
        }}
      />
      <span className="muted drop-hint">{t("common.dropOrPaste")}</span>
      {/* Like the groups: the run goes on with the value it started with. */}
      <NoAutoTranslate checked={manual} onChange={onManual} disabled={busy} />
      {done && (
        <span role="status" className="msg">
          {t("importView.pdfsImported", { n: done.imported })}
        </span>
      )}
      {done && done.failed.length > 0 && (
        <ul role="alert" className="msg error-text">
          {done.failed.map((f, i) => (
            // Two dropped files can share a name (an Explorer search over several folders).
            <li key={`${i}:${f.name}`}>{t("importView.pdfFailed", { name: f.name, error: t.msg(f.error) })}</li>
          ))}
        </ul>
      )}
      {error && (
        <span role="alert" className="msg error-text">
          {t.msg(error)}
        </span>
      )}
    </section>
  );
}
