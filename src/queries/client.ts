// Per-window TanStack Query client defaults for local IPC data (design-review §44 D2).
import { QueryClient } from "@tanstack/react-query";

export function createQueryClient(): QueryClient {
  return new QueryClient({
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
