/**
 * The Page view of a saved PDF. pdf.js draws each page, with its text layer for selecting. Over them
 * lies one element per run of body text (`pdf::regions`), invisible until the page overlay
 * (`src/overlay`), which sees them as any page's paragraphs, shows a translated sentence in one: the
 * element then covers the original with its text. Translation, 混在 and flipping are all the overlay's.
 * Each page has a button that asks the overlay to translate its paragraphs, or to translate them again.
 */
import { GlobalWorkerOptions, getDocument, TextLayer, type PDFDocumentProxy, type PDFPageProxy } from "pdfjs-dist";
import { bookmarkTree, headingTree, topOf, webLink, type Entry, type Target } from "./outline.ts";
import { pageAction } from "./pageAction.ts";
import { LAYOUTS, layoutOf, slotOf, turn, turnOf, wheelTurn, type Layout } from "./paging.ts";
import { paperColor, pixelsUnder } from "./paper.ts";
import { onViewport } from "./regionBox.ts";
import { widen } from "./widen.ts";
import type { OverlayLabels } from "../api.ts";

GlobalWorkerOptions.workerSrc = "/assets/pdf.worker.js";

interface Region {
  page: number;
  /** The same on all the pieces of a block broken across columns or pages. */
  block: number;
  x0: number;
  y0: number;
  x1: number;
  y1: number;
  size: number;
  text: string;
  /** `text` with its superscripts, subscripts and formulas told apart. */
  runs: { text: string; script: "sub" | "sup" | null; math: boolean; italic: boolean }[];
  /** A heading's level. */
  level: number | null;
  /** How far a translation may run past the box: the margin, at the edge of the page's text. */
  room_up: number;
  room_down: number;
  /** How far a single line may run to its sides: to its column's edges, or to what else is on the line. */
  room_left: number;
  room_right: number;
  /** The top left of the page's MediaBox in the PDF's own coordinates, which the box is measured from. */
  left: number;
  top: number;
}

/**
 * What a paragraph gives up to fit its box, in order. Japanese needs more line spacing than the 1.25 of
 * dense English, and 1.5 everywhere left many paragraphs small (one in seven at 80% or less in a long paper).
 * So spacing goes before the type drops below 90%, which it then does only for those that still spill.
 */
const FIT_STEPS = [
  ...[1, 0.95, 0.9].map((scale) => ({ scale, leading: 1.5 })),
  ...[1.45, 1.4, 1.35, 1.3, 1.25].map((leading) => ({ scale: 0.9, leading })),
  ...[0.85, 0.8, 0.75, 0.7, 0.65, 0.6, 0.55].map((scale) => ({ scale, leading: 1.25 })),
];
const RENDER_MARGIN = "1500px";
/** Canvas pixels per CSS pixel: a page's small type blurs and thickens at 1 on an ordinary display. */
const MIN_DENSITY = 2;
/** A page's canvas at most: at 400% it would take hundreds of MB, each. */
const MAX_DRAWN_WIDTH = 4096;
/** How long after its last turn WebView2 ends a wheel's scroll, with a margin: measured at 400-500 ms. */
const WHEEL_END_MS = 600;
const MIN_ZOOM = 0.5;
const MAX_ZOOM = 4;
const ZOOM_STEP = 1.1;
/** Bookmarks open down to this depth; a long PDF's whole tree would bury the top level. */
const OPEN_DEPTH = 1;
const OUTLINE_KEY = "lattice.pdfOutline";
const LAYOUT_KEY = "lattice.pdfLayout";
/** `#pages`' padding and the gap between its rows: a turned-to row sits this far below the top. */
const PAD = 8;

const percent = (v: number, of: number) => `${(v / of) * 100}%`;

/** The app's shortcuts include Enter and Space: pressing a button here is not one, unless Space is bound, which the overlay reads before the page. */
function pressButtons(e: KeyboardEvent) {
  if ((e.key === "Enter" || e.key === " ") && e.target instanceof HTMLButtonElement) {
    e.preventDefault();
    e.target.click();
  }
}

// ---- moving around the document -----------------------------------------------------------------

/** Every page, in order, once it is laid out. */
const places: { page: PDFPageProxy; host: HTMLElement; size: { height: number; convertToViewportPoint(x: number, y: number): number[] } }[] = [];

async function placeOf(doc: PDFDocumentProxy, target: Target): Promise<{ page: number; y: number } | null> {
  if ("page" in target) {
    return target;
  }
  const dest = typeof target.dest === "string" ? await doc.getDestination(target.dest) : target.dest;
  if (!Array.isArray(dest)) {
    return null;
  }
  const ref = dest[0] as number | Parameters<PDFDocumentProxy["getPageIndex"]>[0];
  const page = typeof ref === "number" ? ref : await doc.getPageIndex(ref);
  const at = places[page];
  const top = topOf(dest);
  return at ? { page, y: top == null ? 0 : (at.size.convertToViewportPoint(0, top)[1] ?? 0) } : null;
}

