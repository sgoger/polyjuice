import { describe, expect, it } from "vitest";
import { WorkerClient, type WorkerLike } from "../../src/worker/client.ts";
import { createDispatcher, defaultHandlers, type Handlers } from "../../src/worker/handler.ts";
import { EngineError, type FromWorker, type ToWorker } from "../../src/worker/protocol.ts";
import { fixture } from "./helpers.ts";

/** Worker factice : relie le client au dispatcher dans le même thread. */
class FakeWorker implements WorkerLike {
  onmessage: ((e: MessageEvent<FromWorker>) => void) | null = null;
  terminated = false;
  readonly received: ToWorker[] = [];
  private readonly dispatch;

  constructor(handlers: Handlers = defaultHandlers) {
    this.dispatch = createDispatcher((msg) => {
      if (!this.terminated) this.onmessage?.({ data: msg } as MessageEvent<FromWorker>);
    }, handlers);
  }

  postMessage(msg: ToWorker): void {
    this.received.push(msg);
    queueMicrotask(() => void this.dispatch(msg));
  }

  terminate(): void {
    this.terminated = true;
  }
}

const txt = () => new TextEncoder().encode("Bonjour").buffer;

describe("protocole du Worker", () => {
  it("renvoie une erreur typée pour un format non pris en charge", async () => {
    const client = new WorkerClient(() => new FakeWorker());
    const call = client.call("anonymize", {
      file: txt(),
      fileName: "a.odt",
      names: "",
      ner: false,
      columns: [],
      mapping: null,
    });
    await expect(call.promise).rejects.toBeInstanceOf(EngineError);
    await expect(call.promise).rejects.toMatchObject({ code: "UnsupportedFormat" });
  });

  it("anonymise un .txt de bout en bout", async () => {
    const client = new WorkerClient(() => new FakeWorker());
    const file = new TextEncoder().encode("Écrire à jean@example.org").buffer;
    const params = { file, fileName: "a.txt", names: "", ner: false, columns: [], mapping: null };
    const r = await client.call("anonymize", params).promise;
    expect(new TextDecoder().decode(r.document.data)).toMatch(/^Écrire à ⟦E-[A-Z0-9]{5}⟧$/);
    expect(r.document.name).toBe("a.anonymise.txt");
    expect(r.mapping.name).toBe("a.json");
    expect(r.archive.name).toBe("a.polyjuice.zip");
    expect(r.archive.data.byteLength).toBeGreaterThan(0);
  });

  it("inspecte un document au dépôt : comptes seulement, aucun nom d'auteur", async () => {
    const client = new WorkerClient(() => new FakeWorker());
    const i = await client.call("inspect", { file: fixture("revisions.docx"), fileName: "r.docx" }).promise;
    expect(i).toMatchObject({ format: "docx", comments: 2, revisions: 4, authors: 3, trackRevisions: true });
    expect(JSON.stringify(i)).not.toMatch(/Weber|Clarke|Müller/);
    expect(await client.call("inspect", { file: txt(), fileName: "a.md" }).promise).toBeNull();
    await expect(client.call("inspect", { file: txt(), fileName: "a.xlsx" }).promise).rejects.toMatchObject({
      code: "Internal",
    });
  });

  it("transmet la progression et le résultat", async () => {
    const handlers: Handlers = {
      ...defaultHandlers,
      check: (params, ctx) => {
        ctx.progress(1, 2);
        ctx.progress(2, 2);
        return Promise.resolve({
          report: { fileName: params.fileName, rows: [], notices: [], warnings: [] },
          warnings: [params.fileName],
          reportMarkdown: "",
        });
      },
    };
    const client = new WorkerClient(() => new FakeWorker(handlers));
    const progress: [number, number][] = [];
    const result = await client.call(
      "check",
      { file: txt(), fileName: "b.md", names: "", ner: false },
      { onProgress: (d, t) => progress.push([d, t]) },
    ).promise;
    expect(progress).toEqual([
      [1, 2],
      [2, 2],
    ]);
    expect(result.warnings).toEqual(["b.md"]);
  });

  it("ne détache pas le fichier de l'appelant", () => {
    const client = new WorkerClient(() => new FakeWorker());
    const file = txt();
    void client.call("check", { file, fileName: "c.txt", names: "", ner: false }).promise.catch(() => undefined);
    expect(file.byteLength).toBe(7);
  });

  it("transforme une exception quelconque en erreur Internal", async () => {
    const handlers: Handlers = { ...defaultHandlers, restore: () => Promise.reject(new Error("boum")) };
    const client = new WorkerClient(() => new FakeWorker(handlers));
    await expect(
      client.call("restore", { file: txt(), fileName: "d.txt", mapping: "{}" }).promise,
    ).rejects.toMatchObject({
      code: "Internal",
      message: "boum",
    });
  });

  it("annule en terminant le Worker et en recrée un", async () => {
    const workers: FakeWorker[] = [];
    const handlers: Handlers = { ...defaultHandlers, loadNer: () => new Promise(() => undefined) };
    const client = new WorkerClient(() => {
      const w = new FakeWorker(handlers);
      workers.push(w);
      return w;
    });
    const call = client.call("loadNer", {});
    client.cancel();
    await expect(call.promise).rejects.toMatchObject({ code: "Cancelled" });
    expect(workers).toHaveLength(2);
    expect(workers[0]?.terminated).toBe(true);
  });

  it("stop arrête une requête sans recréer le Worker", async () => {
    let release: () => void = () => undefined;
    const gate = new Promise<void>((r) => (release = r));
    let workers = 0;
    const handlers: Handlers = {
      ...defaultHandlers,
      preview: async (_p, ctx) => {
        await gate;
        ctx.checkCancelled();
        return { segments: [], columns: [] };
      },
    };
    const client = new WorkerClient(() => {
      workers++;
      return new FakeWorker(handlers);
    });
    const { id, promise } = client.call("preview", { file: txt(), fileName: "d.txt", ner: false });
    client.stop(id);
    release();
    await expect(promise).rejects.toMatchObject({ code: "Cancelled" });
    expect(workers).toBe(1);
  });

  it("le message cancel interrompt un traitement coopératif", async () => {
    let release: () => void = () => undefined;
    const gate = new Promise<void>((r) => (release = r));
    const handlers: Handlers = {
      ...defaultHandlers,
      check: async (_p, ctx) => {
        await gate;
        ctx.checkCancelled();
        return { report: { fileName: "", rows: [], notices: [], warnings: [] }, warnings: [], reportMarkdown: "" };
      },
    };
    const posted: FromWorker[] = [];
    const dispatch = createDispatcher((m) => posted.push(m), handlers);
    const done = dispatch({ id: 7, type: "check", params: { file: txt(), fileName: "e.txt", names: "", ner: false } });
    await dispatch({ id: 7, type: "cancel" });
    release();
    await done;
    expect(posted).toEqual([{ id: 7, type: "error", error: { code: "Cancelled", message: "Traitement annulé" } }]);
  });
});
