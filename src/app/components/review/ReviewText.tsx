import { useEffect, useMemo, useRef, useState } from "react";
import { normalize, resolveOverlaps } from "../../../engine/detect.ts";
import { NameMatcher, parseNames } from "../../../engine/detectors/names.ts";
import {
  addHighlight,
  keptMatcher,
  maskRanges,
  samePassage,
  snapToWords,
  type Highlight,
  type MaskRange,
} from "../../../engine/highlight.ts";
import { isToken } from "../../../engine/tokens.ts";
import type { Detection } from "../../../engine/types.ts";
import type { PreviewResult } from "../../../worker/protocol.ts";
import { useT } from "../../messages/index.ts";
import type { Corrections } from "./corrections.ts";
import { MarkedText, type Found } from "./MarkedText.tsx";
import { selectedPassage } from "./selection.ts";

/** Lignes affichées d'un coup : un classeur peut en avoir des milliers. */
const PAGE = 200;

const BUTTON = "rounded-md border border-slate-300 bg-white px-3 py-1 text-sm font-medium hover:bg-slate-50";

interface Props {
  doc: PreviewResult;
  workbook: boolean;
  names: string;
  /** Avancement de l'IA, ou null quand il n'y a rien à attendre. */
  status: string | null;
  value: Corrections;
  onChange: (c: Corrections) => void;
}