/** By page, and how far the view is below the gap above it, as a share of its height: a zoom or another layout moves every page. */
function whereNow() {
  const page = paged() ? readNow() : pageAt();
  const r = places[page]?.host.getBoundingClientRect();
  return { page, y: r ? (PAD - r.top) / r.height : 0 };
}

/** A history entry for each jump: back returns from a reference to the sentence that cited it. */
function jump(doc: PDFDocumentProxy, target: Target) {
  void placeOf(doc, target)
    .then((place) => {
      if (!place) {
        return;
      }
      const { host, size } = places[place.page]!;
      history.replaceState(whereNow(), "");
      if (paged()) {
        showPage(place.page);
      } else {
        scrollTo({ top: scrollTopOf(host) + (place.y / size.height) * host.clientHeight });
      }
      history.pushState(whereNow(), "");
    })
    .catch((e: unknown) => console.warn("[lattice] following a link in the PDF", e));
}

history.scrollRestoration = "manual";
addEventListener("popstate", (e) => {
  const state = e.state as ReturnType<typeof whereNow> | null;
  const host = state && places[state.page]?.host;
  if (!host) {
    return;
  }
  if (paged()) {
    showPage(state.page);
  } else {
    const r = host.getBoundingClientRect();
    scrollTo({ top: scrollY + r.top - PAD + state.y * r.height });
  }
});

// ---- pages to a screen --------------------------------------------------------------------------

let layout: Layout = "scroll";
/** A right-to-left book: its spreads read from the right, and ← turns forward. */
let rtl = false;
/**
 * The page being read in a paged layout, kept to a resize or another layout, which move every row.
 * Kept while it is in the row being read: a spread's right page would otherwise give way to its left one at each switch.
 */
let shown = 0;
const paged = () => layout !== "scroll";

/** Where to scroll to have a page's top a gap below the window's. */
const scrollTopOf = (host: HTMLElement) => host.getBoundingClientRect().top + scrollY - PAD;

/**
 * The page being read: the first that reaches past the top 15% of the window, where the overlay puts a found place.
 * In a paged layout its row does: a wide page in a narrow window can end above that line.
 */
function pageAt() {
  const line = innerHeight * 0.15;
  const n = places.findIndex(({ host }) => {
    const r = host.getBoundingClientRect();
    return (paged() ? Math.max(r.bottom, r.top + innerHeight - 2 * PAD) : r.bottom) > line;
  });
  return n < 0 ? Math.max(0, places.length - 1) : n;
}

/** `shown`, while it shares a row with the page being read. */
function readNow() {
  const at = pageAt();
  const top = (n: number) => places[n]?.host.getBoundingClientRect().top;
  return Math.abs((top(shown) ?? Infinity) - (top(at) ?? 0)) <= 1 ? shown : at;
}

function showPage(n: number) {
  const at = places[n];
  if (at) {
    scrollTo({ top: scrollTopOf(at.host) });
    shown = n;
  }
}

/** Pages side by side share a row, and so a scroll position. */
function rows() {
  const tops: number[] = [];
  for (const { host } of places) {
    const top = scrollTopOf(host);
    if (!tops.length || top > tops.at(-1)! + 1) {
      tops.push(top);
    }
  }
  return tops;
}

/**
 * The next or previous row whole, from wherever the view is.
 * shortcut: a jump the overlay makes (a find, the Reader's place, the app's scroll keys) lands between rows, and the next turn squares it up; align those too if it bothers.
 */
function turnPage(dir: 1 | -1) {
  const top = turn(rows(), scrollY, dir);
  if (top != null) {
    scrollTo({ top });
    shown = pageAt();
  }
}

/** Its row and column in a two-page layout, from the script: grid placement by itself would not mirror a right-to-left book's spreads. */
function placeSpread(host: HTMLElement, index: number) {
  const slot = slotOf(index, layout, rtl);
  host.style.gridArea = slot ? `${slot.row} / ${slot.col}` : "";
  host.dataset.col = slot ? String(slot.col) : "";
}

/** Pages to a screen are never zoomed: they fit, and zooming in switches to scrolling. */
function setLayout(next: Layout) {
  const at = paged() ? readNow() : pageAt();
  layout = next;
  document.documentElement.dataset.layout = next;
  if (paged()) {
    zoom = 1;
    document.documentElement.style.setProperty("--zoom", "1");
  }
  places.forEach(({ host }, i) => placeSpread(host, i));
  showPage(at);
  const select = document.querySelector<HTMLSelectElement>("#layout");
  if (select) {
    select.value = next;
  }
}

