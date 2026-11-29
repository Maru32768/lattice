export type PdfExtractPhase = "model" | "pages" | "assemble";

export interface PdfProgress {
  op: "import" | "reextract";
  article_id: number | null;
  phase: PdfExtractPhase;
  done: number;
  total: number;
}

export interface PdfProgressState {
  importing: boolean;
  importProgress: PdfProgress | null;
  reextract: ReadonlyMap<number, PdfProgress | null>;
}

export function pdfProgressPercent(p: PdfProgress | null): number | null {
  if (!p || p.phase === "model") {
    return null;
  }
  if (p.phase === "assemble") {
    return 100;
  }
  if (p.total <= 0) {
    return null;
  }
  return Math.max(0, Math.min(100, Math.round((p.done / p.total) * 100)));
}

export function createPdfProgressStore() {
  let state: PdfProgressState = { importing: false, importProgress: null, reextract: new Map() };
  const listeners = new Set<() => void>();

  const emit = () => {
    for (const l of listeners) {
      l();
    }
  };

  return {
    getState: () => state,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    beginImportFile() {
      state = { ...state, importing: true, importProgress: null };
      emit();
    },
    endImport() {
      if (!state.importing && state.importProgress === null) {
        return;
      }
      state = { ...state, importing: false, importProgress: null };
      emit();
    },
    applyEvent(ev: PdfProgress) {
      if (ev.op === "import") {
        if (!state.importing) {
          return;
        }
        state = { ...state, importProgress: ev };
        emit();
        return;
      }
      if (ev.op === "reextract" && ev.article_id !== null && state.reextract.has(ev.article_id)) {
        const next = new Map(state.reextract);
        next.set(ev.article_id, ev);
        state = { ...state, reextract: next };
        emit();
      }
    },
    async runReextract<T>(articleId: number, task: () => Promise<T>): Promise<T | undefined> {
      if (state.reextract.has(articleId)) {
        return undefined;
      }
      const started = new Map(state.reextract);
      started.set(articleId, null);
      state = { ...state, reextract: started };
      emit();
      try {
        return await task();
      } finally {
        const finished = new Map(state.reextract);
        finished.delete(articleId);
        state = { ...state, reextract: finished };
        emit();
      }
    },
  };
}
