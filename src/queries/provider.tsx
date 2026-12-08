// Window-level TanStack Query provider and backend data-sync lifecycle (design-review §44 D2).
import { createContext, useContext, useEffect, useState, type ReactNode } from "react";
import { QueryClientProvider } from "@tanstack/react-query";
import { api } from "../api";
import type { ChangeEnvelope, Mutated } from "../bindings";
import { createQueryClient } from "./client";
import { listenBroadcast } from "./events";
import { ChangeCoordinator } from "./sync";

interface DataContextValue {
  coordinator: ChangeCoordinator;
  /** True once `data-changed` subscription is established so initial queries cannot miss concurrent changes. */
  syncReady: boolean;
}

const DataContext = createContext<DataContextValue | null>(null);

export function useDataSyncReady(): boolean {
  const ctx = useContext(DataContext);
  if (!ctx) {
    throw new Error("useDataSyncReady must be used inside DataProvider");
  }
  return ctx.syncReady;
}

export function useApplyChange(): (envelope: ChangeEnvelope) => void {
  const ctx = useContext(DataContext);
  if (!ctx) {
    throw new Error("useApplyChange must be used inside DataProvider");
  }
  return (envelope: ChangeEnvelope) => {
    ctx.coordinator.applyChange(envelope, { immediate: true });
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
  const [{ queryClient, coordinator }] = useState(() => {
    const qc = createQueryClient();
    const coord = new ChangeCoordinator(qc);
    // Do not keep a QueryCache listener active from StrictMode's discarded first initializer run; attach in the effect.
    coord.detach();
    return { queryClient: qc, coordinator: coord };
  });
  const [syncReady, setSyncReady] = useState(false);

  useEffect(() => {
    coordinator.attach();
    let cancelled = false;
    let unlisten: (() => void) | null = null;

    const start = async () => {
      const stop = await listenBroadcast("data-changed", (envelope) => {
        coordinator.applyChange(envelope);
      });
      if (cancelled) {
        stop();
        return;
      }
      unlisten = stop;
      await api
        .syncToken()
        .then((token) => {
          if (!cancelled) {
            coordinator.seedToken(token);
          }
        })
        .catch(() => {});
      if (!cancelled) {
        setSyncReady(true);
      }
    };
    void start();

    const onReturn = () => {
      if (document.visibilityState === "visible") {
        void coordinator.reconcile(() => api.syncToken()).catch(() => {});
      }
    };
    const onFocus = () => {
      void coordinator.reconcile(() => api.syncToken()).catch(() => {});
    };
    window.addEventListener("focus", onFocus);
    document.addEventListener("visibilitychange", onReturn);

    return () => {
      cancelled = true;
      window.removeEventListener("focus", onFocus);
      document.removeEventListener("visibilitychange", onReturn);
      unlisten?.();
      coordinator.detach();
    };
  }, [coordinator]);

  return (
    <QueryClientProvider client={queryClient}>
      <DataContext.Provider value={{ coordinator, syncReady }}>{children}</DataContext.Provider>
    </QueryClientProvider>
  );
}
