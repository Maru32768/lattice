// Shared mock backend and deterministic event delivery controller for multi-window e2e tests (design-review §44 slice 0).
// Single-window specs continue to use the in-page mock in setup.ts unchanged.
// shortcut: emit_to routes only to its target window (does not mirror Tauri's Any-target global listen semantics);
// listen() vs getCurrentWindow().listen() separation is enforced statically by typed wrappers in slice 1a+.
import { test as base, expect, type BrowserContext, type Page } from "@playwright/test";
import { createMockBackend, type MockBackend, type MockGlobals } from "./mock.ts";
import { NOW } from "./fixtures.ts";
import { list } from "./harness.ts";

export type DeliveryMode = "immediate" | "hold" | "drop" | { kind: "duplicate"; times: number };

export interface QueuedEvent {
  id: number;
  target: string;
  event: string;
  payload: unknown;
}

export interface DeliveredEvent {
  target: string;
  event: string;
  payload: unknown;
}

interface WindowEntry {
  label: string;
  page: Page | null;
  errors: string[];
  ready: boolean;
}

export class MultiWindowRig {
  readonly backend: MockBackend;
  readonly globals: MockGlobals = {};
  readonly delivered: DeliveredEvent[] = [];
  readonly deliveryErrors: string[] = [];
  private readonly closedErrors: string[] = [];

  private readonly context: BrowserContext;
  private readonly windows = new Map<string, WindowEntry>();
  private readonly policies = new Map<string, DeliveryMode>();
  private readonly queue: QueuedEvent[] = [];
  private readonly internalListeners = new Map<string, ((event: { payload: unknown }) => void)[]>();
  private stickies: import("../src/api.ts").Sticky[] = [];
  private nextEventId = 1;
  private deliveryChain: Promise<void> = Promise.resolve();

  constructor(context: BrowserContext) {
    this.context = context;
    this.backend = createMockBackend({
      emit: (event, payload) => {
        this.routeBroadcast(event, payload);
      },
      listen: (event: string, cb: (e: { payload: unknown }) => void) => {
        const list = this.internalListeners.get(event) ?? [];
        list.push(cb);
        this.internalListeners.set(event, list);
      },
      readStickies: () => this.stickies,
      writeStickies: (items) => {
        this.stickies = structuredClone(items);
      },
      globals: this.globals,
    });
  }

  private policyKey(target: string, event: string): string {
    return `${target}::${event}`;
  }

  /** Controls delivery for a `(target, event)` pair; `"*"` matches any target or any event. */
  setPolicy(target: string, event: string, mode: DeliveryMode) {
    this.policies.set(this.policyKey(target, event), mode);
  }

  clearPolicy(target: string, event: string) {
    this.policies.delete(this.policyKey(target, event));
  }

  private resolvePolicy(target: string, event: string): DeliveryMode {
    return (
      this.policies.get(this.policyKey(target, event)) ??
      this.policies.get(this.policyKey(target, "*")) ??
      this.policies.get(this.policyKey("*", event)) ??
      this.policies.get(this.policyKey("*", "*")) ??
      "immediate"
    );
  }

  private routeBroadcast(event: string, payload: unknown) {
    const cloned = structuredClone(payload);
    for (const cb of this.internalListeners.get(event) ?? []) {
      cb({ payload: structuredClone(cloned) });
    }
    for (const label of this.windows.keys()) {
      this.routeTo(label, event, cloned);
    }
  }

  private routeTo(target: string, event: string, payload: unknown) {
    const mode = this.resolvePolicy(target, event);
    if (mode === "drop") {
      return;
    }
    if (mode === "hold") {
      this.queue.push({ id: this.nextEventId++, target, event, payload: structuredClone(payload) });
      return;
    }
    const times = typeof mode === "object" ? mode.times : 1;
    for (let i = 0; i < times; i++) {
      this.scheduleDispatch(target, event, payload);
    }
  }

