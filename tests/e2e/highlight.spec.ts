import { readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test, type Locator, type Page } from "@playwright/test";
import ExcelJS from "exceljs";
import JSZip from "jszip";
import { adapterFor } from "../../src/adapters/index.ts";
import { FIXTURES, nerBox, runAnonymize, upload } from "./helpers.ts";

const FILES = [
  "12345678-567890-Jean-Dupond.pdf",
  "12345678-567890-Jean-Dupond_signé.pdf",
  "23456789-112233-Marie-Anne-Le-Goff_signé.pdf",
  "34567890-445566-Zoé-D'Almeida.pdf",
  "56789012-990011-Luc_Bernard.pdf",
  "Contrat Martin.pdf",
];

/** Texte du fichier produit, relu par l'adaptateur de son format. */
async function textOf(fileName: string, data: Buffer): Promise<string> {
  const read = await adapterFor(fileName)?.adapter.read(new Uint8Array(data).slice().buffer);
  return (read?.segments ?? []).map((s) => s.text).join("\n");
}

/** Surligne `word` avec de vrais événements de souris. */
async function highlight(page: Page, row: Locator, word: string) {
  // Au centre : le bandeau fixe du bas recouvre la dernière ligne visible.
  await row.evaluate((el) => {
    el.scrollIntoView({ block: "center" });
  });
  const box = await row.evaluate((el, w) => {
    const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    const at = (offset: number): [Node, number] => {
      walker.currentNode = el;
      let left = offset;
      for (let n = walker.nextNode(); n; n = walker.nextNode()) {
        const length = n.textContent?.length ?? 0;
        if (left <= length) return [n, left];
        left -= length;
      }
      throw new Error("hors du texte");
    };
    const start = el.textContent.indexOf(w);
    const range = document.createRange();
    range.setStart(...at(start));
    range.setEnd(...at(start + w.length));
    const r = range.getBoundingClientRect();
    return { left: r.left, right: r.right, y: r.top + r.height / 2 };
  }, word);
  await page.mouse.move(box.left + 1, box.y);
  await page.mouse.down();
  await page.mouse.move((box.left + box.right) / 2, box.y);
  await page.mouse.move(box.right - 1, box.y);
  await page.mouse.up();
}

test("classeur : un nom surligné, puis une correction, suffisent pour toute la colonne", async ({ page }) => {
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet("Suivi");
  ws.addRow(["Fichier", "Service"]);
  FILES.forEach((f, i) => ws.addRow([f, i % 2 ? "RH" : "Compta"]));
  await page.goto("./");
  await upload(page, "anonymize-file", "suivi.xlsx", Buffer.from(await wb.xlsx.writeBuffer()));
  const panel = page.getByRole("tabpanel", { name: "Anonymiser" });
  const rows = panel.locator("[data-segment]");
  await expect(rows).toHaveText(["Fichier", ...FILES]);

  await highlight(page, rows.nth(1), "Jean-Dupond");
  await expect(panel.getByText("Masquer aussi les 5 autres textes de cette colonne ?")).toBeVisible();
  await panel.getByRole("button", { name: "Oui", exact: true }).click();
  await expect(rows.nth(3).locator("mark")).toHaveText("Marie-Anne-Le-Goff_signé");
  await expect(panel.getByText("1 ligne a un autre format")).toBeVisible();

  await highlight(page, rows.nth(2), "Jean-Dupond");
  await expect(rows.nth(3).locator("mark")).toHaveText("Marie-Anne-Le-Goff");
  await expect(rows.nth(5).locator("mark")).toHaveText("Luc_Bernard");

  const { doc } = await runAnonymize(page);
  const sst = await (await JSZip.loadAsync(doc.data)).file("xl/sharedStrings.xml")?.async("string");
  expect(sst).not.toMatch(/Dupond|Goff|Almeida|Bernard|Martin/);
  expect(sst?.match(/_signé\.pdf/g)).toHaveLength(2);
  expect(sst).toContain("Compta");
});

