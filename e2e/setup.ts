// Runs in the page before the app: the real frontend over the mock backend.
import { mockIPC, mockWindows } from "@tauri-apps/api/mocks";
import { emit, listen } from "@tauri-apps/api/event";
import { emitDataChange, handle, mcpActivity, mcpAgentError, mcpApprovals } from "./mock.ts";
import { api } from "../src/api.ts";
import { runReextract } from "../src/lib/pdfProgress.ts";

declare global {
  interface Window {
    __e2e: {
      calls: { cmd: string; args: unknown }[];
      unmocked: string[];
      emit: typeof emit;
      emitDataChange: typeof emitDataChange;
      listen: typeof listen;
      /** Delivers an event locally inside this page without bouncing back through the multi-window bridge. */
      deliverLocal: (event: string, payload?: unknown) => Promise<void>;
      fromPage: typeof emit;
      deleteArticles: typeof api.deleteArticles;
      runReextract: typeof runReextract;
      mcpActivity: typeof mcpActivity;
      mcpAgentError: typeof mcpAgentError;
      mcpApprovals: typeof mcpApprovals;
      /** Lets the oldest `n` waiting calls of `cmd` through (the newest `-n` when below 0), all of them by default; later calls wait again. */
      release: (cmd: string, n?: number) => void;
    };
    /** Multi-window e2e bridge injected by e2e/multiWindow.ts; absent in single-window specs. */
    __e2eBridgeInvoke?: (cmd: string, args: unknown) => Promise<{ ok: true; value: unknown } | { ok: false; error: unknown; unmocked?: boolean }>;
    __e2eBridgeEmit?: (event: string, payload: unknown) => Promise<void>;
    __e2eBridgeEmitTo?: (target: string, event: string, payload: unknown) => Promise<void>;
    /** Set by an init script: commands whose calls wait for `__e2e.release`, as slow reads would. */
    __e2eHold?: string[];
    /** Set by an init script: commands answered at once but delivered at `__e2e.release`, as a read that loses a race would. */
    __e2eLate?: string[];
    /** Set by an init script: commands that fail, as a broken read would. */
    __e2eFail?: string[];
    /** Tabs (by key) whose webview the backend closed (evicted while hidden), until one is opened for them again. */
    __e2eNoWebview?: string[];
    /** Set by an init script: the CLI providers `detect_local_clis` finds. */
    __e2eLocalClis?: import("../src/api.ts").DetectedCli[];
    /** Set by an init script: no provider chain saved yet, as on a fresh install. */
    __e2eLlmUnset?: boolean;
    /** Set by an init script: tabs (by key) whose webview already shows their page, as after a pop-out or a reload of the UI. */
    __e2eShowing?: string[];
    /** The pages `capture_site_page` kept, in order. */
    __e2eCaptured?: string[];
  }
}

/** An event from a page that holds the keyboard: a real one takes it from this document, which Playwright's always has. */
const fromPage: typeof emit = async (event, payload) => {
  document.hasFocus = () => false;
  await emit(event, payload);
  delete (document as Partial<Document>).hasFocus;
};
const late = window.__e2eLate ?? [];
const held = new Map([...(window.__e2eHold ?? []), ...late].map((cmd) => [cmd, [] as (() => void)[]]));
function release(cmd: string, n = Infinity) {
  const waiting = held.get(cmd) ?? [];
  for (const go of n < 0 ? waiting.splice(n) : waiting.splice(0, n)) {
    go();
  }
}
let rawInvoke: ((cmd: string, args?: unknown, options?: { headers?: Record<string, string> }) => Promise<unknown>) | null = null;
const deliverLocal = (event: string, payload?: unknown) =>
  rawInvoke ? rawInvoke("plugin:event|emit", { event, payload }).then(() => undefined) : emit(event, payload);
const e2e: Window["__e2e"] = {
  calls: [],
  unmocked: [],
  emit,
  emitDataChange,
  listen,
  deliverLocal,
  fromPage,
  deleteArticles: api.deleteArticles,
  runReextract,
  mcpActivity,
  mcpAgentError,
  mcpApprovals,
  release,
};
window.__e2e = e2e;
// `?window=<label>` starts the page as that window (a pop-out, G52); the app reads its label.
mockWindows(new URLSearchParams(location.search).get("window") ?? "main");
mockIPC(
  (cmd, args) => {
    e2e.calls.push({ cmd, args });
    const run = (): unknown => {
      try {
        if (window.__e2eFail?.includes(cmd)) {
          throw new Error(`${cmd} failed`);
        }
        if (window.__e2eBridgeInvoke) {
          return window.__e2eBridgeInvoke(cmd, args).then((res) => {
            if (!res.ok) {
              if (res.unmocked && !e2e.unmocked.includes(cmd)) {
                e2e.unmocked.push(cmd);
              }
              throw res.error;
            }
            return res.value;
          });
        }
        return handle(cmd, args);
      } catch (e) {
        if (String(e).includes("unmocked") && !e2e.unmocked.includes(cmd)) {
          e2e.unmocked.push(cmd);
        }
        throw e;
      }
    };
    const waiting = held.get(cmd);
    if (!waiting) {
      return run();
    }
    const answer = late.includes(cmd) ? Promise.resolve().then(run) : null;
    return new Promise<void>((go) => waiting.push(go)).then(() => answer ?? run());
  },
  { shouldMockEvents: true },
);
// The event mock swallows events to other windows (G52 requests); record them for the specs.
// A PDF's or an EPUB's name and 自動で翻訳しない travel in headers, which the IPC mock never sees: recorded as "import_pdf_bytes.headers"
// and "import_epub_bytes.headers".
type Invoke = (cmd: string, args?: unknown, options?: { headers?: Record<string, string> }) => Promise<unknown>;
const internals = (window as unknown as { __TAURI_INTERNALS__: { invoke: Invoke } }).__TAURI_INTERNALS__;
const invoke = internals.invoke;
rawInvoke = invoke;
internals.invoke = (cmd, args, options) => {
  if (cmd === "plugin:event|emit" && window.__e2eBridgeEmit) {
    const a = args as { event?: string; payload?: unknown } | undefined;
    if (a?.event) {
      return window.__e2eBridgeEmit(a.event, a.payload);
    }
  }
  if (cmd === "plugin:event|emit_to") {
    e2e.calls.push({ cmd, args });
    if (window.__e2eBridgeEmitTo) {
      const a = args as { target?: { label?: string } | string; event?: string; payload?: unknown } | undefined;
      const target = typeof a?.target === "string" ? a.target : a?.target?.label;
      if (target && a?.event) {
        return window.__e2eBridgeEmitTo(target, a.event, a.payload);
      }
    }
  }
  if (cmd === "import_pdf_bytes" || cmd === "import_epub_bytes") {
    // Real IPC puts these in fetch headers, which take bytes only: a name sent without percent-encoding throws there.
    e2e.calls.push({ cmd: `${cmd}.headers`, args: Object.fromEntries(new Headers(options?.headers)) });
  }
  return invoke(cmd, args, options);
};

await import("../src/main.tsx");
