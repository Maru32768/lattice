// Per-window subscription gate ensuring initial queries wait until `DataProvider` establishes (or falls back from) `data-changed`.
let ready = false;
let resolveGate: (() => void) | null = null;
let gatePromise: Promise<void> = new Promise<void>((resolve) => {
  resolveGate = resolve;
});

/** Resolves once the window's `data-changed` subscription has been established (or failed into fallback mode). */
export function waitForDataSync(): Promise<void> {
  return ready ? Promise.resolve() : gatePromise;
}

/** Releases all queries waiting for the initial subscription gate. Idempotent. */
export function markDataSyncReady(): void {
  if (!ready) {
    ready = true;
    resolveGate?.();
    resolveGate = null;
  }
}

/** Resets the gate for isolated unit tests. */
export function resetDataSyncGate(): void {
  ready = false;
  gatePromise = new Promise<void>((resolve) => {
    resolveGate = resolve;
  });
}
