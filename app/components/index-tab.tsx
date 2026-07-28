// Numbered card tab ("01", "02", …). Call createIndexTab() once per page render;
// each tab() call numbers the next rendered card.
export function createIndexTab() {
  let i = 0;
  return function tab() {
    return (
      <span className="pointer-events-none absolute right-4 top-4 rounded-md border border-line bg-bg px-2 py-0.5 font-display text-xs text-accent">
        {String(++i).padStart(2, '0')}
      </span>
    );
  };
}