try {
  layout = layoutOf(localStorage.getItem(LAYOUT_KEY));
} catch {
  /* scrolling */
}
document.documentElement.dataset.layout = layout;

function showLayoutChoice(labels: Labels) {
  const select = document.createElement("select");
  select.id = "layout";
  select.ariaLabel = labels.layout;
  select.title = labels.layout;
  for (const l of LAYOUTS) {
    select.append(new Option(labels[l], l, false, l === layout));
  }
  // Chosen with the pointer, it lets go of the keys, which would otherwise change the layout instead of turning the page.
  let pointer = false;
  select.addEventListener("pointerdown", () => {
    pointer = true;
  });
  // Opened with the pointer and closed without a change, it keeps the focus with no change to let go on: the next key
  // that turns a page does. Another Esc or a modifier on its own leaves that so.
  select.addEventListener("keydown", (e) => {
    const dir = pointer && !e.ctrlKey && !e.altKey && !e.metaKey ? turnOf(e.key, e.shiftKey, rtl) : null;
    if (dir) {
      e.preventDefault();
      select.blur();
      if (paged()) {
        turnPage(dir);
      }
    } else if (!["Escape", "Shift", "Control", "Alt", "Meta"].includes(e.key)) {
      pointer = false;
    }
  });
  // WebView2 ends a wheel's scroll half a second after its last turn, which shuts a list opened in between: one
  // pressed open then opens once the wheel has ended.
  let wheeled = -Infinity;
  addEventListener("wheel", (e) => (wheeled = e.timeStamp), { capture: true, passive: true });
  const openOnceStill = () => {
    const wait = wheeled + WHEEL_END_MS - performance.now();
    if (wait > 0) {
      setTimeout(openOnceStill, wait);
    } else if (document.activeElement === select) {
      select.showPicker();
    }
  };
  select.addEventListener("mousedown", (e) => {
    if (e.button === 0 && e.timeStamp < wheeled + WHEEL_END_MS) {
      e.preventDefault();
      select.focus();
      openOnceStill();
    }
  });
  select.addEventListener("blur", () => {
    pointer = false;
  });
  select.addEventListener("change", () => {
    setLayout(layoutOf(select.value));
    // Only a choice made here is kept: a switch to scrolling to zoom is for this PDF.
    try {
      localStorage.setItem(LAYOUT_KEY, layout);
    } catch {
      /* the choice lasts for this view only */
    }
    if (pointer) {
      select.blur();
    }
  });
  // The overlay leaves it alone, as the outline.
  select.dataset.latticeUi = "1";
  document.body.prepend(select);
}

addEventListener("scrollend", () => {
  if (paged()) {
    shown = readNow();
  }
});
addEventListener("resize", () => {
  if (paged()) {
    showPage(shown);
  }
});

/** The page's links, once: not with what `forget` drops, since they are a few small elements. */
async function addLinks(doc: PDFDocumentProxy, page: PDFPageProxy, host: HTMLElement) {
  const layer = host.querySelector<HTMLElement>(".links")!;
  if (layer.dataset.done) {
    return;
  }
  layer.dataset.done = "1";
  const viewport = page.getViewport({ scale: 1 });
  for (const a of (await page.getAnnotations()) as { subtype?: string; rect: number[]; url?: string; dest?: unknown }[]) {
    const url = a.url ? webLink(a.url) : null;
    if (a.subtype !== "Link" || (!url && !a.dest)) {
      continue;
    }
    const [px0 = 0, py0 = 0, px1 = 0, py1 = 0] = a.rect;
    const [x0 = 0, y0 = 0] = viewport.convertToViewportPoint(px0, py0) as number[];
    const [x1 = 0, y1 = 0] = viewport.convertToViewportPoint(px1, py1) as number[];
    const link = document.createElement("a");
    Object.assign(link.style, {
      left: percent(Math.min(x0, x1), viewport.width),
      top: percent(Math.min(y0, y1), viewport.height),
      width: percent(Math.abs(x1 - x0), viewport.width),
      height: percent(Math.abs(y1 - y0), viewport.height),
    });
    if (url) {
      // A new tab, as for any page's link that asks for one: the PDF stays where it was.
      link.href = url;
      link.target = "_blank";
      link.title = url;
    } else {
      link.href = "#";
      link.addEventListener("click", (e) => {
        e.preventDefault();
        jump(doc, { dest: a.dest });
      });
    }
    layer.append(link);
  }
}