export function ReviewText({ doc, workbook, names, status, value, onChange }: Props) {
  const m = useT().anonymize.review;
  const { segments, columns } = doc;
  const [columnId, setColumnId] = useState((columns.find((c) => c.segments.length > 0) ?? columns[0])?.id ?? null);
  const [onlyUnknown, setOnlyUnknown] = useState(false);
  const [limit, setLimit] = useState(PAGE);
  /** Dernier surlignage, tant que l'extension aux passages semblables n'est ni acceptée ni refusée. */
  const [asking, setAsking] = useState<Highlight | null>(null);
  /** Un surlignage finit par un clic, qui ne doit pas basculer le passage bleu sous la souris. */
  const dragged = useRef(false);

  const texts = useMemo(() => segments.map((s) => s.text), [segments]);
  const masks = useMemo(() => maskRanges(texts, columns, value.highlights), [texts, columns, value.highlights]);
  const found = useFound(segments, names, value.kept);
  const column = columns.find((c) => c.id === columnId);
  const scope = useMemo(
    () =>
      (column
        ? [...new Set([...(column.headerSegment === null ? [] : [column.headerSegment]), ...column.segments])]
        : segments.map((_, i) => i)
      ).filter((i) => texts[i]?.trim()),
    [column, segments, texts],
  );

  const extended = useMemo(
    () => (asking ? value.highlights.map((h) => (h === asking ? { ...h, similar: true } : h)) : null),
    [asking, value.highlights],
  );
  const extendedMasks = useMemo(
    () => (extended ? maskRanges(texts, columns, extended) : null),
    [extended, texts, columns],
  );
  const gained = extendedMasks ? scope.filter((i) => !sameRanges(extendedMasks[i], masks[i])) : [];

  const isWhole = (header: string) => header !== "" && value.columns.some((c) => samePassage(c, header));
  const wholeColumn = !!column && isWhole(column.header);
  /** Une même chaîne peut servir dans plusieurs colonnes : masquée dans l'une, elle l'est partout. */
  const wholeSegments = new Set(columns.filter((c) => isWhole(c.header)).flatMap((c) => c.segments));
  const masksOf = (i: number): readonly MaskRange[] =>
    wholeSegments.has(i) && !isToken((texts[i] ?? "").trim())
      ? [{ start: 0, end: texts[i]?.length ?? 0 }]
      : (masks[i] ?? []);
  const unknown = wholeColumn ? [] : scope.filter((i) => masks[i]?.some((r) => r.fallback));
  const filtered = onlyUnknown && unknown.length > 0;
  const rows = filtered ? unknown : scope;

  useEffect(() => {
    const onMouseDown = () => {
      dragged.current = false;
    };
    const onMouseUp = () => {
      const picked = selectedPassage();
      if (!picked) return;
      dragged.current = true;
      getSelection()?.removeAllRanges();
      const text = texts[picked.segment] ?? "";
      const range = snapToWords(text, picked.start, picked.end);
      if (!range) return;
      const next = addHighlight(
        value.highlights,
        { segment: picked.segment, ...range, column: columnId },
        masks[picked.segment] ?? [],
      );
      const passage = text.slice(range.start, range.end);
      onChange({ ...value, highlights: next.highlights, kept: value.kept.filter((k) => !samePassage(k, passage)) });
      setAsking(next.open ? next.added : null);
    };
    document.addEventListener("mousedown", onMouseDown);
    document.addEventListener("mouseup", onMouseUp);
    return () => {
      document.removeEventListener("mousedown", onMouseDown);
      document.removeEventListener("mouseup", onMouseUp);
    };
  }, [texts, masks, columnId, value, onChange]);

  const toggleKept = (text: string) => {
    const rest = value.kept.filter((k) => !samePassage(k, text));
    onChange({ ...value, kept: rest.length < value.kept.length ? rest : [...rest, text] });
  };

  return (
    <>
      <p className="text-sm text-slate-600">{workbook ? m.help : m.helpReview}</p>
      {!workbook && (
        <p className="text-sm font-medium" role="status">
          {status ?? m.found(found.reduce((n, f) => n + f.filter((d) => !d.kept).length, 0))}
        </p>
      )}
      {column && (
        <div className="flex flex-wrap items-center gap-3">
          <label className="flex items-center gap-2 text-sm font-medium">
            {m.column}
            <select
              value={column.id}
              onChange={(e) => {
                setColumnId(e.target.value);
                setLimit(PAGE);
                setOnlyUnknown(false);
                setAsking(null);
              }}
              className="rounded-md border border-slate-300 bg-white p-1 font-normal"
            >
              {columns.map((c) => (
                <option key={c.id} value={c.id}>
                  {(c.header || c.letters) + (c.sheet ? ` (${c.sheet})` : "")}
                </option>
              ))}
            </select>
          </label>
          {column.header && column.segments.length > 0 && !wholeColumn && (
            <button
              type="button"
              className={BUTTON}
              onClick={() => {
                onChange({ ...value, columns: [...value.columns, column.header] });
                setAsking(null);
              }}
            >
              {m.wholeColumn}
            </button>
          )}
        </div>
      )}

      <ul className="flex flex-wrap gap-2 empty:hidden">
        {value.columns.map((header) => (
          <Chip
            key={`column-${header}`}
            text={m.wholeColumnChip(header)}
            removeLabel={m.remove(m.wholeColumnChip(header))}
            onRemove={() => {
              onChange({ ...value, columns: value.columns.filter((c) => c !== header) });
            }}
          />
        ))}
        {value.highlights.map((h) => {
          const text = (texts[h.segment] ?? "").slice(h.start, h.end);
          return (
            <Chip
              key={`${h.segment}-${h.start}-${h.end}-${h.column ?? ""}`}
              text={text}
              note={h.similar ? m.similarChip : undefined}
              removeLabel={m.remove(text)}
              onRemove={() => {
                onChange({ ...value, highlights: value.highlights.filter((other) => other !== h) });
                setAsking(null);
              }}
            />
          );
        })}
        {value.kept.map((text) => (
          <Chip
            key={`kept-${text}`}
            text={text}
            note={m.keptChip}
            removeLabel={m.mask(text)}
            onRemove={() => {
              toggleKept(text);
            }}
          />
        ))}
      </ul>

      {extended && extendedMasks && gained.length > 0 && (
        <div role="group" className="space-y-2 rounded-md border border-indigo-300 bg-indigo-50 p-3">
          <p className="font-medium">{workbook ? m.askColumn(gained.length) : m.askSimilar(gained.length)}</p>
          <ul className="text-sm">
            {gained.slice(0, 3).map((i) => (
              <li key={i} className="font-mono break-words">
                <MarkedText text={texts[i] ?? ""} masks={extendedMasks[i] ?? []} />
              </li>
            ))}
            {gained.length > 3 && <li aria-hidden="true">…</li>}
          </ul>
          <div className="flex flex-wrap gap-2">
            <button
              type="button"
              className="rounded-md bg-indigo-700 px-3 py-1 text-sm font-medium text-white hover:bg-indigo-800"
              onClick={() => {
                onChange({ ...value, highlights: extended });
                setAsking(null);
              }}
            >
              {m.yes}
            </button>
            <button
              type="button"
              className={BUTTON}
              onClick={() => {
                setAsking(null);
              }}
            >
              {m.no}
            </button>
          </div>
        </div>
      )}

      {workbook && (value.highlights.length > 0 || wholeColumn) && (
        <div className="text-sm" aria-live="polite">
          <p>{m.masked(scope.filter((i) => masksOf(i).length || found[i]?.some((f) => !f.kept)).length)}</p>
          {unknown.length > 0 && (
            <p className="text-amber-800">
              {m.unknown(unknown.length)}{" "}
              <button
                type="button"
                className="font-medium underline"
                onClick={() => {
                  setOnlyUnknown(!filtered);
                }}
              >
                {filtered ? m.showAll : m.showUnknown}
              </button>
            </p>
          )}
          {value.highlights.some((h) => h.similar && h.column !== null && h.column === columnId) && (
            <p className="text-slate-600">{m.tooMuch}</p>
          )}
        </div>
      )}

      <div
        className="max-h-96 overflow-auto rounded-md border border-slate-200 bg-white"
        onClickCapture={(e) => {
          // `detail` vaut 0 pour un clic fait au clavier.
          if (dragged.current && e.detail > 0) e.stopPropagation();
        }}
      >
        {rows.slice(0, limit).map((i) => (
          <p
            key={i}
            data-segment={i}
            className={`cursor-text border-b border-slate-100 px-3 py-1.5 text-sm break-words whitespace-pre-wrap ${i === column?.headerSegment ? "bg-slate-50 font-medium" : ""}`}
          >
            <MarkedText text={texts[i] ?? ""} masks={masksOf(i)} found={found[i]} onToggle={toggleKept} />
          </p>
        ))}
        {rows.length > limit && (
          <button
            type="button"
            className="w-full p-2 text-sm font-medium underline"
            onClick={() => {
              setLimit(limit + PAGE);
            }}
          >
            {m.more}
          </button>
        )}
      </div>
    </>
  );
}

