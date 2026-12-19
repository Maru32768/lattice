import assert from "node:assert/strict";
import { test } from "node:test";
import { JSDOM } from "jsdom";
import type { ReadingPlace } from "../lib/places.ts";
import { attachPagedReading, codePointAt, pageOfRect, type PageAnchor } from "./paged.ts";

test("codePointAt selects a whole character from either half of a surrogate pair", () => {
  const data = "a😀b";
  assert.deepEqual(codePointAt(data, 0), [0, 1]);
  assert.deepEqual(codePointAt(data, 1), [1, 3]);
  assert.deepEqual(codePointAt(data, 2), [1, 3]);
  assert.deepEqual(codePointAt(data, 3), [3, 4]);
});

test("pageOfRect accounts for scrolling and fractional column widths", () => {
  const width = 392.75;
  const start = 10 - 40 * width;
  assert.equal(pageOfRect({ left: 10 }, start, width), 40);
  assert.equal(pageOfRect({ left: 9.99 }, start, width), 39);
  assert.equal(pageOfRect({ left: 9 }, 10, width), -1);
});

test("paged reading restores, follows resize and turns, and keeps its anchor only while paged", (t) => {
  const { window } = new JSDOM(
    '<main class="m-paged"><section><p data-block="1"></p><p data-block="2"></p><p data-block="3"></p></section><footer></footer></main>',
  );
  t.after(() => window.close());
  const { document } = window;
  const observed = new Set<Element>();
  let resize: () => void;
  Object.assign(globalThis, {
    window,
    document,
    getComputedStyle: window.getComputedStyle.bind(window),
    NodeFilter: window.NodeFilter,
    ResizeObserver: class {
      constructor(callback: () => void) {
        resize = callback;
      }
      observe(el: Element) {
        observed.add(el);
      }
      disconnect() {
        observed.clear();
      }
    },
  });

  const main = document.querySelector("main")!;
  const text = document.querySelector("section")!;
  const marks = document.querySelector("footer")!;
  const Rect = window.DOMRect as typeof DOMRect;
  let width = 100.5;
  Object.defineProperty(main, "scrollWidth", { get: () => Math.round(3 * width) });
  main.getBoundingClientRect = () => new Rect(0, 0, width, 200);
  for (const [i, el] of [...text.children].entries()) {
    Object.assign(el, { getClientRects: () => [new Rect(i * width - main.scrollLeft, 0, width, 100)] });
  }
  const folios: { at: number; of: number }[] = [];
  const bars: boolean[] = [];
  const saved = new Map<string, ReadingPlace | null>([["5", { block: 2, text: "B", at: 0, t: 1 }]]);
  const anchorRef: { current: PageAnchor | null } = { current: null };
  const seeking: { current: number | null } = { current: null };
  const attach = () =>
    attachPagedReading({
      main,
      text,
      marks,
      id: 5,
      blocks: ["A", "B", "C"].map((text, i) => ({ id: i + 1, text })),
      mode: "mixed",
      percent: 70,
      hasFlips: false,
      places: { get: (key) => saved.get(key) ?? undefined, set: (key, place) => saved.set(key, place) },
      anchorRef,
      seeking,
      setFolio: (f) => folios.push(f),
      setBar: (visible) => bars.push(visible),
    });
  const scroll = (left: number) => {
    main.scrollLeft = left;
    main.dispatchEvent(new window.Event("scroll"));
  };

  const stop = attach();
  assert.deepEqual([...observed], [main, text]);
  assert.equal(marks.children.length, 3);
  assert.deepEqual(folios, [{ at: 1, of: 3 }]);
  assert.equal(main.scrollLeft, width);
  width = 152.25;
  resize!();
  assert.equal(main.scrollLeft, width);
  seeking.current = 2;
  scroll(2 * width);
  assert.equal(saved.get("5")?.block, 3);
  assert.equal(seeking.current, null);
  assert.deepEqual(bars, []);
  scroll(width + 5);
  assert.equal(saved.get("5")?.block, 3);
  Object.defineProperty(document, "visibilityState", { value: "hidden" });
  document.dispatchEvent(new window.Event("visibilitychange"));
  assert.equal(saved.get("5")?.block, 2);
  assert.deepEqual(bars, [false]);

  stop();
  assert.equal(observed.size, 0);
  assert.equal(marks.children.length, 0);
  assert.equal(anchorRef.current?.el, text.children[1]);
  scroll(0);
  document.dispatchEvent(new window.Event("visibilitychange"));
  assert.equal(saved.get("5")?.block, 2);
  const detach = attach();
  assert.equal(main.scrollLeft, width);
  main.classList.remove("m-paged");
  detach();
  assert.equal(anchorRef.current, null);
});
