import ExcelJS from "exceljs";
import JSZip from "jszip";
import { describe, expect, it } from "vitest";
import { addHighlight, maskRanges, snapToWords, type Highlight } from "../../src/engine/highlight.ts";
import { anonymize, preview, restore } from "../../src/worker/pipeline.ts";
import type { DocColumn } from "../../src/engine/types.ts";
import type { NerProvider } from "../../src/engine/detectors/ner.ts";
import { ctx, fixture, readDoc, text } from "./helpers.ts";

/** `[…]` marque ce qui est surligné. */
function parse(marked: string) {
  const start = marked.indexOf("[");
  const end = marked.indexOf("]") - 1;
  return { text: marked.replace(/[[\]]/g, ""), start, end };
}

const columnOf = (segments: number[]): DocColumn => ({
  id: "c",
  letters: "A",
  header: "Fichier",
  headerSegment: null,
  sheet: "",
  segments,
});

/** Ce qui est masqué dans `others` quand `examples` sont surlignés et étendus aux passages semblables. */
function run(examples: string[], others: string[], column: string | null) {
  const shown = examples.map(parse);
  const texts = [...shown.map((s) => s.text), ...others];
  const highlights = shown.map(({ start, end }, segment): Highlight => ({
    segment,
    start,
    end,
    column,
    similar: true,
  }));
  return maskRanges(texts, column ? [columnOf(texts.map((_, i) => i))] : [], highlights)
    .slice(examples.length)
    .map((ranges, i) => ranges.map((r) => (others[i] ?? "").slice(r.start, r.end)));
}

const P = "12345678-567890-";

describe("surlignage dans une colonne", () => {
  it.each(["Marie-Anne-Le-Goff", "Zoé-D'Almeida", "Luc_Bernard", "J.-P.-Moreau", "Jean Dupond", "Jean.Paul"])(
    "un exemple suffit : %s",
    (name) => {
      expect(run([`${P}[Jean-Dupond].pdf`], [`99-1-${name}.pdf`], "c")).toEqual([[name]]);
      expect(run([`${P}[Jean-Dupond]_signé.pdf`], [`99-1-${name}_signé.pdf`], "c")).toEqual([[name]]);
    },
  );

  it("un suffixe jamais montré est masqué avec le nom", () => {
    expect(run([`${P}[Jean-Dupond].pdf`], [`${P}Luc-Petit_signé.pdf`], "c")).toEqual([["Luc-Petit_signé"]]);
  });

  it("un format inconnu est masqué en entier", () => {
    expect(run([`${P}[Jean-Dupond].pdf`], ["Contrat Martin.pdf"], "c")).toEqual([["Contrat Martin.pdf"]]);
  });

  it("un suffixe en Unicode décomposé (macOS) est reconnu", () => {
    const other = `${P}Luc-Petit_signé.pdf`.normalize("NFD");
    expect(run([`${P}[Jean-Dupond]_signé.pdf`], [other], "c")).toEqual([["Luc-Petit"]]);
  });

  it("un surlignage limité à son texte ne dispense pas la cellule de la règle", () => {
    const texts = [`${P}Jean-Dupond.pdf`, `${P}Luc-Petit-Paris.pdf`];
    const [, second] = maskRanges(
      texts,
      [columnOf([0, 1])],
      [pick(texts, 1, "Paris"), pick(texts, 0, "Jean-Dupond", true)],
    );
    expect(second?.map((r) => texts[1]?.slice(r.start, r.end))).toEqual(["Luc-Petit-Paris"]);
  });
});

/** Surlignage de `word` dans la colonne « c ». */
function pick(texts: readonly string[], segment: number, word: string, similar = false): Highlight {
  const start = texts[segment]?.indexOf(word) ?? 0;
  return { segment, start, end: start + word.length, column: "c", similar };
}