/** Passages trouvés par les motifs, l'IA et le glossaire, comme le fera le traitement. */
function useFound(segments: PreviewResult["segments"], names: string, kept: readonly string[]): Found[][] {
  const detections = useMemo(() => {
    const glossary = new NameMatcher(parseNames(names));
    return segments.map(({ text, auto }) =>
      resolveOverlaps(text, [
        ...auto.map((a): Detection => ({
          ...a,
          text: text.slice(a.start, a.end),
          type: "PERSON",
          source: "ner",
          score: 1,
        })),
        ...glossary.detect(text).flatMap((d) => normalize(text, d)),
      ]),
    );
  }, [segments, names]);
  return useMemo(() => {
    const isKept = keptMatcher(kept);
    return detections.map((found) => found.map(({ start, end, text }) => ({ start, end, text, kept: isKept(text) })));
  }, [detections, kept]);
}

const sameRanges = (a: readonly MaskRange[] = [], b: readonly MaskRange[] = []) =>
  a.length === b.length && a.every((r, i) => r.start === b[i]?.start && r.end === b[i].end);

interface ChipProps {
  text: string;
  note?: string | undefined;
  removeLabel: string;
  onRemove: () => void;
}

function Chip({ text, note, removeLabel, onRemove }: ChipProps) {
  return (
    <li className="flex items-center gap-1 rounded-full bg-slate-100 py-0.5 pr-1 pl-3 text-sm">
      <span>
        {text}
        {note && <span className="text-slate-600"> {note}</span>}
      </span>
      <button
        type="button"
        aria-label={removeLabel}
        className="rounded-full px-2 hover:bg-slate-200"
        onClick={onRemove}
      >
        ✕
      </button>
    </li>
  );
}
