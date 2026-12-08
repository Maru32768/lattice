// Typed event subscriptions separating app-wide broadcasts from window-scoped events (design-review §44 D2).
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import type { ChangeEnvelope } from "../bindings";

/** Events broadcast to every window via `AppHandle::emit`. */
export interface AppBroadcastEvents {
  "data-changed": ChangeEnvelope;
}

/** Events targeted to one specific window via `emit_to` or Tauri's window lifecycle. */
export interface WindowScopedEvents {
  "tauri://close-requested": null;
}

/** Subscribes to an app-wide broadcast event (`listen`). Window-scoped events are rejected by the type system. */
export function listenBroadcast<K extends keyof AppBroadcastEvents>(event: K, handler: (payload: AppBroadcastEvents[K]) => void): Promise<UnlistenFn> {
  return listen<AppBroadcastEvents[K]>(event, (e) => handler(e.payload));
}

/** Subscribes to an event addressed to this window (`getCurrentWindow().listen`). Broadcast events are rejected by the type system. */
export function listenWindow<K extends keyof WindowScopedEvents>(event: K, handler: (payload: WindowScopedEvents[K]) => void): Promise<UnlistenFn> {
  return getCurrentWindow().listen<WindowScopedEvents[K]>(event, (e) => handler(e.payload));
}