// ---- table of contents --------------------------------------------------------------------------

function outlineList(doc: PDFDocumentProxy, entries: Entry[], depth: number) {
  const list = document.createElement("ul");
  for (const e of entries) {
    const row = document.createElement("li");
    const item = document.createElement("button");
    item.className = "item";
    item.textContent = e.title;
    item.title = e.title;
    item.disabled = !e.target;
    item.addEventListener("click", (click) => {
      if (e.target) {
        jump(doc, e.target);
      }
      // A click by the pointer hands the keys back to the pages, to turn them from there; Enter, Space and a screen reader keep the focus here.
      if (click instanceof PointerEvent && click.pointerType !== "") {
        item.blur();
      }
    });
    if (e.items.length) {
      const sub = outlineList(doc, e.items, depth + 1);
      const fold = document.createElement("button");
      fold.className = "fold";
      fold.ariaLabel = e.title;
      const setOpen = (open: boolean) => {
        fold.ariaExpanded = String(open);
        sub.hidden = !open;
      };
      setOpen(depth < OPEN_DEPTH);
      fold.addEventListener("click", () => setOpen(sub.hidden === true));
      row.append(fold, item, sub);
    } else {
      row.append(item);
    }
    list.append(row);
  }
  return list;
}

function showOutline(doc: PDFDocumentProxy, entries: Entry[], label: string) {
  const nav = document.createElement("nav");
  nav.ariaLabel = label;
  nav.append(outlineList(doc, entries, 0));
  const toggle = document.createElement("button");
  toggle.id = "outline-toggle";
  toggle.textContent = "☰";
  toggle.ariaLabel = label;
  toggle.title = label;
  const setOpen = (open: boolean) => {
    document.body.classList.toggle("outline-open", open);
    toggle.ariaExpanded = String(open);
    try {
      localStorage.setItem(OUTLINE_KEY, open ? "1" : "0");
    } catch {
      /* the choice lasts for this view only */
    }
  };
  toggle.addEventListener("click", () => setOpen(!document.body.classList.contains("outline-open")));
  let wanted = false;
  try {
    wanted = localStorage.getItem(OUTLINE_KEY) === "1";
  } catch {
    /* closed */
  }
  const ui = document.createElement("div");
  // The overlay leaves it alone: these are controls, and the tooltip would cover them.
  ui.dataset.latticeUi = "1";
  ui.append(toggle, nav);
  ui.addEventListener("keydown", pressButtons);
  document.body.classList.add("has-outline");
  document.body.prepend(ui);
  setOpen(wanted);
}

/**
 * The labels come from the app's catalog, by the overlay's call: it is the one this webview may make.
 * shortcut: read when the document opens, so a change of language shows here after a reload; re-read on the overlay's configure if that matters.
 */
async function viewerLabels() {
  const config = (await window.__TAURI_INTERNALS__?.invoke("overlay_config").catch(() => null)) as { labels?: Partial<OverlayLabels> } | null | undefined;
  const l = config?.labels;
  return {
    outline: l?.outline || "Contents",
    translate_page: l?.translate_page || "Translate this page",
    retranslate_page: l?.retranslate_page || "Translate this page again",
    translating: l?.translating || "Translating…",
    pdf_failed: l?.pdf_failed || "This PDF cannot be opened.",
    layout: l?.pdf_layout || "Page layout",
    scroll: l?.pdf_scroll || "Scroll",
    single: l?.pdf_single || "One page",
    spread: l?.pdf_spread || "Two pages",
    cover: l?.pdf_cover || "Two pages, first page alone",
  };
}
type Labels = Awaited<ReturnType<typeof viewerLabels>>;

async function addOutline(doc: PDFDocumentProxy, regions: Region[], labels: Labels) {
  const bookmarks = await doc.getOutline().catch(() => null);
  const entries = bookmarks?.length ? bookmarkTree(bookmarks) : headingTree(regions);
  if (entries.length) {
    showOutline(doc, entries, labels.outline);
  }
}

// ---- pages --------------------------------------------------------------------------------------

/** Each region's box as a share of its page's height and width, and the room beyond it. */
type Box = { top: number; height: number; up: number; down: number; left: number; width: number; roomLeft: number; roomRight: number };
const boxes = new WeakMap<HTMLElement, Box>();

function place(el: HTMLElement, top: number, height: number) {
  el.style.top = `${top * 100}%`;
  el.style.height = `${height * 100}%`;
}

function span(el: HTMLElement, left: number, width: number) {
  el.style.left = `${left * 100}%`;
  el.style.width = `${width * 100}%`;
}

