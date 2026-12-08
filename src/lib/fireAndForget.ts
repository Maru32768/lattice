// Single explicit helper for unsolicited background and window-control calls whose errors are intentionally silenced (design-review §44 D2).

/** Runs a background or window-control call without surfacing errors to the user or triggering unhandled rejections. */
export function fireAndForget(task: Promise<unknown> | (() => Promise<unknown>)): void {
  try {
    const promise = typeof task === "function" ? task() : task;
    void promise.catch(() => {});
  } catch {
    // Synchronous failures from deferred fire-and-forget callbacks stay silent too.
  }
}
