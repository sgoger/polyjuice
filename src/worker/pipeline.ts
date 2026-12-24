// Enchaînement adaptateur → moteur → adaptateur pour les trois onglets.
// Indépendant du Worker : testé directement en Node.
import JSZip from "jszip";
import { t } from "../i18n/index.ts";
import {
  ANONYMIZE_EXTENSIONS,
  refusalMessage,
  RESTORE_EXTENSIONS,
  signatureProblem,
  SPREADSHEET_EXTENSIONS,
} from "../adapters/formats.ts";
import { adapterFor, extensionOf } from "../adapters/index.ts";
import { detectSegment, resolveOverlaps } from "../engine/detect.ts";
import { NameMatcher, parseNames } from "../engine/detectors/names.ts";
import { documentNer, type NerProvider } from "../engine/detectors/ner.ts";
import { keptMatcher, maskRanges } from "../engine/highlight.ts";
import { MappingStore, parseMapping, serializeMapping, sha256Hex } from "../engine/mapping.ts";
import { finalSpans, replaceDetections } from "../engine/replace.ts";
import {
  anonymizeReportMarkdown,
  buildAnonymizeReport,
  buildRestoreReport,
  checkReportMarkdown,
  contextAround,
  restoreReportMarkdown,
  type CheckRow,
  type Context,
} from "../engine/report.ts";
import { emptyInventory, restoreText } from "../engine/restore.ts";
import type { Adapter, Detection, Doc, Format } from "../engine/types.ts";
import {
  EngineError,
  type AnonymizeParams,
  type AnonymizeResult,
  type CheckParams,
  type CheckResult,
  type OutputFile,
  type PreviewParams,
  type PreviewResult,
  type RestoreParams,
  type RestoreResult,
} from "./protocol.ts";

export interface PipelineContext {
  progress(done: number, total: number): void;
  checkCancelled(): void;
  /** Fournit le modèle NER chargé (le charge au besoin). */
  getNer?: () => Promise<NerProvider>;
}

const MIME: Record<string, string> = {
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  pdf: "application/pdf",
  docm: "application/vnd.ms-word.document.macroEnabled.12",
  pptm: "application/vnd.ms-powerpoint.presentation.macroEnabled.12",
  xlsm: "application/vnd.ms-excel.sheet.macroEnabled.12",
  md: "text/markdown;charset=utf-8",
  txt: "text/plain;charset=utf-8",
  json: "application/json",
  zip: "application/zip",
};

/** Nombre de segments entre deux messages de progression. */
const PROGRESS_EVERY = 25;

export const baseName = (fileName: string): string => fileName.replace(/\.[^./\\]+$/, "");

const encode = (s: string): ArrayBuffer => new TextEncoder().encode(s).buffer;

function output(name: string, data: ArrayBuffer): OutputFile {
  return { name, mime: MIME[extensionOf(name)] ?? "application/octet-stream", data };
}

/** Archive ZIP (à plat) des fichiers produits, construite localement dans le Worker. */
async function archive(name: string, files: readonly OutputFile[]): Promise<OutputFile> {
  const zip = new JSZip();
  for (const f of files) zip.file(f.name, f.data, { createFolders: false });
  const out = await zip.generateAsync({ type: "uint8array", compression: "DEFLATE" });
  return output(name, out.buffer.slice(out.byteOffset, out.byteOffset + out.byteLength) as ArrayBuffer);
}

function resolveAdapter(fileName: string): { format: Format; adapter: Adapter } {
  const found = adapterFor(fileName);
  if (!found) {
    const ext = extensionOf(fileName);
    throw new EngineError(
      "UnsupportedFormat",
      ext ? refusalMessage(fileName, ANONYMIZE_EXTENSIONS) : t().pipeline.noExtension,
    );
  }
  return found;
}

const isSpreadsheet = (format: Format) => (SPREADSHEET_EXTENSIONS as readonly string[]).includes(format);

