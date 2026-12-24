import { useEffect, useState } from "react";
import { EngineError, type PreviewResult } from "../../../worker/protocol.ts";
import { useT } from "../../messages/index.ts";
import { engine } from "../../useEngine.ts";
import type { Corrections } from "./corrections.ts";
import { ReviewText } from "./ReviewText.tsx";

interface Props {
  file: File;
  workbook: boolean;
  pdf: boolean;
  /** Glossaire : ce qu'il masquera est montré aussi. */
  names: string;
  ner: "off" | "loading" | "ready";
  value: Corrections;
  onChange: (c: Corrections) => void;
}

/** Relecture avant anonymisation : ce qui a été trouvé, à compléter en surlignant ou à retirer d'un clic. */
export function ReviewPanel({ file, ner, workbook, pdf, ...props }: Props) {
  const m = useT().anonymize.review;
  const [doc, setDoc] = useState<{ result: PreviewResult; ner: boolean } | null>(null);
  const [percent, setPercent] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const ready = ner === "ready";
  /** Change quand le Worker est recréé : la lecture en cours est perdue, il faut la relancer. */
  const [worker, setWorker] = useState(0);
  useEffect(
    () =>
      engine().onReset(() => {
        setWorker((n) => n + 1);
      }),
    [],
  );

  useEffect(() => {
    const request = { live: true, id: null as number | null };
    const isLive = () => request.live;
    const load = async (data: ArrayBuffer, withNer: boolean) => {
      const { id, promise } = engine().call(
        "preview",
        { file: data, fileName: file.name, ner: withNer },
        {
          onProgress: (done, total) => {
            // La progression compte deux passes ; l'aperçu ne fait que la première, celle de l'IA.
            if (isLive()) setPercent(Math.min(100, Math.round((200 * done) / total)));
          },
        },
      );
      request.id = id;
      const result = await promise;
      if (!isLive()) return;
      setDoc({ result, ner: withNer });
      setError(null);
    };
    void (async () => {
      try {
        const data = await file.arrayBuffer();
        if (isLive()) await load(data, false);
        if (isLive() && ready) await load(data, true);
      } catch (e) {
        if (isLive() && !(e instanceof EngineError && e.code === "Cancelled"))
          setError(e instanceof Error ? e.message : String(e));
      }
    })();
    return () => {
      request.live = false;
      if (request.id !== null) engine().stop(request.id);
    };
  }, [file, ready, worker]);

  const title = workbook ? m.title : m.titleReview;
  const status = ner === "loading" ? m.preparing : ready && !doc?.ner && !error ? m.searching(percent) : null;
  return (
    <section className="space-y-3" aria-label={title}>
      <h3 className="font-medium">{title}</h3>
      {pdf && <p className="text-sm text-slate-600">{m.pdf}</p>}
      {error && <p className="text-sm text-red-700">{error}</p>}
      {!doc ? (
        !error && <p className="text-sm text-slate-600">{m.loading}</p>
      ) : (workbook ? doc.result.columns : doc.result.segments.filter((s) => s.text.trim())).length > 0 ? (
        <ReviewText {...props} doc={doc.result} workbook={workbook} status={status} />
      ) : (
        <p className="text-sm text-slate-600">{m.empty}</p>
      )}
    </section>
  );
}
