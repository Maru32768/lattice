import { expect, type Page } from "@playwright/test";

export interface RenderReport {
  commits: number;
  counts: Record<string, number>;
  byKey: Record<string, Record<string, number>>;
  error: string | null;
}

interface FiberLike {
  tag: number;
  flags: number;
  key: string | null;
  type: unknown;
  stateNode?: unknown;
  child: FiberLike | null;
  sibling: FiberLike | null;
  alternate: FiberLike | null;
}

interface DevToolsHookLike {
  onCommitFiberRoot?: (id: unknown, root: { current: FiberLike }, ...rest: unknown[]) => unknown;
}

interface RenderProbeState {
  commits: number;
  counts: Record<string, number>;
  byKey: Record<string, Record<string, number>>;
  error: string | null;
  lastCommitAt: number;
  mountedVerified: Record<string, boolean>;
  installed: boolean;
}

declare global {
  interface Window {
    __REACT_DEVTOOLS_GLOBAL_HOOK__?: DevToolsHookLike;
    __renderProbe?: RenderProbeState;
  }
}

/**
 * Hooks React's DevTools `onCommitFiberRoot` in the page to count committed component renders by name
 * and fiber key without touching app source or Vite transforms.
 */
export async function installRenderProbe(page: Page): Promise<void> {
  const result = await page.evaluate(() => {
    if (window.__renderProbe?.installed) {
      return "already";
    }
    const hook = window.__REACT_DEVTOOLS_GLOBAL_HOOK__;
    if (!hook) {
      return "no-hook";
    }
    const state: RenderProbeState = {
      commits: 0,
      counts: {},
      byKey: {},
      error: null,
      lastCommitAt: performance.now(),
      mountedVerified: {},
      installed: true,
    };
    window.__renderProbe = state;
    const prev = hook.onCommitFiberRoot;

    const nameOf = (fiber: FiberLike): string | null => {
      const t = fiber.type as
        | { displayName?: string; name?: string; type?: { displayName?: string; name?: string }; render?: { displayName?: string; name?: string } }
        | ((...args: unknown[]) => unknown)
        | null
        | undefined;
      if (typeof t === "function") {
        return (t as { displayName?: string; name?: string }).displayName || t.name || null;
      }
      if (t && typeof t === "object") {
        const inner = t.type || t.render;
        return t.displayName || inner?.displayName || inner?.name || null;
      }
      return null;
    };

    const visit = (fiber: FiberLike) => {
      const alt = fiber.alternate;
      const tag = fiber.tag;
      // FunctionComponent (0), ClassComponent (1), ForwardRef (11), MemoComponent (14), SimpleMemoComponent (15); PerformedWork = 1.
      if ((tag === 0 || tag === 1 || tag === 11 || tag === 14 || tag === 15) && (fiber.flags & 1) !== 0) {
        const name = nameOf(fiber) ?? "?";
        state.counts[name] = (state.counts[name] ?? 0) + 1;
        if (fiber.key !== null) {
          let map = state.byKey[name];
          if (!map) {
            map = {};
            state.byKey[name] = map;
          }
          map[fiber.key] = (map[fiber.key] ?? 0) + 1;
        }
      }
      if (alt === null || fiber.child !== alt.child) {
        for (let c = fiber.child; c; c = c.sibling) {
          visit(c);
        }
      }
    };

    hook.onCommitFiberRoot = function (id, root, ...rest) {
      state.commits++;
      state.lastCommitAt = performance.now();
      try {
        visit(root.current);
      } catch (e) {
        state.error = String(e);
      }
      return prev?.call(this, id, root, ...rest);
    };
    return "ok";
  });

  if (result === "no-hook") {
    throw new Error("__REACT_DEVTOOLS_GLOBAL_HOOK__ is missing; render probe requires the Vite dev server with React Refresh");
  }
}

