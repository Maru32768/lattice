// Window-level TanStack Query provider and backend data-sync lifecycle (design-review §44 D2).
import { createContext, useContext, useEffect, useEffectEvent, useState, type ReactNode } from "react";
import { QueryClientProvider } from "@tanstack/react-query";
import { api } from "../api";
import type { ChangeEnvelope, Mutated } from "../bindings";
import { fireAndForget } from "../lib/fireAndForget";
import { createQueryClient } from "./client";
import type { BannerErrorSink } from "./errors";
import { listenBroadcast } from "./events";
import { markDataSyncReady } from "./gate";
import { ChangeCoordinator } from "./sync";
import { clearFeedIcons, feedIconChanged } from "../ui/Favicon";

const CoordinatorContext = createContext<ChangeCoordinator | null>(null);
const BannerSinkContext = createContext<{ setSink: (sink: BannerErrorSink | null) => void } | null>(null);
const RETRY_DELAYS_MS = [200, 1000, 3000];

/** Registers the app-level banner handler for uncaught `useMutation` errors (`errorDisplay: "banner"` default). */
export function useRegisterBannerError(sink: BannerErrorSink): void {
  const ctx = useContext(BannerSinkContext);
  const handle = useEffectEvent(sink);
  useEffect(() => {
    ctx?.setSink((error) => handle(error));
    return () => ctx?.setSink(null);
  }, [ctx]);
}

export function useApplyChange(): (envelope: ChangeEnvelope) => void {
  const coordinator = useContext(CoordinatorContext);
  if (!coordinator) {
    throw new Error("useApplyChange must be used inside DataProvider");
  }
  return (envelope: ChangeEnvelope) => {
    coordinator.applyChange(envelope, { immediate: true });
  };
}

/** Applies the `ChangeEnvelope` attached to a mutating command response and returns its payload `value`. */
export function useCommitMutation() {
  const applyChange = useApplyChange();
  return <T,>(task: Promise<Mutated<T>>): Promise<T> =>
    task.then((res) => {
      applyChange(res.change);
      return res.value;
    });
}

export function DataProvider({ children }: { children: ReactNode }) {
  const [{ queryClient, coordinator, bannerSink }] = useState(() => {
    let sink: BannerErrorSink | null = null;
    const qc = createQueryClient({
      onMutationError: (error) => {
        sink?.(error);
      },
    });
    const coord = new ChangeCoordinator(qc, {
      onFeedIconChanged: (id) => (id === null ? clearFeedIcons() : feedIconChanged(id)),
    });
    // Do not keep a QueryCache listener active from StrictMode's discarded first initializer run; attach in the effect.
    coord.detach();
    return {
      queryClient: qc,
      coordinator: coord,
      bannerSink: {
        setSink: (next: BannerErrorSink | null) => {
          sink = next;
        },
      },
    };
  });

  useEffect(() => {
    coordinator.attach();
    let cancelled = false;
    let unlisten: (() => void) | null = null;
    let retryTimer: ReturnType<typeof setTimeout> | null = null;

    const subscribe = async (attempt: number): Promise<void> => {
      try {
        const stop = await listenBroadcast("data-changed", (envelope) => {
          coordinator.applyChange(envelope);
        });
        if (cancelled) {
          stop();
          return;
        }
        unlisten = stop;
        if (attempt === 0) {
          await api
            .syncToken()
            .then((token) => {
              if (!cancelled) {
                coordinator.seedToken(token);
              }
            })
            .catch(() => {});
          if (!cancelled) {
            markDataSyncReady();
          }
        } else {
          // Subscription recovered after an earlier failure: reconcile any changes missed in between.
          fireAndForget(coordinator.reconcile(() => api.syncToken()));
        }
      } catch {
        // Unblock initial reads even if live event subscription failed, and keep retrying in the background.
        if (!cancelled) {
          markDataSyncReady();
          const delay = RETRY_DELAYS_MS[Math.min(attempt, RETRY_DELAYS_MS.length - 1)] ?? 3000;
          retryTimer = setTimeout(() => {
            retryTimer = null;
            if (!cancelled) {
              void subscribe(attempt + 1);
            }
          }, delay);
        }
      }
    };
    void subscribe(0);

    const onReturn = () => {
      if (document.visibilityState === "visible") {
        fireAndForget(coordinator.reconcile(() => api.syncToken()));
      }
    };
    const onFocus = () => {
      fireAndForget(coordinator.reconcile(() => api.syncToken()));
    };
    window.addEventListener("focus", onFocus);
    document.addEventListener("visibilitychange", onReturn);

    return () => {
      cancelled = true;
      if (retryTimer !== null) {
        clearTimeout(retryTimer);
      }
      window.removeEventListener("focus", onFocus);
      document.removeEventListener("visibilitychange", onReturn);
      unlisten?.();
      coordinator.detach();
    };
  }, [coordinator]);

  return (
    <QueryClientProvider client={queryClient}>
      <BannerSinkContext.Provider value={bannerSink}>
        <CoordinatorContext.Provider value={coordinator}>{children}</CoordinatorContext.Provider>
      </BannerSinkContext.Provider>
    </QueryClientProvider>
  );
}
