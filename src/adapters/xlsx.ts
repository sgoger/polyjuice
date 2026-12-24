// Adaptateur .xlsx (SpreadsheetML brut) : chaînes partagées et chaînes inline uniquement.
// Formules, nombres, dates, booléens, noms de feuilles, styles, graphiques et macros ne sont jamais touchés.
import { t } from "../i18n/index.ts";
import { passageKey } from "../engine/highlight.ts";
import type { Adapter, Doc, DocColumn, ReadOptions } from "../engine/types.ts";
import { inspectXlsx } from "./inspect.ts";
import {
  contentWarnings,
  externalTargets,
  readParagraphParts,
  writeParagraphParts,
  type ParagraphLocator,
  type ParagraphState,
  type PartSpec,
} from "./ooxml/common.ts";
import { collect, SHEET } from "./ooxml/runs.ts";
import { childElements, elementsNS, NS, parseXml, type Element } from "./ooxml/xml.ts";
import { OoxmlPackage } from "./ooxml/zip.ts";

const SST = "xl/sharedStrings.xml";
const SHEET_RE = /^xl\/worksheets\/sheet\d+\.xml$/;
const byNumber = (a: string, b: string) => a.localeCompare(b, "en", { numeric: true });

/** « AB12 » → « AB » ; index de colonne (0 = A) → lettres. */
const lettersOf = (ref: string) => /^[A-Z]+/.exec(ref)?.[0] ?? "";
function columnLetters(index: number): string {
  let s = "";
  for (let n = index + 1; n > 0; n = Math.floor((n - 1) / 26)) s = String.fromCharCode(65 + ((n - 1) % 26)) + s;
  return s;
}

const child = (el: Element, local: string) => childElements(el).find((c) => c.localName === local) ?? null;

interface CellInfo {
  column: string;
  type: string;
  formula: boolean;
  /** Index de chaîne partagée (t="s"). */
  sst: number | null;
  /** Élément `is` (t="inlineStr"). */
  inline: Element | null;
  value: string;
}

function cellsOf(sheet: Element | ReturnType<typeof parseXml>["doc"], sstTexts: readonly string[]): CellInfo[][] {
  const rows: CellInfo[][] = [];
  for (const row of elementsNS(sheet, NS.s, "row")) {
    let col = 0;
    const cells: CellInfo[] = [];
    for (const c of childElements(row).filter((e) => e.localName === "c")) {
      const ref = c.getAttribute("r");
      const column = ref ? lettersOf(ref) : columnLetters(col);
      col++;
      const type = c.getAttribute("t") ?? "n";
      const v = child(c, "v")?.textContent ?? "";
      const is = type === "inlineStr" ? child(c, "is") : null;
      const sst = type === "s" && /^\d+$/.test(v) ? Number(v) : null;
      const value = sst !== null ? (sstTexts[sst] ?? "") : is ? collect(is, SHEET).text : v;
      cells.push({ column, type, formula: !!child(c, "f"), sst, inline: is, value });
    }
    rows.push(cells);
  }
  return rows;
}

async function read(file: ArrayBuffer, options?: ReadOptions): Promise<Doc> {
  const pkg = await OoxmlPackage.open(file);
  const names = pkg.names();
  if (!names.includes("xl/workbook.xml")) throw new Error(t().xlsx.notWorkbook);
  const warnings: string[] = [];
  const sheets = names.filter((n) => SHEET_RE.test(n)).sort(byNumber);
  const specs: PartSpec[] = [];
  if (names.includes(SST)) specs.push({ name: SST, kind: "cell", paragraphs: (d) => elementsNS(d, NS.s, "si") });
  for (const name of sheets) specs.push({ name, kind: "cell", paragraphs: (d) => elementsNS(d, NS.s, "is") });
  const { segments, state } = await readParagraphParts(pkg, SHEET, specs, warnings);

  const listed = await listSheets(pkg);
  const sheetNames = new Map((listed ?? []).flatMap((s) => (s.part ? [[s.part, s.name] as const] : [])));
  const { columns, usage } = listColumns(state, segments, sheets, sheetNames);
  const wanted = new Set((options?.columns ?? []).map(passageKey).filter(Boolean));
  if (wanted.size) warnings.push(...markColumns(segments, columns, usage, wanted));

  warnings.push(...contentWarnings(pkg, "xl"));
  const { comments, notes, peopleList } = await inspectXlsx(pkg);
  if (comments + notes) {
    warnings.push(t().xlsx.comments(comments + notes));
  } else if (peopleList) {
    warnings.push(t().xlsx.peopleList);
  }

  const notices = await externalTargets(pkg);
  for (const sheet of sheets) {
    const part = state.parts.get(sheet);
    if (!part) continue;
    for (const c of elementsNS(part.parsed.doc, NS.s, "c")) {
      // Valeur calculée (en cache) d'une formule texte : jamais modifiée, signalée si sensible.
      const v = c.getAttribute("t") === "str" ? child(c, "v")?.textContent : null;
      if (v?.trim()) notices.push({ text: v, where: t().xlsx.formulaResult });
    }
    for (const local of ["oddHeader", "oddFooter", "evenHeader", "evenFooter", "firstHeader", "firstFooter"]) {
      for (const el of elementsNS(part.parsed.doc, NS.s, local)) {
        const text = el.textContent ?? "";
        if (text.trim()) notices.push({ text, where: t().xlsx.headerFooter });
      }
    }
  }
  if (names.some((n) => n.startsWith("xl/pivotCache/"))) {
    warnings.push(t().xlsx.pivotTables);
  }
  if (names.some((n) => n.startsWith("xl/externalLinks/"))) {
    warnings.push(t().xlsx.externalLinks);
  }
  for (const { name } of listed ?? []) if (name) notices.push({ text: name, where: t().xlsx.sheetName });
  if (!listed) warnings.push(t().xlsx.workbookUnreadable);
  return { format: "xlsx", outputExtension: "xlsx", segments, warnings, notices, columns, state };
}