/** A translated region's shadow is 2px wide: a widened box stops this many px short of its column's edge, where a frame's line may be drawn. */
const FRAME_GAP = 3;

/** A single line too long for its box takes the rest of its line first: above and below it a frame may be drawn, which the layout does not see. */
function widenLine(el: HTMLElement, box: Box) {
  // The width is measured from the region's own box, not from a widening an earlier text was given.
  span(el, box.left, box.width);
  const page = el.parentElement?.clientWidth;
  if (!page || !(box.roomLeft || box.roomRight)) {
    return;
  }
  el.style.whiteSpace = "nowrap";
  // scrollWidth is rounded: a pixel more keeps the last character on the line.
  const need = el.scrollWidth > el.clientWidth ? el.scrollWidth - el.clientWidth + 1 : 0;
  el.style.whiteSpace = "";
  const room = (share: number) => Math.max(0, share * page - FRAME_GAP);
  const grow = widen(need, room(box.roomLeft), room(box.roomRight));
  span(el, box.left - grow.left / page, box.width + (grow.left + grow.right) / page);
}

/** Sets the box and the text's size so the text shows whole: along its line or into the margin if there is room, then smaller. */
function fit(el: HTMLElement) {
  const apply = ({ scale, leading }: (typeof FIT_STEPS)[number]) => {
    el.style.setProperty("--fit", String(scale));
    el.style.setProperty("--leading", String(leading));
  };
  apply(FIT_STEPS[0]!);
  const box = boxes.get(el);
  if (box) {
    place(el, box.top, box.height);
    widenLine(el, box);
    const over = (el.scrollHeight - el.clientHeight) / (el.parentElement?.clientHeight || 1);
    if (over > 0) {
      const up = Math.min(over, box.up);
      place(el, box.top - up, box.height + up + Math.min(over - up, box.down));
    }
  }
  for (const step of FIT_STEPS) {
    apply(step);
    if (el.scrollHeight <= el.clientHeight) {
      break;
    }
  }
}

function runNode(run: Region["runs"][number]) {
  let node: Node = document.createTextNode(run.text);
  for (const tag of [run.script, run.italic ? "i" : null]) {
    if (tag) {
      const wrap = document.createElement(tag);
      wrap.append(node);
      node = wrap;
    }
  }
  return node;
}

function regionEl(r: Region, width: number, height: number) {
  const el = document.createElement("div");
  el.className = "region";
  el.dataset.block = String(r.block);
  // A formula is a `math` element, which the overlay moves whole into a translation: the model sees a placeholder and it stays as printed.
  let formula: HTMLElement | null = null;
  for (const run of r.runs) {
    if (run.math) {
      if (!formula) {
        formula = document.createElement("math");
        el.append(formula);
      }
      formula.append(runNode(run));
    } else {
      formula = null;
      el.append(runNode(run));
    }
  }
  // What `]]` goes to, and what a screen reader calls it.
  if (r.level != null) {
    el.role = "heading";
    el.ariaLevel = String(r.level);
  }
  const box = {
    top: r.y0 / height,
    height: (r.y1 - r.y0) / height,
    up: r.room_up / height,
    down: r.room_down / height,
    left: r.x0 / width,
    width: (r.x1 - r.x0) / width,
    roomLeft: r.room_left / width,
    roomRight: r.room_right / width,
  };
  boxes.set(el, box);
  span(el, box.left, box.width);
  place(el, box.top, box.height);
  el.style.setProperty("--size", String(r.size / width));
  return el;
}

/** The canvas width that keeps a page sharp at its width on screen. */
const drawnWidth = (host: HTMLElement) => Math.min(MAX_DRAWN_WIDTH, Math.round(host.clientWidth * Math.max(devicePixelRatio, MIN_DENSITY)));

function startDrawing(page: PDFPageProxy, width: number) {
  const viewport = page.getViewport({ scale: width / page.getViewport({ scale: 1 }).width });
  const canvas = document.createElement("canvas");
  canvas.width = viewport.width;
  canvas.height = viewport.height;
  return { canvas, task: page.render({ canvas, viewport }) };
}

/** What is being drawn on each page: a page scrolled past or drawn anew stops it, or it runs on and holds its canvas. */
const drawing = new WeakMap<HTMLElement, { cancel(): void }>();
/** Each page's selectable text, once begun. It follows a zoom by itself, through `--total-scale-factor`, so a selection outlives one. */
const texts = new WeakMap<HTMLElement, { layer: TextLayer; done: Promise<unknown> }>();
/** The overlay's find and a long selection reach over every page: from then on `forget` leaves the text alone. */
let keepText = false;
let textVersion = 0;

