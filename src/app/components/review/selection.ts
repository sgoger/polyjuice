/** Ligne affichée ; `data-segment` porte l'indice de son segment. */
const rowOf = (n: Node) => (n instanceof Element ? n : n.parentElement)?.closest<HTMLElement>("[data-segment]") ?? null;

/** Texte sélectionné, limité à la ligne où la sélection a commencé ; null hors du document affiché. */
export function selectedPassage(): { segment: number; start: number; end: number } | null {
  const selection = getSelection();
  if (!selection || selection.isCollapsed || !selection.anchorNode) return null;
  const row = rowOf(selection.anchorNode);
  if (!row) return null;
  const range = selection.getRangeAt(0).cloneRange();
  if (rowOf(range.startContainer) !== row) range.setStart(row, 0);
  if (rowOf(range.endContainer) !== row) range.setEnd(row, row.childNodes.length);
  const before = document.createRange();
  before.selectNodeContents(row);
  before.setEnd(range.startContainer, range.startOffset);
  const start = before.toString().length;
  return { segment: Number(row.dataset.segment), start, end: start + range.toString().length };
}