describe("ajout d'un surlignage", () => {
  const texts = [`${P}Jean-Dupond.pdf`, `${P}Luc-Petit_signé.pdf`, `${P}Zoé-Blanc_signé.pdf`];
  const columns = [columnOf([0, 1, 2])];
  const shown = (highlights: Highlight[]) =>
    maskRanges(texts, columns, highlights).map((ranges, i) => ranges.map((r) => texts[i]?.slice(r.start, r.end)));
  const add = (highlights: Highlight[], segment: number, word: string) =>
    addHighlight(highlights, pick(texts, segment, word), maskRanges(texts, columns, highlights)[segment] ?? []);

  it("le premier d'une colonne peut être étendu, le suivant corrige la règle", () => {
    const first = add([], 0, "Jean-Dupond");
    expect(first.open).toBe(true);
    expect(first.added.similar).toBe(false);
    const accepted = [{ ...first.added, similar: true }];
    expect(shown(accepted)[2]).toEqual(["Zoé-Blanc_signé"]);
    const corrected = add(accepted, 1, "Luc-Petit");
    expect(corrected.open).toBe(false);
    expect(shown(corrected.highlights)).toEqual([["Jean-Dupond"], ["Luc-Petit"], ["Zoé-Blanc"]]);
  });

  it("surligner un passage encore lisible l'ajoute, sans découvrir le nom déjà masqué", () => {
    const accepted = [pick(texts, 0, "Jean-Dupond", true)];
    expect(shown(add(accepted, 1, "567890").highlights)[1]).toEqual(["567890", "Luc-Petit_signé"]);
  });

  it("corriger deux fois la même cellule garde la dernière correction ; deux fois le même passage, un seul", () => {
    const accepted = [pick(texts, 0, "Jean-Dupond", true)];
    const once = add(accepted, 1, "Luc-Petit_signé").highlights;
    const twice = add(once, 1, "Luc-Petit").highlights;
    expect(shown(twice)[1]).toEqual(["Luc-Petit"]);
    expect(add(twice, 1, "Luc-Petit").highlights).toHaveLength(twice.length);
  });
});

describe("surlignage dans un texte", () => {
  it("masque les variantes du même nom, pas les mots qui le contiennent", () => {
    const others = ["Vu avec JEAN DUPOND hier.", "a_Jean_Dupond_b", "Jean Dupondel"];
    expect(run(["Bonjour [Jean Dupond]."], others, null)).toEqual([["JEAN DUPOND"], ["Jean_Dupond"], []]);
  });

  it("étend aux lignes de même forme seulement", () => {
    expect(run(["Client : [Jean Dupond]"], ["Client : Luc Petit", "Objet : relance"], null)).toEqual([
      ["Luc Petit"],
      [],
    ]);
  });

  it("complète une sélection au mot entier", () => {
    expect(snapToWords("a Jean-Dupond b", 3, 11)).toEqual({ start: 2, end: 13 });
    expect(snapToWords("Jean Dupond, absent", 0, 12)).toEqual({ start: 0, end: 11 });
    expect(snapToWords("chez 𠮷田太郎", 7, 8)).toEqual({ start: 5, end: 10 });
    expect(snapToWords("a - b", 1, 3)).toBeNull();
  });
});

async function workbook(): Promise<ArrayBuffer> {
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet("Suivi");
  ws.addRow(["Fichier", "Service"]);
  ws.addRow([`${P}Jean-Dupond.pdf`, "Compta"]);
  ws.addRow([`${P}Jean-Dupond_signé.pdf`, "RH"]);
  ws.addRow([`${P}Luc-Petit_signé.pdf`, "RH"]);
  const data = await wb.xlsx.writeBuffer();
  return new Uint8Array(data as unknown as Uint8Array).slice().buffer;
}

const base = { names: "", ner: false, columns: [], mapping: null };

