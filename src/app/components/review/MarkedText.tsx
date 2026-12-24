import type { ReactNode } from "react";
import { merge, type MaskRange } from "../../../engine/highlight.ts";
import { useT } from "../../messages/index.ts";

export interface Found {
  start: number;
  end: number;
  text: string;
  /** Laissé lisible par l'utilisateur. */
  kept: boolean;
}

interface Props {
  text: string;
  masks: readonly MaskRange[];
  /** Passages trouvés automatiquement ; un clic les laisse lisibles ou les masque à nouveau. */
  found?: readonly Found[] | undefined;
  onToggle?: (text: string) => void;
}

/** Texte où ce qui sera masqué est coloré. */
export function MarkedText({ text, masks, found = [], onToggle }: Props) {
  const m = useT().anonymize.review;
  const overlaps = (f: Found) => masks.some((r) => f.start < r.end && r.start < f.end);
  // Comme au traitement : un passage trouvé que touche un surlignage est masqué avec lui.
  const joined = found.filter((f) => !f.kept && overlaps(f)).map(({ start, end }) => ({ start, end }));
  const marks: { start: number; end: number; node: ReactNode }[] = merge([...masks, ...joined]).map((r) => ({
    ...r,
    node: (
      <mark key={r.start} className={`rounded ${r.fallback ? "bg-orange-200" : "bg-amber-200"}`}>
        {text.slice(r.start, r.end)}
      </mark>
    ),
  }));
  for (const f of found) {
    if (overlaps(f)) continue;
    const label = f.kept ? m.mask(f.text) : m.keep(f.text);
    marks.push({
      ...f,
      node: (
        <mark
          key={f.start}
          role="button"
          tabIndex={0}
          aria-label={label}
          title={label}
          className={`cursor-pointer rounded ${f.kept ? "bg-transparent underline decoration-dashed" : "bg-sky-200"}`}
          onClick={() => onToggle?.(f.text)}
          onKeyDown={(e) => {
            if (e.key !== "Enter" && e.key !== " ") return;
            e.preventDefault();
            onToggle?.(f.text);
          }}
        >
          {f.text}
        </mark>
      ),
    });
  }
  const parts: ReactNode[] = [];
  let at = 0;
  for (const mark of marks.sort((a, b) => a.start - b.start)) {
    parts.push(text.slice(at, mark.start), mark.node);
    at = mark.end;
  }
  return (
    <>
      {parts}
      {text.slice(at)}
    </>
  );
}
