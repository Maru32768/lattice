import { listen } from "@tauri-apps/api/event";
import { useSyncExternalStore } from "react";
import type { T } from "../i18n";
import { createPdfProgressStore, type PdfProgress } from "./pdfProgressCore";

export { pdfProgressPercent, type PdfExtractPhase, type PdfProgress } from "./pdfProgressCore";

const store = createPdfProgressStore();
let listening = false;

function ensureListening() {
  if (listening) {
    return;
  }
  listening = true;
  void listen<PdfProgress>("pdf-progress", (e) => {
    store.applyEvent(e.payload);
  }).catch(() => {
    // Allow retry if called before Tauri IPC is ready or in browser-only tests.
    listening = false;
  });
}

function subscribe(listener: () => void) {
  ensureListening();
  return store.subscribe(listener);
}

const getImportProgress = () => store.getState().importProgress;
const getReextractMap = () => store.getState().reextract;

export function beginPdfImportFile() {
  ensureListening();
  store.beginImportFile();
}

export function endPdfImport() {
  store.endImport();
}

export function runReextract<TResult>(articleId: number, task: () => Promise<TResult>): Promise<TResult | undefined> {
  ensureListening();
  return store.runReextract(articleId, task);
}

export function usePdfImportProgress(): PdfProgress | null {
  return useSyncExternalStore(subscribe, getImportProgress);
}

export function useReextractProgress(articleId: number): { active: boolean; progress: PdfProgress | null } {
  const map = useSyncExternalStore(subscribe, getReextractMap);
  return { active: map.has(articleId), progress: map.get(articleId) ?? null };
}

export function formatPdfProgress(p: PdfProgress | null, t: T, fallback: "pdfProgress.model" | "reader.reextracting"): string {
  if (!p) {
    return t(fallback);
  }
  if (p.phase === "model") {
    return t("pdfProgress.model");
  }
  if (p.phase === "pages") {
    return t("pdfProgress.pages", { done: p.done, total: p.total });
  }
  return t("pdfProgress.assemble");
}