function drawText(page: PDFPageProxy, host: HTMLElement) {
  let text = texts.get(host);
  if (!text) {
    const container = host.querySelector<HTMLElement>(".textLayer")!;
    const viewport = page.getViewport({ scale: host.clientWidth / page.getViewport({ scale: 1 }).width });
    container.style.setProperty("--total-scale-factor", String(viewport.scale));
    const layer = new TextLayer({ textContentSource: page.streamTextContent(), container, viewport });
    text = { layer, done: layer.render().then(() => void textVersion++) };
    texts.set(host, text);
  }
  return text.done;
}

let allPlaced = () => {};
/** Every page is in `places`, or none will be added. */
const placing = new Promise<void>((done) => {
  allPlaced = done;
});

/**
 * Draws the text of every page, those far from the screen too; `more` says that some came. Once, however often asked.
 * shortcut: it stays until the PDF closes, about 300 spans and 10 ms a page, so a thousand pages hold 300000 spans; drop the pages far from a selection if such PDFs turn up.
 */
function allText(more: () => void) {
  if (keepText) {
    return;
  }
  keepText = true;
  void (async () => {
    await placing;
    let told = performance.now();
    // Longer each time: a find walks all the text so far on each `more`, and on a long PDF that would hold up the typing.
    let wait = 200;
    for (const { page, host } of places) {
      // A page that fails must not cost a find the pages after it.
      await drawText(page, host).catch((e: unknown) => console.warn("[lattice] drawing a page's text", e));
      if (performance.now() - told > wait) {
        more();
        told = performance.now();
        wait *= 2;
      }
    }
    more();
  })().catch((e: unknown) => console.warn("[lattice] drawing a PDF's text", e));
}
if (window.__lattice) {
  window.__lattice.allText = allText;
  window.__lattice.textVersion = () => textVersion;
}

const wasStopped = (e: unknown) => e instanceof Error && (e.name === "RenderingCancelledException" || e.name === "AbortException");

/** Draws a page at its width on screen; again when that changes. */
async function draw(page: PDFPageProxy, host: HTMLElement) {
  const width = drawnWidth(host);
  if (!width) {
    return;
  }
  if (host.dataset.drawn === String(width)) {
    return;
  }
  drawing.get(host)?.cancel();
  host.dataset.drawn = String(width);
  const { canvas, task } = startDrawing(page, width);
  drawing.set(host, task);
  await task.promise;
  host.querySelector("canvas")?.remove();
  host.prepend(canvas);
  paintPaper(host, canvas);
  await drawText(page, host);
}

/** A translation covers the original in the colour the page is printed on there: an aside's tinted box keeps its tint. */
function paintPaper(host: HTMLElement, canvas: HTMLCanvasElement) {
  // A page drawn again keeps the colours it has.
  const unread = regionsOf(host).filter((el) => !el.style.getPropertyValue("--paper"));
  if (!unread.length) {
    return;
  }
  // Reading and counting the millions of pixels under a page's boxes takes about 60 ms. One in sixteen tells the colour as well.
  const small = document.createElement("canvas");
  small.width = Math.ceil(canvas.width / 4);
  small.height = Math.ceil(canvas.height / 4);
  const context = small.getContext("2d", { willReadFrequently: true });
  if (!context) {
    return;
  }
  // Nearest pixels: a mean of the glyphs and the paper between them is no colour of the page.
  context.imageSmoothingEnabled = false;
  context.drawImage(canvas, 0, 0, small.width, small.height);
  for (const el of unread) {
    const box = boxes.get(el);
    const under = box && pixelsUnder(box, small.width, small.height);
    if (under) {
      el.style.setProperty("--paper", paperColor(context.getImageData(...under).data) ?? "#fff");
    }
  }
}

/** A long PDF would hold hundreds of MB of canvases: only pages near the screen keep theirs. */
function forget(host: HTMLElement) {
  drawing.get(host)?.cancel();
  delete host.dataset.drawn;
  host.querySelector("canvas")?.remove();
  if (!keepText) {
    texts.get(host)?.layer.cancel();
    texts.delete(host);
    host.querySelector(".textLayer")?.replaceChildren();
    textVersion++;
  }
}

/**
 * Printing takes every page, but `forget` has dropped the canvases of those far from the screen. They go
 * in as images, one page at a time, since a long PDF's canvases would not fit in memory all at once.
 * The images stay for the next print; the page's canvas hides its image.
 */
async function imagesForPrint() {
  for (const { page, host } of places) {
    if (host.querySelector(".print-page")) {
      continue;
    }
    const { canvas, task } = startDrawing(page, drawnWidth(host));
    await task.promise;
    const blob = await new Promise<Blob | null>((done) => canvas.toBlob(done));
    if (blob) {
      const image = document.createElement("img");
      image.className = "print-page";
      image.src = URL.createObjectURL(blob);
      await image.decode();
      host.prepend(image);
    }
  }
}