test("classeur : « Masquer toute la colonne » masque la colonne de même en-tête sur chaque feuille", async ({
  page,
}) => {
  const wb = new ExcelJS.Workbook();
  for (const [sheet, name] of [
    ["Janvier", "Dupond"],
    ["Février", "Bernard"],
  ] as const) {
    const ws = wb.addWorksheet(sheet);
    ws.addRow([sheet === "Janvier" ? "Nom" : "nom ", "Service"]);
    ws.addRow([name, "Compta"]);
  }
  await page.goto("./");
  await upload(page, "anonymize-file", "suivi.xlsx", Buffer.from(await wb.xlsx.writeBuffer()));
  const panel = page.getByRole("tabpanel", { name: "Anonymiser" });
  await panel.getByRole("button", { name: "Masquer toute la colonne" }).click();
  await panel.getByRole("combobox", { name: "Colonne" }).selectOption({ label: "nom (Février)" });
  await expect(panel.locator("[data-segment] mark")).toHaveText("Bernard");
  const { doc } = await runAnonymize(page);
  const read = await textOf(doc.name, doc.data);
  expect(read).not.toMatch(/Dupond|Bernard/);
  expect(read).toContain("Nom");
  expect(read).toContain("Compta");
});

test("glossaire : un terme laissé lisible le reste, un terme surligné en partie est montré masqué en entier", async ({
  page,
}) => {
  await page.goto("./");
  await upload(page, "anonymize-file", "a.txt", Buffer.from("Contrat avec ACME S.A. signé par Zoé Blanc."));
  const panel = page.getByRole("tabpanel", { name: "Anonymiser" });
  await panel.getByRole("textbox", { name: /Glossaire/ }).fill("ACME S.A.\nZoé Blanc");
  await panel.getByRole("button", { name: /Laisser lisible « ACME/ }).click();
  await highlight(page, panel.locator("[data-segment]"), "Blanc");
  await expect(panel.locator("[data-segment] mark").last()).toHaveText("Zoé Blanc");
  const { doc } = await runAnonymize(page);
  const read = await textOf(doc.name, doc.data);
  expect(read).toContain("ACME S.A.");
  expect(read).not.toContain("Blanc");
});

for (const [fileName, name] of [
  ["sample.docx", "Paulina Kowalski"],
  ["sample.pptx", "Klaus Müller"],
  ["sample.pdf", "Klaus Müller"],
  ["sample.md", "Paulina Kowalski"],
  ["sample.txt", "Klaus Müller"],
] as const) {
  test(`${fileName} : un nom surligné disparaît du document, un passage retiré reste lisible`, async ({ page }) => {
    await page.goto("./");
    await nerBox(page).uncheck();
    await upload(page, "anonymize-file", fileName, readFileSync(join(FIXTURES, fileName)));
    const panel = page.getByRole("tabpanel", { name: "Anonymiser" });
    const auto = panel.getByRole("button", { name: /^Laisser lisible/ }).first();
    const kept = await auto.innerText();
    await auto.click();
    const row = panel.locator("[data-segment]").filter({ hasText: name }).first();
    await highlight(page, row, name);
    const { doc } = await runAnonymize(page);
    const read = await textOf(doc.name, doc.data);
    expect(read).not.toContain(name);
    expect(read).toContain(kept);
  });
}

test("Word avec l'IA : relire, retirer, compléter @slow", async ({ page }) => {
  test.setTimeout(150_000);
  await page.goto("./");
  await upload(page, "anonymize-file", "sample.docx", readFileSync(join(FIXTURES, "sample.docx")));
  const panel = page.getByRole("tabpanel", { name: "Anonymiser" });
  await expect(panel.getByText(/passages trouvés automatiquement/)).toBeVisible({ timeout: 120_000 });
  await expect(panel.getByRole("button", { name: "Laisser lisible « Paulina Kowalski »" }).first()).toBeVisible();
  const { doc } = await runAnonymize(page);
  expect(await textOf(doc.name, doc.data)).not.toMatch(/Kowalski|Clarke|Müller/);
});
