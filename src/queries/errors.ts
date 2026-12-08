// Three-way error reporting policy for mutations (design-review §44 D2):
// - "banner" (default): user-initiated mutations report failures to the app-level alert banner.
// - "inline": forms that display errors next to their controls suppress the app-level banner via `meta: { errorDisplay: "inline" }`.
// - "silent": background work should use `fireAndForget` directly rather than `useMutation`, or opt out with `meta: { errorDisplay: "silent" }`.

export type ErrorDisplay = "banner" | "inline" | "silent";

export interface MutationMeta extends Record<string, unknown> {
  errorDisplay?: ErrorDisplay;
}

declare module "@tanstack/react-query" {
  interface Register {
    mutationMeta: MutationMeta;
  }
}

export type BannerErrorSink = (error: unknown) => void;

/** Routes an uncaught mutation failure according to its `errorDisplay` policy (defaults to `"banner"`). */
export function routeMutationError(error: unknown, display: ErrorDisplay | undefined, reportBanner: BannerErrorSink): void {
  if ((display ?? "banner") === "banner") {
    reportBanner(error);
  }
}