  private scheduleDispatch(target: string, event: string, payload: unknown) {
    const snapshot = structuredClone(payload);
    this.deliveryChain = this.deliveryChain.then(async () => {
      await this.dispatchNow(target, event, snapshot);
    });
  }

  private async dispatchNow(target: string, event: string, payload: unknown) {
    const entry = this.windows.get(target);
    if (!entry || !entry.ready || !entry.page || entry.page.isClosed()) {
      return;
    }
    const page = entry.page;
    try {
      await page.evaluate(([name, data]) => window.__e2e.deliverLocal(name, data), [event, payload] as const);
      this.delivered.push({ target, event, payload: structuredClone(payload) });
    } catch (e) {
      if (!page.isClosed()) {
        this.deliveryErrors.push(`${target} (${event}): ${String(e)}`);
      }
    }
  }

  /** Waits until every scheduled event (including follow-up events triggered during delivery) has settled. */
  async settle(): Promise<void> {
    let tail: Promise<void>;
    do {
      tail = this.deliveryChain;
      await tail;
    } while (tail !== this.deliveryChain);
  }

  /** Broadcasts an event as the backend (e.g. a background job or overlay command) would. */
  async emit(event: string, payload?: unknown): Promise<void> {
    this.routeBroadcast(event, payload);
    await this.settle();
  }

  /** Emits an event to one window, respecting its configured delivery policy. */
  async emitTo(target: string, event: string, payload?: unknown): Promise<void> {
    this.routeTo(target, event, payload);
    await this.settle();
  }

  /** Returns held events matching optional `target` and `event` filters, in enqueue order. */
  pending(target?: string, event?: string): QueuedEvent[] {
    return this.queue.filter((item) => (!target || item.target === target) && (!event || item.event === event));
  }

  private takeMatching(target?: string, event?: string): QueuedEvent[] {
    const taken: QueuedEvent[] = [];
    for (let i = this.queue.length - 1; i >= 0; i--) {
      const item = this.queue[i];
      if ((!target || item.target === target) && (!event || item.event === event)) {
        taken.unshift(...this.queue.splice(i, 1));
      }
    }
    return taken;
  }

  /** Delivers held events in FIFO order. */
  async deliverAll(target?: string, event?: string): Promise<number> {
    await this.settle();
    const items = this.takeMatching(target, event);
    for (const item of items) {
      this.scheduleDispatch(item.target, item.event, item.payload);
    }
    await this.settle();
    return items.length;
  }

  /** Delivers held events in reverse order (newest first). */
  async deliverReversed(target?: string, event?: string): Promise<number> {
    await this.settle();
    const items = this.takeMatching(target, event).toReversed();
    for (const item of items) {
      this.scheduleDispatch(item.target, item.event, item.payload);
    }
    await this.settle();
    return items.length;
  }

  /** Delivers selected held events in the given zero-based index order; unselected events stay queued. */
  async deliverOrder(indices: number[], target?: string, event?: string): Promise<number> {
    await this.settle();
    const matching = this.pending(target, event);
    const seen = new Set<number>();
    for (const idx of indices) {
      if (!Number.isInteger(idx) || idx < 0 || idx >= matching.length) {
        throw new Error(`deliverOrder index out of range: ${idx} (len ${matching.length})`);
      }
      if (seen.has(idx)) {
        throw new Error(`deliverOrder duplicate index: ${idx}`);
      }
      seen.add(idx);
    }
    const chosen = indices.map((idx) => matching[idx]);
    const chosenIds = new Set(chosen.map((item) => item.id));
    for (let i = this.queue.length - 1; i >= 0; i--) {
      if (chosenIds.has(this.queue[i].id)) {
        this.queue.splice(i, 1);
      }
    }
    for (const item of chosen) {
      this.scheduleDispatch(item.target, item.event, item.payload);
    }
    await this.settle();
    return chosen.length;
  }

  /** Delivers each held event `times` times to simulate duplicate delivery. */
  async deliverDuplicate(times = 2, target?: string, event?: string): Promise<number> {
    await this.settle();
    const items = this.takeMatching(target, event);
    for (const item of items) {
      for (let i = 0; i < times; i++) {
        this.scheduleDispatch(item.target, item.event, item.payload);
      }
    }
    await this.settle();
    return items.length * times;
  }

