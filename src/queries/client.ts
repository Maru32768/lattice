// Per-window TanStack Query client defaults for local IPC data (design-review §44 D2).
import { MutationCache, QueryClient } from "@tanstack/react-query";
import { routeMutationError, type BannerErrorSink } from "./errors.ts";

export interface QueryClientOptions {
  /** Banner sink for uncaught mutations unless opted out via `meta: { errorDisplay: "inline" | "silent" }`. */
  onMutationError?: BannerErrorSink;
}

export function createQueryClient(options: QueryClientOptions = {}): QueryClient {
  const mutationCache = options.onMutationError
    ? new MutationCache({
        onError: (error, _variables, _context, mutation) => {
          routeMutationError(error, mutation.meta?.errorDisplay, options.onMutationError!);
        },
      })
    : undefined;
  return new QueryClient({
    mutationCache,
    defaultOptions: {
      queries: {
        // Local Tauri IPC works offline; keep fetched data resident and fresh until a semantic change invalidates it.
        networkMode: "always",
        staleTime: Infinity,
        gcTime: Infinity,
        retry: false,
      },
      mutations: {
        networkMode: "always",
        retry: false,
      },
    },
  });
}