/** The overlay's `window.print` is what its print key calls. */
function printAllPages() {
  const print = window.print.bind(window);
  let preparing = false;
  window.print = () => {
    if (preparing) {
      return;
    }
    preparing = true;
    document.documentElement.classList.add("preparing-print");
    void imagesForPrint()
      .catch((e: unknown) => console.warn("[lattice] preparing to print", e))
      .then(() => {
        preparing = false;
        document.documentElement.classList.remove("preparing-print");
        print();
      });
  };
}

function regionsOf(root: Element) {
  return Array.from(root.querySelectorAll<HTMLElement>(".region"));
}

/** Sets a page's button from the state of its paragraphs. */
function showPageAction(host: Element, labels: Labels) {
  const button = host.querySelector<HTMLButtonElement>(".page-act")!;
  const action = pageAction(regionsOf(host).map((r) => r.dataset.latticeBlock));
  button.dataset.action = action;
  button.disabled = action === "busy";
  button.textContent = { none: "", busy: labels.translating, redo: labels.retranslate_page, translate: labels.translate_page }[action];
}

function pageButton(host: Element) {
  const button = document.createElement("button");
  button.className = "page-act";
  button.addEventListener("click", () => {
    // A block broken across pages goes whole: a sentence ending on the next page stays under this page's box otherwise.
    const blocks = new Set(regionsOf(host).map((r) => r.dataset.block));
    const els = regionsOf(document.getElementById("pages")!).filter((r) => blocks.has(r.dataset.block));
    window.__lattice?.translateBlocks(els, button.dataset.action === "redo");
  });
  const ui = document.createElement("div");
  // The overlay leaves it alone, as the outline.
  ui.dataset.latticeUi = "1";
  ui.append(button);
  ui.addEventListener("keydown", pressButtons);
  return ui;
}

async function open(doc: PDFDocumentProxy, regions: Region[]) {
  const labels = await viewerLabels();
  rtl = (await doc.getViewerPreferences().catch(() => null))?.get("Direction") === "R2L";
  // Before the pages: a long PDF takes a while to lay out, and the choice applies to the pages placed so far.
  showLayoutChoice(labels);
  const pages = document.getElementById("pages")!;
  const drawOn = new Map<Element, () => void>();
  const pageWidths = new Map<Element, number>();
  const visible = new IntersectionObserver(
    (entries) =>
      entries.forEach((e) => {
        if (e.isIntersecting) {
          drawOn.get(e.target)?.();
        } else {
          forget(e.target as HTMLElement);
        }
      }),
    { rootMargin: RENDER_MARGIN },
  );
  const resized = new ResizeObserver((entries) =>
    entries.forEach((e) => {
      // Whatever the canvas does: it stays at `MAX_DRAWN_WIDTH` and is gone from a far page, while a find measures every kept text layer.
      const host = e.target as HTMLElement;
      // The observer's width, not `clientWidth`: reading that after the last page's write forces a layout per page on each frame of a drag.
      host.querySelector<HTMLElement>(".textLayer")!.style.setProperty("--total-scale-factor", String(e.contentRect.width / pageWidths.get(host)!));
      if (host.dataset.drawn) {
        drawOn.get(host)?.();
      }
    }),
  );
  const placed: Region[] = [];
  for (let n = 1; n <= doc.numPages; n++) {
    const page = await doc.getPage(n);
    const viewport = page.getViewport({ scale: 1 });
    const { width, height } = viewport;
    const onPage = regions.filter((r) => r.page === n - 1).map((r) => onViewport(r, viewport));
    placed.push(...onPage);
    const host = document.createElement("div");
    host.className = "page";
    host.style.aspectRatio = `${width} / ${height}`;
    host.style.setProperty("--aspect", String(width / height));
    const text = document.createElement("div");
    text.className = "textLayer";
    text.translate = false;
    const links = document.createElement("div");
    links.className = "links";
    links.translate = false;
    host.append(text, links, ...onPage.map((r) => regionEl(r, width, height)), pageButton(host));
    showPageAction(host, labels);
    const failed = (e: unknown) => wasStopped(e) || console.warn("[lattice] drawing a page", e);
    drawOn.set(host, () => {
      void draw(page, host).catch(failed);
      void addLinks(doc, page, host).catch(failed);
    });
    pageWidths.set(host, width);
    places.push({ page, host, size: viewport });
    placeSpread(host, n - 1);
    pages.append(host);
    visible.observe(host);
    resized.observe(host);
  }
  // A PDF with no headings found: `]]` goes by page.
  if (!placed.some((r) => r.level != null)) {
    places.forEach(({ host }) => {
      host.dataset.docHeading = "1";
    });
  }
  // The overlay changes a region's text and state: only ever its children and that attribute, never its style.
  // Those, and whether the overlay is on at all, decide which regions a find reads: canvases and links do not.
  const changes = new MutationObserver((records) => {
    const refit = new Set<HTMLElement>();
    const stateOn = new Set<Element>();
    for (const r of records) {
      const region = (r.target instanceof Element ? r.target : r.target.parentElement)?.closest<HTMLElement>(".region");
      if (region || r.target === document.documentElement) {
        textVersion++;
      }
      if (region) {
        if (r.type === "attributes") {
          stateOn.add(region.closest(".page")!);
        } else {
          refit.add(region);
        }
      }
    }
    refit.forEach(fit);
    stateOn.forEach((host) => showPageAction(host, labels));
  });
  changes.observe(pages, { childList: true, characterData: true, subtree: true, attributes: true, attributeFilter: ["data-lattice-block"] });
  changes.observe(document.documentElement, { attributes: true, attributeFilter: ["data-lattice-on"] });
  window.__lattice?.scrollToUnfoundText();
  await addOutline(doc, placed, labels);
}