/** Returns the set of component names currently mounted under `#root`. */
export async function mountedComponents(page: Page): Promise<Record<string, number>> {
  return page.evaluate(() => {
    const container = document.getElementById("root") as (HTMLElement & Record<string, unknown>) | null;
    if (!container) {
      throw new Error("#root element not found");
    }
    const key = Object.keys(container).find((k) => k.startsWith("__reactContainer$"));
    if (!key) {
      throw new Error("React container fiber key not found on #root");
    }
    const rawRoot = container[key] as FiberLike;
    // __reactContainer$ points at the initial HostRoot fiber; FiberRoot.current tracks the latest committed tree.
    const rootFiber = (rawRoot.stateNode as { current?: FiberLike } | null | undefined)?.current ?? rawRoot;
    const present: Record<string, number> = {};

    const nameOf = (fiber: FiberLike): string | null => {
      const t = fiber.type as
        | { displayName?: string; name?: string; type?: { displayName?: string; name?: string }; render?: { displayName?: string; name?: string } }
        | ((...args: unknown[]) => unknown)
        | null
        | undefined;
      if (typeof t === "function") {
        return (t as { displayName?: string; name?: string }).displayName || t.name || null;
      }
      if (t && typeof t === "object") {
        const inner = t.type || t.render;
        return t.displayName || inner?.displayName || inner?.name || null;
      }
      return null;
    };

    const stack: FiberLike[] = [rootFiber];
    while (stack.length > 0) {
      const fiber = stack.pop()!;
      const tag = fiber.tag;
      if (tag === 0 || tag === 1 || tag === 11 || tag === 14 || tag === 15) {
        const name = nameOf(fiber);
        if (name) {
          present[name] = (present[name] ?? 0) + 1;
        }
      }
      for (let c = fiber.child; c; c = c.sibling) {
        stack.push(c);
      }
    }
    return present;
  });
}

/** Guards against silent 0-render passes caused by renaming a component. */
export async function assertMounted(page: Page, names: string[]): Promise<void> {
  const present = await mountedComponents(page);
  for (const name of names) {
    expect(present[name] ?? 0, `expected ${name} to be mounted before measuring renders`).toBeGreaterThan(0);
  }
  await page.evaluate((verified) => {
    const p = window.__renderProbe;
    if (p) {
      for (const n of verified) {
        p.mountedVerified[n] = true;
      }
    }
  }, names);
}

/**
 * Waits until React commits have been idle for `quietMs` starting no earlier than `minSinceMs`
 * (in page `performance.now()` time). Throws if commits never settle within `timeoutMs`.
 */
export async function waitForQuiet(page: Page, quietMs = 350, timeoutMs = 5_000, minSinceMs = 0): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const idleFor = await page.evaluate((since) => {
      const p = window.__renderProbe;
      if (!p) {
        throw new Error("render probe not installed");
      }
      return performance.now() - Math.max(p.lastCommitAt, since);
    }, minSinceMs);
    if (idleFor >= quietMs) {
      return;
    }
    await page.waitForTimeout(Math.min(100, Math.max(25, Math.ceil(quietMs - idleFor))));
  }
  throw new Error(`React commits did not settle for ${quietMs}ms within ${timeoutMs}ms`);
}

export async function resetRenderCounts(page: Page): Promise<void> {
  await page.evaluate(() => {
    const p = window.__renderProbe;
    if (!p) {
      throw new Error("render probe not installed");
    }
    p.commits = 0;
    p.counts = {};
    p.byKey = {};
    p.error = null;
  });
}

export async function readRenderCounts(page: Page): Promise<RenderReport> {
  return page.evaluate(() => {
    const p = window.__renderProbe;
    if (!p) {
      throw new Error("render probe not installed");
    }
    return { commits: p.commits, counts: { ...p.counts }, byKey: structuredClone(p.byKey), error: p.error };
  });
}

/** Measures committed renders during `action`, waiting for commits to settle both before and after `action` finishes. */
export async function measureRenders(page: Page, action: () => Promise<void>, quietMs = 350): Promise<RenderReport> {
  await waitForQuiet(page, quietMs);
  await resetRenderCounts(page);
  await action();
  const afterActionAt = await page.evaluate(() => performance.now());
  await waitForQuiet(page, quietMs, 5_000, afterActionAt);
  const report = await readRenderCounts(page);
  expect(report.error, "render probe error").toBeNull();
  return report;
}

export async function expectZeroRenders(page: Page, report: RenderReport, names: string[], context: string): Promise<void> {
  const verified = await page.evaluate(() => window.__renderProbe?.mountedVerified ?? {});
  const unverified = names.filter((n) => !verified[n]);
  expect(unverified, `${context}: assertMounted() must verify each watched component before expecting 0 renders`).toEqual([]);
  const nonZero = names.filter((n) => (report.counts[n] ?? 0) > 0).map((n) => `${n}=${report.counts[n]}`);
  expect(nonZero, `${context}: expected 0 renders for ${names.join(", ")}`).toEqual([]);
}