/** Feuilles du classeur : nom affiché dans Excel et fichier ; null si le classeur est illisible. */
async function listSheets(pkg: OoxmlPackage): Promise<{ name: string; part: string | undefined }[] | null> {
  const targets = new Map<string | null, string>();
  try {
    const rels = parseXml(await pkg.readText("xl/_rels/workbook.xml.rels"));
    for (const rel of elementsNS(rels.doc, NS.rel, "Relationship"))
      targets.set(rel.getAttribute("Id"), (rel.getAttribute("Target") ?? "").replace(/^\/?(?:xl\/)?/, "xl/"));
  } catch {
    targets.clear();
  }
  try {
    const wb = parseXml(await pkg.readText("xl/workbook.xml"));
    return elementsNS(wb.doc, NS.s, "sheet").map((s) => ({
      name: s.getAttribute("name") ?? "",
      part: targets.get(s.getAttributeNS(NS.r, "id")),
    }));
  } catch {
    return null;
  }
}

/** Colonnes de chaque feuille (en-tête = première ligne non vide) et, pour chaque segment, celles qui l'utilisent. */
function listColumns(
  state: ParagraphState,
  segments: Doc["segments"],
  sheets: readonly string[],
  names: ReadonlyMap<string, string>,
): { columns: DocColumn[]; usage: Map<number, Set<string>> } {
  const sstTexts = state.parts.get(SST)?.paragraphs.map((p) => collect(p, SHEET).text) ?? [];
  const byLocator = new Map(
    segments.map((s, i) => [`${(s.locator as ParagraphLocator).part}#${(s.locator as ParagraphLocator).index}`, i]),
  );
  const columns: DocColumn[] = [];
  const usage = new Map<number, Set<string>>();
  for (const sheet of sheets) {
    const part = state.parts.get(sheet);
    if (!part) continue;
    const inlineIndex = new Map(part.paragraphs.map((p, i) => [p, i]));
    const segmentOf = (c: CellInfo) =>
      c.sst !== null
        ? byLocator.get(`${SST}#${c.sst}`)
        : c.inline
          ? byLocator.get(`${sheet}#${inlineIndex.get(c.inline) ?? -1}`)
          : undefined;
    const rows = cellsOf(part.parsed.doc, sstTexts);
    const headerIndex = rows.findIndex((r) => r.some((c) => c.value.trim() !== ""));
    const headers = new Map((rows[headerIndex] ?? []).filter((c) => !c.formula).map((c) => [c.column, c]));
    const cells = new Map<string, Set<number>>();
    rows.forEach((row, i) => {
      for (const c of row) {
        const segment = segmentOf(c);
        if (segment === undefined) continue;
        const id = `${sheet}!${c.column}`;
        usage.set(segment, (usage.get(segment) ?? new Set()).add(id));
        if (c.formula) continue;
        const found = cells.get(c.column) ?? new Set();
        cells.set(c.column, i > headerIndex ? found.add(segment) : found);
      }
    });
    for (const [letters, found] of cells) {
      const header = headers.get(letters);
      columns.push({
        id: `${sheet}!${letters}`,
        letters,
        header: header?.value.trim() ?? "",
        headerSegment: (header && segmentOf(header)) ?? null,
        sheet: names.get(sheet) ?? "",
        segments: [...found],
      });
    }
  }
  return { columns, usage };
}

/**
 * « Masquer toute la colonne » : sur chaque feuille, les cellules texte des colonnes dont l'en-tête
 * correspond sont marquées `wholeCell`.
 */
function markColumns(
  segments: Doc["segments"],
  columns: readonly DocColumn[],
  usage: ReadonlyMap<number, ReadonlySet<string>>,
  wanted: ReadonlySet<string>,
): string[] {
  const marked = new Set(columns.filter((c) => wanted.has(passageKey(c.header))).flatMap((c) => c.segments));
  for (const i of marked) {
    const segment = segments[i];
    if (segment) segment.wholeCell = true;
  }
  // Chaînes partagées marquées et utilisées par des cellules de plusieurs colonnes.
  const shared = [...marked].filter((i) => (usage.get(i)?.size ?? 0) > 1).length;
  return shared ? [t().xlsx.sharedStrings(shared)] : [];
}

export const xlsxAdapter: Adapter = {
  extensions: ["xlsx"],
  read,
  write: writeParagraphParts,
};
