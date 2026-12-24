// Relecture : l'utilisateur montre un exemple, on en déduit les autres passages à masquer.
// Fonctions pures, partagées par l'aperçu (interface) et le traitement (Worker).
import { escape } from "./detectors/names.ts";
import { tokenRanges } from "./tokens.ts";
import type { DocColumn } from "./types.ts";

/** Passage surligné par l'utilisateur, masqué partout où le même texte apparaît. */
export interface Highlight {
  segment: number;
  start: number;
  end: number;
  /** Colonne du classeur où il a été surligné ; null pour les autres formats. */
  column: string | null;
  /** Sert d'exemple : masquer aussi les passages de même forme (colonne, ou lignes semblables du document). */
  similar: boolean;
}

export interface MaskRange {
  start: number;
  end: number;
  /** Cellule masquée en entier parce que son format n'est pas celui des exemples. */
  fallback?: boolean;
}

const EXTENSION = /\.(?:pdf|docx?|docm|xlsx?|xlsm|pptx?|pptm|odt|ods|txt|csv|rtf|jpe?g|png|tiff?|msg|eml|zip)$/i;
const SEPARATORS = /[\s\p{Pd}_.'’]+/u;
const LETTER = /[\p{L}\p{M}]/u;
const DIGIT = /\p{N}/u;
const WORD = /[\p{L}\p{N}]/u;

/** Un même « é » peut être codé en un ou deux caractères (noms de fichiers macOS). */
const literal = (s: string) => {
  const forms = [...new Set([s, s.normalize("NFC"), s.normalize("NFD")])].map(escape);
  return forms.length > 1 ? `(?:${forms.join("|")})` : (forms[0] ?? "");
};
/** Texte fixe dont les nombres varient. */
const shape = (s: string) =>
  s
    .split(/(\d+)/)
    .map((part, i) => (i % 2 ? String.raw`\d+` : literal(part)))
    .join("");

const bodyEnd = (text: string) => text.length - (EXTENSION.exec(text)?.[0].length ?? 0);

const sameClass = (a: string, b: string) => (LETTER.test(a) && LETTER.test(b)) || (DIGIT.test(a) && DIGIT.test(b));

/** Caractère qui suit ou précède une position ; certains (idéogrammes rares) occupent deux unités. */
const charAfter = (text: string, i: number) => String.fromCodePoint(text.codePointAt(i) ?? 0);
const charBefore = (text: string, i: number) => /.$/su.exec(text.slice(Math.max(0, i - 2), i))?.[0] ?? "";

/** Étend une sélection aux mots entiers, pour ne pas laisser un morceau de nom ; null si elle ne contient aucun mot. */
export function snapToWords(text: string, start: number, end: number): { start: number; end: number } | null {
  let s = start;
  let e = end;
  while (s < e && !WORD.test(charAfter(text, s))) s += charAfter(text, s).length;
  while (e > s && !WORD.test(charBefore(text, e)) && !LETTER.test(charBefore(text, e))) e -= charBefore(text, e).length;
  if (s >= e) return null;
  while (s > 0 && sameClass(charBefore(text, s), charAfter(text, s))) s -= charBefore(text, s).length;
  while (e < text.length && sameClass(charBefore(text, e), charAfter(text, e))) e += charAfter(text, e).length;
  return { start: s, end: e };
}

/** Le même texte ailleurs : « Jean Dupont », « Jean-Dupont », « JEAN_DUPONT ». */
function sameText(value: string): RegExp | null {
  const words = value.split(SEPARATORS).filter(Boolean);
  if (words.join("").length < 2) return null;
  const edge = (c: string) => (LETTER.test(c) ? String.raw`[\p{L}\p{M}]` : DIGIT.test(c) ? String.raw`\p{N}` : null);
  const before = edge(charAfter(value, 0));
  const after = edge(charBefore(value, value.length));
  return new RegExp(
    (before ? `(?<!${before})` : "") + words.map(literal).join(SEPARATORS.source) + (after ? `(?!${after})` : ""),
    "giu",
  );
}

/** Deux passages au même texte, à la casse et aux espaces près. */
export const passageKey = (s: string) => s.normalize("NFC").toLocaleLowerCase("fr").replace(/\s+/g, " ").trim();
export const samePassage = (a: string, b: string): boolean => passageKey(a) === passageKey(b);

/** Reconnaît les passages trouvés automatiquement que l'utilisateur veut laisser lisibles. */
export function keptMatcher(kept: readonly string[]): (text: string) => boolean {
  const keys = new Set(kept.map(passageKey));
  return (text) => keys.has(passageKey(text));
}

interface Rule {
  prefix: RegExp;
  suffix: RegExp | null;
  /** L'exemple va jusqu'au bout du texte, extension comprise. */
  toEnd: boolean;
  /** L'exemple est tout le texte : rien ne permet de reconnaître un passage semblable hors d'une colonne. */
  bare: boolean;
}

function learn(text: string, h: Highlight): Rule {
  const body = bodyEnd(text);
  return {
    prefix: new RegExp(`^${shape(text.slice(0, h.start))}`, "iu"),
    suffix: h.end < body ? new RegExp(`${shape(text.slice(h.end, body))}$`, "iu") : null,
    toEnd: h.end === text.length,
    bare: h.start === 0 && h.end >= body,
  };
}

/** Dans une colonne choisie, un format inconnu est masqué en entier : jamais de nom laissé en clair par erreur. */
function locateInColumn(text: string, rules: readonly Rule[]): MaskRange {
  const fallback = { start: 0, end: text.length, fallback: true };
  const start = Math.max(...rules.map((r) => r.prefix.exec(text)?.[0].length ?? -1));
  if (start < 0) return fallback;
  let body = text.slice(start, rules.some((r) => r.toEnd) ? text.length : bodyEnd(text));
  const cuts = rules
    .map((r) => (r.suffix ? (r.suffix.exec(body)?.index ?? body.length) : body.length))
    .filter((i) => i > 0);
  body = body.slice(0, Math.min(body.length, ...cuts));
  return WORD.test(body) ? { start, end: start + body.length } : fallback;
}

/** Hors classeur, seules les lignes de même début et de même fin que l'exemple sont concernées. */
function locateInText(text: string, rule: Rule): MaskRange | null {
  const start = rule.bare ? undefined : rule.prefix.exec(text)?.[0].length;
  if (start === undefined) return null;
  const body = text.slice(start, rule.toEnd ? text.length : bodyEnd(text));
  const length = rule.suffix ? rule.suffix.exec(body)?.index : body.length;
  return length && WORD.test(body.slice(0, length)) ? { start, end: start + length } : null;
}

/** Réunit les plages qui se chevauchent. */
export function merge(ranges: MaskRange[]): MaskRange[] {
  const out: MaskRange[] = [];
  for (const r of ranges.sort((a, b) => a.start - b.start || b.end - a.end)) {
    const last = out.at(-1);
    if (last && r.start < last.end) last.end = Math.max(last.end, r.end);
    else out.push({ ...r });
  }
  return out;
}

/** Coupe aux tabulations et sauts de ligne (éléments non textuels des documents) et autour des tokens déjà présents. */
function cut(text: string, ranges: readonly MaskRange[]): MaskRange[] {
  if (ranges.length === 0) return [];
  const chars = [...text.matchAll(/[\t\n\r\v\f]/g)].map((m): [number, number] => [m.index, m.index + 1]);
  const barriers = [...chars, ...tokenRanges(text)].sort((a, b) => a[0] - b[0]);
  return ranges.flatMap((r) => {
    const pieces: MaskRange[] = [];
    let start = r.start;
    for (const [s, e] of barriers) {
      if (e <= start || s >= r.end) continue;
      pieces.push({ ...r, start, end: s });
      start = e;
    }
    pieces.push({ ...r, start, end: r.end });
    return pieces
      .filter((p) => WORD.test(text.slice(p.start, p.end)))
      .map((p) => {
        const piece = text.slice(p.start, p.end);
        return { ...p, start: p.start + piece.search(/\S/), end: p.start + piece.trimEnd().length };
      });
  });
}

/** Passages à masquer dans chaque texte, triés et sans chevauchement. */
export function maskRanges(
  texts: readonly string[],
  columns: readonly DocColumn[],
  highlights: readonly Highlight[],
): MaskRange[][] {
  const out: MaskRange[][] = texts.map(() => []);
  const textOf = (i: number) => texts[i] ?? "";
  // Là où un exemple a été montré, il fait foi : la règle déduite ne s'y applique pas.
  const examples = new Set(highlights.filter((h) => h.similar).map((h) => h.segment));

  for (const h of highlights) {
    out[h.segment]?.push({ start: h.start, end: h.end });
    const re = sameText(textOf(h.segment).slice(h.start, h.end));
    if (!re) continue;
    texts.forEach((text, i) => {
      for (const m of text.matchAll(re)) out[i]?.push({ start: m.index, end: m.index + m[0].length });
    });
  }
  for (const h of highlights) {
    if (!h.similar || h.column !== null) continue;
    const rule = learn(textOf(h.segment), h);
    texts.forEach((text, i) => {
      const found = examples.has(i) ? null : locateInText(text, rule);
      if (found) out[i]?.push(found);
    });
  }
  for (const column of columns) {
    const rules = highlights.filter((h) => h.similar && h.column === column.id).map((h) => learn(textOf(h.segment), h));
    if (rules.length === 0) continue;
    for (const i of column.segments) {
      if (!examples.has(i) && textOf(i).trim()) out[i]?.push(locateInColumn(textOf(i), rules));
    }
    // Feuille sans en-tête : la première ligne a la forme des exemples, elle est masquée comme les autres.
    const header = column.headerSegment;
    if (header === null || examples.has(header)) continue;
    for (const rule of rules) {
      const found = locateInText(textOf(header), rule);
      if (found) out[header]?.push(found);
    }
  }
  return out.map((ranges, i) => cut(textOf(i), merge(ranges)));
}

/**
 * Ajoute un surlignage. Dans une colonne qui a déjà un exemple, surligner un passage déjà masqué le
 * corrige : le surlignage devient un exemple et remplace celui de la même cellule.
 */
export function addHighlight(
  highlights: readonly Highlight[],
  picked: Omit<Highlight, "similar">,
  masked: readonly MaskRange[],
): {
  highlights: Highlight[];
  added: Highlight;
  /** Peut encore être étendu aux passages semblables. */
  open: boolean;
} {
  const inColumn = (h: Highlight) => h.similar && h.column === picked.column;
  const ruled = picked.column !== null && highlights.some(inColumn);
  const corrects = ruled && masked.some((r) => picked.start < r.end && r.start < picked.end);
  const added = { ...picked, similar: corrects };
  const replaced = (h: Highlight) =>
    h.segment === picked.segment && ((h.start === picked.start && h.end === picked.end) || (corrects && inColumn(h)));
  const rest = highlights.filter((h) => !replaced(h));
  return { highlights: [...rest, added], added, open: !ruled };
}
