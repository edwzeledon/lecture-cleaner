// Numbered card tab ("01", "02", …).
//
// Two consumers, two numbering strategies, one span:
//   • `createIndexTab()` — sequential by render order. Right for the upload page,
//     where every card always renders, so the sequence is stable by construction.
//   • `<IndexTab n={…} />` — a fixed number. Right for the results page, whose
//     cards render conditionally: counting by render order there made the same
//     card change number between visits (audit P4).
// The number is decorative on every surface — it is a visual motif, not content.
// Left exposed, it ran into the following text for screen readers ("03Failed
// while writing the review script").
export function IndexTab({ n }: { n: number }) {
  return (
    <span
      aria-hidden="true"
      className="pointer-events-none absolute right-4 top-4 rounded-md border border-line bg-bg px-2 py-0.5 font-display text-xs text-accent"
    >
      {String(n).padStart(2, '0')}
    </span>
  );
}

// Call createIndexTab() once per page render; each tab() call numbers the next
// rendered card.
export function createIndexTab() {
  let i = 0;
  return function tab() {
    return <IndexTab n={++i} />;
  };
}