/** A password or a broken or deleted file: the page stays empty otherwise, with no word why. */
async function showFailure(e: unknown) {
  console.warn("[lattice] opening the PDF", e);
  const message = document.createElement("p");
  message.id = "pdf-failed";
  // The overlay leaves it alone: it is in the display language already.
  message.dataset.latticeUi = "1";
  message.textContent = (await viewerLabels()).pdf_failed;
  document.getElementById("pages")!.append(message);
}

/** Pages are as wide as the window, so the browser's own zoom would change nothing on screen. */
let zoom = 1;
/** The view stays at the same point of the page being read: the pages above it grow too, and would carry it pages back. */
function setZoom(next: number) {
  if (paged()) {
    if (next <= zoom) {
      return;
    }
    setLayout("scroll");
  }
  const host = places[pageAt()]?.host;
  const before = host?.getBoundingClientRect();
  zoom = Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, next));
  document.documentElement.style.setProperty("--zoom", String(zoom));
  if (host && before) {
    const after = host.getBoundingClientRect();
    scrollTo({ top: scrollY + after.top - (before.top / before.height) * after.height });
  }
}
let lastWheel = -Infinity;
addEventListener(
  "wheel",
  (e) => {
    if (e.ctrlKey) {
      e.preventDefault();
      setZoom(zoom * (e.deltaY < 0 ? ZOOM_STEP : 1 / ZOOM_STEP));
      return;
    }
    if (!paged() || e.defaultPrevented || (e.target instanceof Element && e.target.closest("nav"))) {
      return;
    }
    e.preventDefault();
    const wheel = wheelTurn(lastWheel, e.timeStamp, e.deltaX, e.deltaY);
    lastWheel = wheel.last;
    if (wheel.dir) {
      turnPage(wheel.dir);
    }
  },
  { passive: false },
);
addEventListener("keydown", (e) => {
  // No Ctrl+- to zoom out: that is the app's 下に分割, which the overlay forwards before this sees it.
  const next = !e.ctrlKey ? null : e.key === "+" || e.key === "=" ? zoom * ZOOM_STEP : e.key === "0" ? 1 : null;
  if (next != null) {
    e.preventDefault();
    setZoom(next);
    return;
  }
  // composedPath: the overlay's find field is in a shadow root.
  const target = e.composedPath()[0];
  const typing = target instanceof Element && target.closest("input, textarea, select, nav, [contenteditable]:not([contenteditable=false])");
  if (!paged() || e.defaultPrevented || e.isComposing || e.ctrlKey || e.altKey || e.metaKey || typing) {
    return;
  }
  const dir = turnOf(e.key, e.shiftKey, rtl);
  if (dir) {
    e.preventDefault();
    turnPage(dir);
  }
});

printAllPages();

const here = location.pathname;
const regionsFetch = fetch(`${here}/layout`).then((r): Promise<Region[]> => (r.ok ? (r.json() as Promise<Region[]>) : Promise.resolve([])));
getDocument({
  url: `${here}/file`,
  disableRange: true,
  disableStream: true,
  wasmUrl: new URL("/assets/wasm/", location.href).href,
  cMapUrl: new URL("/assets/cmaps/", location.href).href,
  cMapPacked: true,
})
  .promise.then(async (doc) => open(doc, await regionsFetch))
  .catch(showFailure)
  .finally(allPlaced);