describe("de l'aperçu au fichier", () => {
  it("classeur : même code pour la même personne, autres colonnes intactes, restauration exacte", async () => {
    const file = await workbook();
    const seen = await preview({ file: file.slice(0), fileName: "s.xlsx", ner: false }, ctx);
    const column = seen.columns.find((c) => c.header === "Fichier");
    expect(column).toMatchObject({ letters: "A", sheet: "Suivi" });
    const texts = seen.segments.map((s) => s.text);
    const highlights = (column?.segments.slice(0, 2) ?? []).map((segment) => ({
      ...pick(texts, segment, "Jean-Dupond", true),
      column: column?.id ?? null,
    }));
    const r = await anonymize({ ...base, fileName: "s.xlsx", file: file.slice(0), highlights }, ctx);
    const out = (await readDoc("s.xlsx", r.document.data)).segments.map((s) => s.text).join("\n");
    const codes = [...out.matchAll(/^12345678-567890-(⟦[^⟧]+⟧)(_signé)?\.pdf$/gm)];
    expect(codes).toHaveLength(3);
    expect(codes[0]?.[1]).toBe(codes[1]?.[1]);
    expect(codes[2]?.[1]).not.toBe(codes[0]?.[1]);
    expect(out).toContain("Compta");
    const back = await restore({ file: r.document.data, fileName: "s.xlsx", mapping: text(r.mapping.data) }, ctx);
    expect((await readDoc("s.xlsx", back.document.data)).segments.map((s) => s.text)).toEqual(texts);
  });

  it.each(["sample.docx", "sample.pptx", "sample.xlsx", "sample.pdf", "sample.md", "sample.txt"])(
    "%s : le mot surligné disparaît du document produit",
    async (fileName) => {
      const seen = await preview({ file: fixture(fileName), fileName, ner: false }, ctx);
      const texts = seen.segments.map((s) => s.text);
      const segment = texts.findIndex((s) => /\p{L}{6,}/u.test(s));
      const word = /\p{L}{6,}/u.exec(texts[segment] ?? "")?.[0] ?? "";
      expect(word).not.toBe("");
      const highlights = [{ ...pick(texts, segment, word), column: null }];
      const r = await anonymize({ ...base, fileName, file: fixture(fileName), highlights }, ctx);
      const out = await readDoc(r.document.name, r.document.data);
      expect(out.segments.map((s) => s.text).join("\n")).not.toMatch(
        new RegExp(String.raw`(?<!\p{L})${word}(?!\p{L})`, "iu"),
      );
    },
    20_000,
  );
});

/** Classeur dont chaque feuille est donnée par ses lignes. */
async function sheets(content: Record<string, string[][]>): Promise<ArrayBuffer> {
  const wb = new ExcelJS.Workbook();
  for (const [name, rows] of Object.entries(content)) wb.addWorksheet(name).addRows(rows);
  return new Uint8Array((await wb.xlsx.writeBuffer()) as unknown as Uint8Array).slice().buffer;
}
const textsOf = async (fileName: string, data: ArrayBuffer) =>
  (await readDoc(fileName, data)).segments.map((s) => s.text).join("\n");