  /** Drops held events without delivering them. */
  dropPending(target?: string, event?: string): number {
    return this.takeMatching(target, event).length;
  }

  /** Opens a new window bound to the shared mock backend. */
  async openWindow(label: string, options: { storage?: Record<string, string>; waitForList?: boolean } = {}): Promise<Page> {
    if (this.windows.has(label)) {
      throw new Error(`window already open: ${label}`);
    }
    // Reserve the label synchronously before any await so concurrent openWindow calls with the same label cannot race.
    const entry: WindowEntry = { label, page: null, errors: [], ready: false };
    this.windows.set(label, entry);
    this.backend.setWindowOpen(label, true);

    let page: Page | null = null;
    try {
      page = await this.context.newPage();
      entry.page = page;
      page.on("pageerror", (e) => entry.errors.push(String(e)));
      page.on("console", (m) => {
        if (m.type() === "error") {
          entry.errors.push(m.text());
        }
      });
      page.on("close", () => {
        if (entry.errors.length > 0) {
          this.closedErrors.push(...entry.errors.map((err) => `${label}: ${err}`));
        }
        if (this.windows.get(label) === entry) {
          this.windows.delete(label);
          this.backend.setWindowOpen(label, false);
          this.dropPending(label);
        }
      });
      await page.clock.setFixedTime(NOW);

      if (options.storage) {
        await page.addInitScript((entries) => {
          for (const [k, v] of Object.entries(entries)) {
            localStorage.setItem(k, v);
          }
        }, options.storage);
      }

      await page.exposeFunction("__e2eBridgeInvoke", async (cmd: string, args: unknown) => {
        try {
          return { ok: true as const, value: await this.backend.handle(cmd, args) };
        } catch (e) {
          const unmocked = String(e).includes("unmocked");
          return { ok: false as const, error: e instanceof Error ? e.message : e, unmocked };
        }
      });

      await page.exposeFunction("__e2eBridgeEmit", async (event: string, payload: unknown) => {
        await this.emit(event, payload);
      });

      await page.exposeFunction("__e2eBridgeEmitTo", async (target: string, event: string, payload: unknown) => {
        await this.emitTo(target, event, payload);
      });

      const url = label === "main" ? "/" : `/?window=${encodeURIComponent(label)}`;
      await page.goto(url);
      entry.ready = true;
      if (options.waitForList ?? label === "main") {
        await expect(list(page).locator(".row").first()).toBeVisible({ timeout: 30_000 });
      }
      return page;
    } catch (e) {
      if (this.windows.get(label) === entry) {
        this.windows.delete(label);
        this.backend.setWindowOpen(label, false);
        this.dropPending(label);
      }
      if (page && !page.isClosed()) {
        await page.close();
      }
      throw e;
    }
  }

  /** Verifies no window encountered an unmocked command, delivery error, or page error, then closes opened pages. */
  async verifyAndClose() {
    await this.settle();
    const entries = [...this.windows.values()];
    for (const entry of entries) {
      if (entry.page && !entry.page.isClosed()) {
        expect(await entry.page.evaluate(() => window.__e2e.unmocked), `${entry.label}: unmocked commands`).toEqual([]);
      }
      expect(entry.errors, `${entry.label}: page errors`).toEqual([]);
    }
    expect(this.closedErrors, "closed window page errors").toEqual([]);
    expect(this.deliveryErrors, "event delivery errors").toEqual([]);
    for (const entry of entries) {
      if (entry.page && !entry.page.isClosed()) {
        await entry.page.close();
      }
    }
    this.windows.clear();
  }
}

export const test = base.extend<{ rig: MultiWindowRig }>({
  rig: async ({ context }, provide) => {
    const rig = new MultiWindowRig(context);
    await provide(rig);
    await rig.verifyAndClose();
  },
});

export { expect };