async function readDoc(
  fileName: string,
  adapter: Adapter,
  file: ArrayBuffer,
  columns?: readonly string[],
): Promise<Doc> {
  // Contenu qui ne correspond pas à l'extension (.doc renommé en .docx…) : message explicite.
  const problem = signatureProblem(fileName, new Uint8Array(file, 0, Math.min(8, file.byteLength)));
  if (problem) throw new EngineError("InvalidDocument", problem);
  try {
    return await adapter.read(file, columns ? { columns } : undefined);
  } catch (e) {
    if (e instanceof EngineError) throw e;
    throw new EngineError("InvalidDocument", t().pipeline.unreadable(e instanceof Error ? e.message : String(e)));
  }
}

/** Résultats de l'IA sur le dernier document, en mémoire seulement : après la relecture, `anonymize` ne la relance pas. */
let lastNer: { file: string; model: string; found: Map<string, Detection[]> } | null = null;

function remembering(ner: NerProvider, file: string): NerProvider {
  if (lastNer?.file !== file || lastNer.model !== ner.model) lastNer = { file, model: ner.model, found: new Map() };
  const { found } = lastNer;
  return {
    id: ner.id,
    model: ner.model,
    load: (onProgress) => ner.load(onProgress),
    detect: async (text) => {
      const known = found.get(text);
      if (known) return known;
      // Rend la main au Worker : sans cela, une demande d'arrêt n'est lue qu'à la fin de l'analyse.
      await new Promise((resolve) => setTimeout(resolve, 0));
      const detected = await ner.detect(text);
      found.set(text, detected);
      return detected;
    },
  };
}

/**
 * Fournisseur NER pour tout le document : une première passe analyse chaque segment (la progression
 * couvre alors deux passes), cf. `documentNer` pour le sort des organisations.
 */
async function nerFor(
  enabled: boolean,
  doc: Doc,
  format: Format,
  file: string,
  ctx: PipelineContext,
): Promise<NerProvider | null> {
  // NER toujours désactivée sur les classeurs (§3).
  if (!enabled || isSpreadsheet(format)) return null;
  if (!ctx.getNer) throw new EngineError("NerUnavailable", t().pipeline.nerUnavailable);
  const ner = remembering(await ctx.getNer(), file);
  const total = doc.segments.length;
  return documentNer(
    ner,
    doc.segments.map((s) => s.text),
    (i) => {
      if (i % PROGRESS_EVERY === 0) {
        ctx.checkCancelled();
        ctx.progress(i, 2 * total);
      }
    },
  );
}

/** Progression de la passe de détection, qui suit la passe NER éventuelle. */
function detectProgress(ctx: PipelineContext, ner: NerProvider | null, i: number, total: number): void {
  if (ner) ctx.progress(total + i, 2 * total);
  else ctx.progress(i, total);
}

/** Éléments signalés par l'adaptateur (cibles de liens, codes de champ, noms de feuilles…) qui contiennent une détection. */
async function sensitiveNotices(doc: Doc, names: NameMatcher): Promise<{ text: string; where: string }[]> {
  const out: { text: string; where: string }[] = [];
  for (const n of doc.notices ?? []) {
    const found = await detectSegment({ locator: null, text: n.text, kind: "body" }, { names });
    if (found.length > 0) out.push(n);
  }
  return out;
}

async function noticeWarnings(doc: Doc, names: NameMatcher): Promise<string[]> {
  const counts = new Map<string, number>();
  for (const n of await sensitiveNotices(doc, names)) counts.set(n.where, (counts.get(n.where) ?? 0) + 1);
  return [...counts].map(([where, n]) => t().pipeline.notice(where, n));
}

// ---------------------------------------------------------------------------

/** Texte du document, colonnes et détections automatiques : même lecture, donc mêmes indices que `anonymize`. */
export async function preview(params: PreviewParams, ctx: PipelineContext): Promise<PreviewResult> {
  const { format, adapter } = resolveAdapter(params.fileName);
  const doc = await readDoc(params.fileName, adapter, params.file);
  const ner = await nerFor(params.ner, doc, format, await sha256Hex(params.file), ctx);
  const segments: PreviewResult["segments"] = [];
  for (const s of doc.segments) {
    const auto = (await detectSegment(s, { ner })).map(({ start, end }) => ({ start, end }));
    segments.push({ text: s.text, auto });
  }
  return { segments, columns: doc.columns ?? [] };
}

