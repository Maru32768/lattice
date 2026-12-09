import { memo, useEffect, useRef, useState } from "react";
import { api, type Block } from "../api";
import { useT } from "../i18n";
import { Kbd } from "../ui/Icon";
import { BlockView, ImageFallback, Sentences } from "./BlockView";
import type { Piece } from "./mixed";

/** A block to scroll to and mark: a search hit or a chat citation. `seq` re-triggers the scroll. */
export interface Focus {
  block: number;
  label: string;
  terms: string[];
  tone: "hit" | "cite";
  /** The block is a summary's source: the Reader opens its summary, to show both together. */
  summary?: boolean;
  seq: number;
}

/** Stored copy only (as a data: URL, loaded when scrolled near); the app never loads remote images.
 * `imagesJob` changes when the download job progresses, so a block still showing the link retries. */
function ImageBlock({ block, imagesJob }: { block: Block; imagesJob?: string }) {
  const ref = useRef<HTMLElement>(null);
  const [url, setUrl] = useState<string | null>(null);
  useEffect(() => {
    const el = ref.current;
    if (!el || url) {
      return;
    }
    const io = new IntersectionObserver(
      (entries) => {
        if (!entries.some((e) => e.isIntersecting)) {
          return;
        }
        io.disconnect();
        api.articleImage(block.id).then(setUrl, () => {});
      },
      { rootMargin: "600px" },
    );
    io.observe(el);
    return () => io.disconnect();
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- a new imagesJob is the retry trigger
  }, [block.id, imagesJob, url]);
  return (
    <figure className="image" ref={ref}>
      {url ? <img src={url} alt={block.text} title={block.text || undefined} /> : <ImageFallback block={block} />}
    </figure>
  );
}

/**
 * One block of the Reader, memoized: hovering a sentence or flipping one changes only its own block's
 * props (`shownKey`, `popPiece`), so a long article does not re-render every block per mouse move.
 */
export const ReaderBlock = memo(function ReaderBlock({
  b,
  pieces: ps,
  shownKey,
  popPiece,
  pending,
  focused,
  marker,
  imagesJob,
  bilingual,
  onFlip,
  onHover,
  onLeave,
  onKeepPop,
}: {
  b: Block;
  pieces: Piece[];
  /** Per piece, "1" when it shows its translation. */
  shownKey: string;
  popPiece: number | null;
  pending: boolean;
  focused?: Focus;
  marker?: string;
  imagesJob?: string;
  /** 対訳: a translated block shows its original and its translation together, and does not flip. */
  bilingual: boolean;
  onFlip: (b: Block, piece?: number) => void;
  onHover: (block: number, piece: number) => void;
  onLeave: () => void;
  onKeepPop: () => void;
}) {
  const t = useT();
  const shown = (j: number) => shownKey[j] === "1";
  const pair = bilingual && b.translation != null;
  const has = b.translation != null && !pair;
  const translated = ps.some((p, j) => p.translation != null && shown(j));
  const popped = popPiece == null ? undefined : ps[popPiece];
  const popShown = popPiece != null && shown(popPiece);
  const label = translated ? t("reader.flipToOriginal") : t("reader.flipToTranslation");
  return (
    <div
      id={`b-${b.id}`}
      className={`blk ${b.kind}${has ? " flip" : ""}`}
      data-focus-tone={focused?.tone}
      tabIndex={has ? 0 : undefined}
      aria-description={has ? t("reader.flipHint") : undefined}
      onKeyDown={
        has
          ? (e) => {
              if (e.key === "Enter" && e.target === e.currentTarget) {
                e.preventDefault();
                onFlip(b);
              }
            }
          : undefined
      }
    >
      {has ? (
        <button className={`mk ${translated ? "ja" : "en"}`} onClick={() => onFlip(b)} aria-label={label} title={label}>
          <i />
        </button>
      ) : (
        pending && (
          <span className="mk pend" aria-hidden="true" title={t("reader.waiting")}>
            <i />
          </span>
        )
      )}
      {focused && <div className="blk-label">{focused.label}</div>}
      {pair ? (
        <div className="bi">
          <BlockView
            block={b}
            marker={marker}
            image={null}
            body={<Sentences block={b} pieces={ps} shown={() => false} ts={focused?.terms} sentence={() => ({})} />}
          />
          <div className="bi-tr">
            <BlockView
              block={b}
              marker={marker}
              image={null}
              body={<Sentences block={b} pieces={ps} shown={() => true} ts={focused?.terms} sentence={() => ({})} />}
            />
          </div>
        </div>
      ) : (
        <BlockView
          block={b}
          marker={marker}
          image={<ImageBlock block={b} imagesJob={imagesJob} />}
          body={
            <Sentences
              block={b}
              pieces={ps}
              shown={shown}
              ts={focused?.terms}
              sentence={(j) => ({ onMouseEnter: () => onHover(b.id, j), onMouseLeave: onLeave })}
            />
          }
        />
      )}
      {popped?.translation != null && (
        <div
          className="pop"
          role="tooltip"
          onClick={() => {
            // Letting go after selecting in the tooltip is a click on it too, and flipping would take the selection away.
            if (window.getSelection()?.isCollapsed !== false) {
              onFlip(b, popPiece!);
            }
          }}
          onMouseEnter={onKeepPop}
          onMouseLeave={onLeave}
        >
          <div className="pop-h">
            <span>{popShown ? t("reader.original") : t("reader.translated")}</span>
            <span className="r">{t.rich("reader.flipPop", { kbd: <Kbd>Enter</Kbd> })}</span>
          </div>
          {popShown ? b.text.slice(popped.start, popped.end) : popped.translation}
        </div>
      )}
    </div>
  );
});
