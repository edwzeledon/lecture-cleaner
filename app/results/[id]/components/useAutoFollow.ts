import { useEffect, useRef } from 'react';

/**
 * Auto-follow the active row, but only within the rail's own scroller —
 * never the document. `Element.scrollIntoView` walks every scrollable
 * ancestor including the viewport, so on a page where the rail sits below
 * the fold (mobile) or beside content the user is reading (desktop), each
 * scene boundary would yank the whole page. Instead we find the nearest
 * ancestor tagged `data-rail-scroller` (see RailTabs.tsx) and scroll only
 * that box, by the minimal amount needed to bring the row into view —
 * mirroring `scrollIntoView`'s `block: 'nearest'` semantics without the
 * viewport side effect.
 *
 * Runs on every change of `dep` (typically the active scene index), and
 * also on mount — which covers the panel-remount case when a search query
 * is cleared and the tab body swaps back in.
 */
export function useAutoFollow<T extends HTMLElement>(dep: unknown) {
  const ref = useRef<T | null>(null);

  useEffect(() => {
    const el = ref.current;
    if (!el) return;

    const scroller = el.closest<HTMLElement>('[data-rail-scroller]');
    if (!scroller) return;

    // Row position relative to the scroller's own content box, independent
    // of any positioned ancestors between them (offsetTop would break if
    // one were introduced later).
    const elRect = el.getBoundingClientRect();
    const scrollerRect = scroller.getBoundingClientRect();
    const rowTop = elRect.top - scrollerRect.top + scroller.scrollTop;
    const rowBottom = rowTop + elRect.height;

    const viewTop = scroller.scrollTop;
    const viewBottom = viewTop + scroller.clientHeight;

    let top: number | null = null;
    if (rowTop < viewTop) {
      // Row starts above the visible range — scroll up just enough to
      // reveal its top edge.
      top = rowTop;
    } else if (rowBottom > viewBottom) {
      // Row ends below the visible range — scroll down just enough to
      // reveal its bottom edge.
      top = rowBottom - scroller.clientHeight;
    }
    // else: already fully visible — no-op, matching 'nearest'.

    if (top !== null) {
      scroller.scrollTo({ top, behavior: window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' });
    }
  }, [dep]);

  return ref;
}