/** Passages ajoutés à la relecture, avec les sources existantes : le format du mapping ne change pas. */
function highlightDetections(doc: Doc, params: AnonymizeParams): Detection[][] {
  if (!params.highlights?.length) return [];
  const texts = doc.segments.map((s) => s.text);
  return maskRanges(texts, doc.columns ?? [], params.highlights).map((ranges, i) =>
    ranges.map(({ start, end, fallback }) => ({
      start,
      end,
      text: texts[i]?.slice(start, end) ?? "",
      type: "PERSON" as const,
      source: fallback ? ("columns" as const) : ("names" as const),
      score: 1,
    })),
  );
}

/** Une chaîne partagée masquée par la règle d'une colonne l'est aussi dans les autres colonnes qui l'utilisent. */
function sharedWarnings(doc: Doc, params: AnonymizeParams, highlighted: readonly Detection[][]): string[] {
  const ruled = new Set(params.highlights?.filter((h) => h.similar).map((h) => h.column));
  const uses = new Map<number, number>();
  const masked = new Set<number>();
  for (const { id, headerSegment, segments } of doc.columns ?? []) {
    for (const i of new Set([...segments, ...(headerSegment === null ? [] : [headerSegment])])) {
      uses.set(i, (uses.get(i) ?? 0) + 1);
      if (ruled.has(id) && highlighted[i]?.length && !doc.segments[i]?.wholeCell) masked.add(i);
    }
  }
  const shared = [...masked].filter((i) => (uses.get(i) ?? 0) > 1).length;
  return shared ? [t().xlsx.sharedStrings(shared)] : [];
}

export async function anonymize(params: AnonymizeParams, ctx: PipelineContext): Promise<AnonymizeResult> {
  const { format, adapter } = resolveAdapter(params.fileName);
  const existing = params.mapping ? parseMapping(params.mapping) : null;
  const doc = await readDoc(params.fileName, adapter, params.file, isSpreadsheet(format) ? params.columns : undefined);
  const sha256 = await sha256Hex(params.file);
  const ner = await nerFor(params.ner, doc, format, sha256, ctx);
  const names = new NameMatcher(parseNames(params.names));
  const highlighted = highlightDetections(doc, params);
  const highlightedTexts = (params.highlights ?? []).map(
    (h) => doc.segments[h.segment]?.text.slice(h.start, h.end) ?? "",
  );
  const isKept = keptMatcher(params.kept ?? []);
  const source = { name: params.fileName, sha256, format };
  const nerInfo = ner
    ? { enabled: true, provider: ner.id, model: ner.model }
    : { enabled: false, provider: null, model: null };
  const store = existing ? MappingStore.reuse(existing, source, nerInfo) : MappingStore.create(source, nerInfo);

  const contexts = new Map<string, Context>();
  const total = doc.segments.length;
  for (const [i, segment] of doc.segments.entries()) {
    if (i % PROGRESS_EVERY === 0) {
      ctx.checkCancelled();
      detectProgress(ctx, ner, i, total);
    }
    const auto = (await detectSegment(segment, { names, ner })).filter(
      (d) => d.source === "columns" || !isKept(d.text),
    );
    const added = highlighted[i] ?? [];
    const detections = added.length ? resolveOverlaps(segment.text, [...auto, ...added]) : auto;
    if (detections.length === 0) continue;
    const r = await replaceDetections(segment.text, detections, store);
    segment.text = r.text;
    segment.edits = r.edits;
    finalSpans(r.edits).forEach((span, k) => {
      const token = r.tokens[k]?.token;
      if (token && !contexts.has(token)) contexts.set(token, contextAround(r.text, span.start, span.end));
    });
  }
  ctx.checkCancelled();
  ctx.progress(total, total);

  // PDF : réécriture du fichier d'origine si elle est sûre (sinon seul le .md est produit).
  const original = adapter.writeOriginal ? await adapter.writeOriginal(doc) : null;
  ctx.checkCancelled();
  const noticed = new NameMatcher([...names.terms, ...highlightedTexts]);
  const warnings = [
    ...(original?.warnings ?? []),
    ...doc.warnings,
    ...sharedWarnings(doc, params, highlighted),
    ...(await noticeWarnings(doc, noticed)),
  ];
  store.setWarnings(warnings);
  const mapping = store.toMapping();
  const data = await adapter.write(doc);
  const report = buildAnonymizeReport(params.fileName, format, mapping, contexts, warnings);
  const reportMarkdown = anonymizeReportMarkdown(report);
  const base = baseName(params.fileName);
  const main = output(`${base}.anonymise.${doc.outputExtension}`, data);
  // PDF réécrit : le .pdf est le document principal, le .md l'accompagne (aussi dans l'archive).
  const document = original?.data ? output(`${base}.anonymise.${original.extension}`, original.data) : main;
  const alternate = original?.data ? main : undefined;
  const mappingFile = output(`${base}.json`, encode(serializeMapping(mapping)));
  const reportFile = output(`${base}.report.md`, encode(reportMarkdown));
  return {
    document,
    ...(alternate ? { alternate } : {}),
    mapping: mappingFile,
    report: reportFile,
    archive: await archive(
      `${base}.polyjuice.zip`,
      alternate ? [document, alternate, mappingFile] : [document, mappingFile],
    ),
    reportMarkdown,
    summary: report,
    warnings,
  };
}