describe("classeur : en-têtes et noms de feuilles", () => {
  it("une première ligne de même forme que les exemples est masquée, un vrai en-tête non", async () => {
    for (const [first, readable] of [
      ["12-Luc-Petit.pdf", false],
      ["Fichier", true],
    ] as const) {
      const file = await sheets({ S: [[first], ["34-Jean-Dupond.pdf"], ["56-Zoé-Blanc.pdf"]] });
      const seen = await preview({ file: file.slice(0), fileName: "s.xlsx", ner: false }, ctx);
      const texts = seen.segments.map((s) => s.text);
      const example = pick(texts, texts.indexOf("34-Jean-Dupond.pdf"), "Jean-Dupond", true);
      const highlights = [{ ...example, column: seen.columns[0]?.id ?? null }];
      const r = await anonymize({ ...base, fileName: "s.xlsx", file, highlights }, ctx);
      const out = await textsOf("s.xlsx", r.document.data);
      expect(out.includes(first)).toBe(readable);
      expect(out).not.toMatch(/Petit|Dupond|Blanc/);
    }
  });

  it("colonne entière : les en-têtes se comparent sans tenir compte des blancs ni de la casse", async () => {
    const file = await sheets({ A: [["Nom  complet"], ["Dupond"]], B: [["nom\ncomplet"], ["Bernard"]] });
    const r = await anonymize({ ...base, fileName: "s.xlsx", file, columns: ["Nom complet"] }, ctx);
    expect(await textsOf("s.xlsx", r.document.data)).not.toMatch(/Dupond|Bernard/);
  });

  it("les textes d'une colonne de nombres ou d'une feuille d'une seule ligne sont listés", async () => {
    const wb = new ExcelJS.Workbook();
    wb.addWorksheet("A").addRows([["Jean Dupont"], [12], [34]]);
    wb.addWorksheet("B").addRow(["Marie Curie"]);
    const file = new Uint8Array((await wb.xlsx.writeBuffer()) as unknown as Uint8Array).slice().buffer;
    const { segments, columns } = await preview({ file, fileName: "s.xlsx", ner: false }, ctx);
    expect(columns.map((c) => segments[c.headerSegment ?? -1]?.text)).toEqual(["Jean Dupont", "Marie Curie"]);
  });

  it("une cellule masquée par l'extension et partagée avec une autre colonne est signalée", async () => {
    const run = async (service: string) => {
      const file = await sheets({
        S: [
          ["Fichier", "Service"],
          ["12-Jean.pdf", service],
          ["Compta", "RH"],
        ],
      });
      const seen = await preview({ file: file.slice(0), fileName: "s.xlsx", ner: false }, ctx);
      const texts = seen.segments.map((s) => s.text);
      const example = pick(texts, texts.indexOf("12-Jean.pdf"), "Jean", true);
      const highlights = [{ ...example, column: seen.columns[0]?.id ?? null }];
      return (await anonymize({ ...base, fileName: "s.xlsx", file, highlights }, ctx)).warnings;
    };
    expect((await run("Compta")).length).toBe((await run("Paie")).length + 1);
  });

  it("une grande colonne de textes longs est traitée", async () => {
    const rows = Array.from({ length: 5000 }, (_, i) => [`${i}-Nom${i} ${"commentaire ".repeat(9)}`]);
    const file = await sheets({ S: [["Texte"], ...rows] });
    const highlights = [{ segment: 1, start: 2, end: 6, column: "xl/worksheets/sheet1.xml!A", similar: true }];
    const r = await anonymize({ ...base, fileName: "s.xlsx", file, highlights }, ctx);
    expect(r.summary).toBeDefined();
  }, 20_000);

  it("un nom surligné qui est aussi un nom de feuille est signalé", async () => {
    const file = await sheets({ "Jean Dupond": [["Nom"], ["Jean Dupond"]] });
    const run = async (highlights: Highlight[]) =>
      (await anonymize({ ...base, fileName: "s.xlsx", file: file.slice(0), highlights }, ctx)).warnings;
    const highlights = [{ segment: 1, start: 0, end: 11, column: null, similar: false }];
    expect((await run(highlights)).length).toBe((await run([])).length + 1);
  });
});