export async function check(params: CheckParams, ctx: PipelineContext): Promise<CheckResult> {
  const { format, adapter } = resolveAdapter(params.fileName);
  const doc = await readDoc(params.fileName, adapter, params.file);
  const ner = await nerFor(params.ner, doc, format, await sha256Hex(params.file), ctx);
  const names = new NameMatcher(parseNames(params.names));
  const rows: CheckRow[] = [];
  const total = doc.segments.length;
  for (const [i, segment] of doc.segments.entries()) {
    if (i % PROGRESS_EVERY === 0) {
      ctx.checkCancelled();
      detectProgress(ctx, ner, i, total);
    }
    for (const d of await detectSegment({ ...segment, wholeCell: false }, { names, ner })) {
      rows.push({
        text: d.text,
        type: d.type,
        source: d.source,
        kind: segment.kind,
        context: contextAround(segment.text, d.start, d.end),
      });
    }
  }
  ctx.progress(total, total);
  const notices = await sensitiveNotices(doc, names);
  const report = { fileName: params.fileName, rows, notices, warnings: [...doc.warnings] };
  return { report, reportMarkdown: checkReportMarkdown(report), warnings: report.warnings };
}

export async function restore(params: RestoreParams, ctx: PipelineContext): Promise<RestoreResult> {
  // PDF (lu seulement) : on restaure le fichier converti, pas l'original.
  if (!(RESTORE_EXTENSIONS as readonly string[]).includes(extensionOf(params.fileName)))
    throw new EngineError("UnsupportedFormat", refusalMessage(params.fileName, RESTORE_EXTENSIONS));
  const { adapter } = resolveAdapter(params.fileName);
  const doc = await readDoc(params.fileName, adapter, params.file);
  const mapping = parseMapping(params.mapping);
  const inventory = emptyInventory();
  const total = doc.segments.length;
  for (const [i, segment] of doc.segments.entries()) {
    if (i % PROGRESS_EVERY === 0) {
      ctx.checkCancelled();
      ctx.progress(i, total);
    }
    const r = restoreText(segment.text, mapping.entities, inventory);
    if (r.edits.length === 0) continue;
    segment.text = r.text;
    segment.edits = r.edits;
  }
  ctx.progress(total, total);
  const data = await adapter.write(doc);
  const warnings = [...doc.warnings];
  const report = buildRestoreReport(params.fileName, mapping, inventory.found, inventory.unknown, warnings);
  const reportMarkdown = restoreReportMarkdown(report);
  const base = baseName(params.fileName).replace(/\.anonymise$/, "");
  return {
    document: output(`${base}.restaure.${doc.outputExtension}`, data),
    report: output(`${base}.restauration.md`, encode(reportMarkdown)),
    reportMarkdown,
    summary: report,
    unknownTokens: report.unknown.map((u) => u.token),
    warnings,
  };
}