describe("ce qu'un surlignage ne remplace pas", () => {
  it("les codes déjà présents : le texte autour est masqué, eux non", () => {
    const texts = ["12-Jean.pdf", "Martin ⟦P-AAAAA⟧", "34-⟦P-AAAAA⟧ Durand.pdf"];
    const ranges = maskRanges(texts, [columnOf([0, 1, 2])], [pick(texts, 0, "Jean", true)]);
    expect(ranges.map((r, i) => r.map((x) => texts[i]?.slice(x.start, x.end)))).toEqual([
      ["Jean"],
      ["Martin"],
      ["Durand"],
    ]);
  });

  it("Word : tabulation et saut de ligne au milieu du passage, restauration exacte", async () => {
    const zip = await JSZip.loadAsync(fixture("sample.docx"));
    const part = "word/document.xml";
    const xml = (await zip.file(part)?.async("string")) ?? "";
    const paragraph = "<w:p><w:r><w:t>Zoé</w:t><w:tab/><w:t>Blanchard</w:t><w:br/><w:t>Compta</w:t></w:r></w:p>";
    zip.file(part, xml.replace("<w:body>", `<w:body>${paragraph}`));
    const file = await zip.generateAsync({ type: "arraybuffer" });
    const seen = await preview({ file: file.slice(0), fileName: "a.docx", ner: false }, ctx);
    const texts = seen.segments.map((s) => s.text);
    const passage = "Zoé\tBlanchard\nCompta";
    const highlights = [{ ...pick(texts, texts.indexOf(passage), passage), column: null }];
    const r = await anonymize({ ...base, fileName: "a.docx", file: file.slice(0), highlights }, ctx);
    const out = (await readDoc("a.docx", r.document.data)).segments.map((s) => s.text);
    expect(out[texts.indexOf(passage)]).toMatch(/^⟦[^⟧]+⟧\t⟦[^⟧]+⟧\n⟦[^⟧]+⟧$/);
    const back = await restore({ file: r.document.data, fileName: "a.docx", mapping: text(r.mapping.data) }, ctx);
    expect((await readDoc("a.docx", back.document.data)).segments.map((s) => s.text)).toEqual(texts);
  });
});

describe("relecture du résultat de l'IA", () => {
  const texts = ["Mairie de Lyon, Paul Blanc", "Paul Blanc et Luc Petit"];
  const params = { fileName: "a.txt", ner: true };
  const file = () => new TextEncoder().encode(texts.join("\n\n")).buffer;

  function fakeNer() {
    const calls: string[] = [];
    const ner: NerProvider = {
      id: "test",
      model: "test",
      load: () => Promise.resolve(),
      detect: (value) => {
        calls.push(value);
        return Promise.resolve(
          [...value.matchAll(/Mairie|Paul Blanc/g)].map((m) => ({
            start: m.index,
            end: m.index + m[0].length,
            text: m[0],
            type: "PERSON" as const,
            source: "ner" as const,
            score: 1,
          })),
        );
      },
    };
    return { calls, ctx: { ...ctx, getNer: () => Promise.resolve(ner) } };
  }

  it("montre l'IA, laisse lisible ce qui est retiré, ajoute l'oubli, sans relancer l'analyse", async () => {
    const ner = fakeNer();
    const seen = await preview({ ...params, file: file() }, ner.ctx);
    const found = seen.segments.flatMap((s) => s.auto.map((a) => s.text.slice(a.start, a.end)));
    expect(found).toEqual(["Mairie", "Paul Blanc", "Paul Blanc"]);
    const analysed = ner.calls.length;

    const seenTexts = seen.segments.map((s) => s.text);
    const segment = seenTexts.findIndex((s) => s.includes("Luc Petit"));
    const highlights = [{ ...pick(seenTexts, segment, "Luc Petit"), column: null }];
    const r = await anonymize({ ...base, ...params, file: file(), highlights, kept: ["mairie"] }, ner.ctx);
    const out = text(r.document.data);
    expect(ner.calls).toHaveLength(analysed);
    expect(out).toContain("Mairie de Lyon");
    expect(out).not.toMatch(/Blanc|Petit/);
  });

  it("un arrêt demandé pendant l'analyse est pris en compte avant la fin", async () => {
    const ner = fakeNer();
    let stopped = false;
    setTimeout(() => {
      stopped = true;
    }, 0);
    const long = new TextEncoder().encode(Array.from({ length: 200 }, (_, i) => `Ligne ${i}`).join("\n\n")).buffer;
    const checkCancelled = () => {
      if (stopped) throw new Error("arrêt");
    };
    await expect(preview({ ...params, file: long }, { ...ner.ctx, checkCancelled })).rejects.toThrow("arrêt");
    expect(ner.calls.length).toBeLessThan(200);
  });
});
