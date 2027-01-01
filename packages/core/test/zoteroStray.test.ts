// The rules for a PDF in Zotero with no parent item: what paper it is, where it belongs, and that filing it
// changes its parent and nothing else. All names and papers are made up.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  StrayGoneError,
  cleanItem,
  draftItem,
  fileStray,
  findRecords,
  identifyStray,
  planStray,
  recoverStray,
  printedIds,
  undoStray,
  type StrayEvidence,
  type StraySources,
  type ZoteroCall,
  type ZoteroEntry,
} from "../src/zoteroStray.ts";

const work = (over: Record<string, unknown> = {}) => ({
  DOI: "10.1234/notes.1",
  type: "journal-article",
  title: ["Why readers keep notes: Five small studies"],
  author: [{ given: "Ada", family: "Example" }, { given: "Ben", family: "Sample" }],
  "container-title": ["Journal of Synthetic Studies"],
  issued: { "date-parts": [[2019, 5]] },
  volume: "3",
  page: "1-20",
  ...over,
});
const ARXIV = (id: string, title: string) =>
  `<feed><entry><id>http://arxiv.org/abs/${id}v2</id><published>2024-02-03T00:00:00Z</published><title>${title}</title><summary>About notes.</summary><author><name>Ada Example</name></author><author><name>Ben Sample</name></author></entry></feed>`;

/** Crossref and arXiv, holding these works. */
function sources(works: Array<ReturnType<typeof work>>, arxiv: Record<string, string> = {}): StraySources & { asked: string[] } {
  const asked: string[] = [];
  return {
    asked,
    async getJson(url) {
      asked.push(url);
      const doi = url.match(/works\/(.+)$/)?.[1];
      if (doi) {
        const hit = works.find((w) => w.DOI === decodeURIComponent(doi));
        return hit ? { message: hit } : null;
      }
      return { message: { items: works } };
    },
    async getText(url) {
      asked.push(url);
      const id = url.match(/id_list=([\d.]+)/)?.[1] ?? "";
      return arxiv[id] ? ARXIV(id, arxiv[id]) : "<feed></feed>";
    },
  };
}
const PAGE = "Why Readers Keep Notes:\nFive Small Studies\nAda Example and Ben Sample\nUniversity of Nowhere\nAbstract. Readers keep notes for many reasons, and we list five of them here.";
const ev = (over: Partial<StrayEvidence> = {}): StrayEvidence => ({ pages: [PAGE], filename: "download.pdf", headline: "Why Readers Keep Notes: Five Small Studies", ...over });
const stray = (over: Record<string, unknown> = {}, numChildren = 0): ZoteroEntry => ({
  key: "STRAY001",
  version: 5,
  data: { key: "STRAY001", itemType: "attachment", contentType: "application/pdf", filename: "download.pdf", md5: "aaa", collections: ["COLL0001"], ...over },
  meta: { numChildren },
});
const entry = (key: string, over: Record<string, unknown> = {}): ZoteroEntry => ({
  key,
  version: 1,
  data: { key, itemType: "journalArticle", title: "Why readers keep notes: Five small studies", creators: [{ creatorType: "author", firstName: "Ada", lastName: "Example" }], date: "2019", DOI: "10.1234/notes.1", ...over },
});
const pdfOf = (parentItem: string, md5: string): ZoteroEntry => ({ key: "OTHERPDF", data: { key: "OTHERPDF", itemType: "attachment", contentType: "application/pdf", parentItem, md5 } });

test("an arXiv id or DOI printed on the PDF is its paper when its pages name the title and author", async () => {
  const doi = await identifyStray(ev({ pages: [`${PAGE}\nhttps://doi.org/10.1234/notes.1.`] }), sources([work()]));
  assert.equal(doi.sure, true);
  assert.equal(doi.records[0].DOI, "10.1234/notes.1");
  assert.equal(doi.records[0].publicationTitle, "Journal of Synthetic Studies");
  assert.deepEqual(doi.records[0].creators[0], { creatorType: "author", firstName: "Ada", lastName: "Example" });

  const arxiv = await identifyStray(ev({ url: "https://arxiv.org/pdf/2402.01234v2" }), sources([], { "2402.01234": "Why Readers Keep Notes: Five Small Studies" }));
  assert.equal(arxiv.sure, true);
  assert.equal(arxiv.records[0].itemType, "preprint");
  assert.equal(arxiv.records[0].DOI, "10.48550/arXiv.2402.01234");
});

test("a DOI the paper only cites is not taken for its own", async () => {
  const cited = work({ DOI: "10.1234/other.9", title: ["Gadgets in the library"], author: [{ given: "Cy", family: "Placeholder" }] });
  const found = await identifyStray(ev({ pages: [`${PAGE}\nWe follow Placeholder, doi:10.1234/other.9`] }), sources([cited]));
  assert.deepEqual(found.records, []);
  assert.equal(found.sure, false);
});

test("found by title: sure when title and every author are on the page and there is one version", async () => {
  const one = await identifyStray(ev(), sources([work(), work({ DOI: "10.1234/other.9", title: ["Why readers keep other things"] })]));
  assert.equal(one.sure, true, one.reasons.join(" "));
  assert.equal(one.records.length, 1);

  const unsure = async (e: StrayEvidence, works: Array<ReturnType<typeof work>>) => {
    const f = await identifyStray(e, sources(works));
    assert.equal(f.sure, false);
    return f.reasons.join(" ");
  };
  assert.match(await unsure(ev(), [work(), work({ DOI: "10.9999/again.1" })]), /more than once/);
  assert.match(await unsure(ev(), [work({ author: [{ given: "Ada", family: "Example" }, { given: "Dee", family: "Missing" }] })]), /Not all of the authors/);
  assert.match(await unsure(ev({ pages: ["Notes\nAda Example and Ben Sample\nmore words about the studies of notes"], headline: "Notes" }), [work({ title: ["Notes"] })]), /short title/);
  assert.match(await unsure(ev(), [work({ type: "book" })]), /book/);
  assert.match(await unsure(ev({ pages: [`Supplementary material for\n${PAGE}`] }), [work()]), /beside it/);
  // The preprint of it is the same work, not a second version to choose between.
  assert.equal((await identifyStray(ev(), sources([work(), work({ DOI: "10.2139/ssrn.1", type: "posted-content" })]))).sure, true);
});

test("another paper whose title this one's contains, or differs from by a number, is never certain", async () => {
  const older = work({ DOI: "10.1234/old.1", title: ["Calibrated trust in library gadgets"], issued: { "date-parts": [[2004]] } });
  const pdf = (title: string, more = "") => ev({ pages: [`${title}\nAda Example and Ben Sample\nUniversity of Nowhere\nAbstract. We look again at the gadgets of the library, and at who trusts them.${more}`], headline: title });
  const unsure = async (e: StrayEvidence, works: Array<ReturnType<typeof work>>) => assert.equal((await identifyStray(e, sources(works))).sure, false);
  assert.equal((await identifyStray(pdf("Calibrated trust in library gadgets"), sources([older]))).sure, true);
  await unsure(pdf("Calibrated trust in library gadgets: Ten years on with students"), [older]);
  // The rest of the title is set smaller, so that only the page gives it.
  await unsure({ ...pdf("Calibrated trust in library gadgets\nTen years on with students"), headline: "Calibrated trust in library gadgets" }, [older]);
  await unsure({ ...pdf("Calibrated trust in library gadgets\nA Replication"), headline: "Calibrated trust in library gadgets" }, [older]);
  await unsure(pdf("Calibrated trust in library gadgets: Part 1"), [work({ title: ["Calibrated trust in library gadgets: Part 2"] })]);
  // A footnote names the paper it builds on, with its DOI.
  await unsure(pdf("Calibrated trust in library gadgets: Ten years on with students", "\nExtends Example and Sample, Calibrated trust in library gadgets, doi:10.1234/old.1"), [older]);
  // A chapter prints the DOI, title and author of its book.
  await unsure({ ...pdf("Calibrated trust in library gadgets", "\ndoi:10.1234/old.1"), headline: "Plans" }, [work({ ...older, type: "book" })]);

  // Both are known, and Zotero holds only the older: the PDF does not go under it.
  const e = pdf("Calibrated trust in library gadgets: Ten years on with students");
  const found = await identifyStray(e, sources([older, work({ DOI: "10.1234/new.1", title: ["Calibrated trust in library gadgets: Ten years on with students"], issued: { "date-parts": [[2020]] } })]));
  assert.equal(found.records[0].DOI, "10.1234/new.1");
  const plan = planStray(stray(), e, found, { entries: [entry("ENTRY001", { title: "Calibrated trust in library gadgets", DOI: "10.1234/old.1", date: "2004" })], attachments: [] });
  assert.deepEqual([plan.action, plan.item?.DOI], ["create", "10.1234/new.1"]);
});

test("an entry matched by title alone is certain only with the same title and the same kind of record", async () => {
  const found = await identifyStray(ev(), sources([work()]));
  const at = (over: Record<string, unknown>) => planStray(stray(), ev(), found, { entries: [entry("ENTRY001", { DOI: "", ...over })], attachments: [] });
  assert.deepEqual([at({}).action, at({}).sure], ["attach", true]);
  for (const over of [{ title: "Why readers keep notes: Five small studies, ten years on" }, { itemType: "preprint" }, { creators: [{ creatorType: "author", firstName: "Cy", lastName: "Placeholder" }] }]) assert.notEqual(at(over).action === "attach" && at(over).sure, true, JSON.stringify(over));
});

test("a comment on a paper is not the paper, though it names its DOI, title and author", async () => {
  const f = await identifyStray(ev({ pages: [`Comment on “Why Readers Keep Notes: Five Small Studies” by Ada Example\nCy Placeholder\nhttps://doi.org/10.1234/notes.1`] }), sources([work()]));
  assert.equal(f.sure, false);
});

test("a service that does not answer is an error, never 'not known'", async () => {
  const down: StraySources = { getJson: async () => Promise.reject(new Error("HTTP 503")), getText: async () => Promise.reject(new Error("HTTP 503")) };
  await assert.rejects(identifyStray(ev(), down), /503/);
});

test("printed identifiers: the address, the properties and the first page", () => {
  assert.deepEqual(printedIds(ev({ pages: ["arXiv:2402.01234v3 [cs.HC] 3 Feb 2024"], metaSubject: "J Synth, doi:10.1234/notes.1" })), { arxivId: "2402.01234", dois: ["10.1234/notes.1"] });
});

test("it goes under the entry Zotero has, without asking only when nothing is left to choose", async () => {
  const found = await identifyStray(ev(), sources([work()]));
  const at = (entries: ZoteroEntry[], attachments: ZoteroEntry[] = [], s = stray()) => planStray(s, ev(), found, { entries, attachments });

  assert.equal(at([]).action, "create");
  assert.equal(at([]).sure, true);
  const has = at([entry("ENTRY001")]);
  assert.deepEqual([has.action, has.target?.key, has.sure], ["attach", "ENTRY001", true]);

  const second = at([entry("ENTRY001")], [pdfOf("ENTRY001", "bbb")]);
  assert.deepEqual([second.action, second.sure], ["attach", false]);
  assert.match(second.reasons.join(" "), /another PDF/);

  const other = at([entry("ENTRY001", { DOI: "10.7777/conference.1" })]);
  assert.deepEqual([other.action, other.sure], ["attach", false]);

  const twin = at([entry("ENTRY001")], [pdfOf("ENTRY001", "aaa")]);
  assert.deepEqual([twin.action, twin.sure, twin.copyOf], ["duplicate", false, "OTHERPDF"]);
  // Highlights on this copy: it is never offered for the bin.
  assert.equal(at([entry("ENTRY001")], [pdfOf("ENTRY001", "aaa")], stray({}, 3)).action, "attach");
});

test("what no index knows is looked for in Zotero by its first page; a short title needs a line of its own", () => {
  const none = { records: [], sure: false, reasons: ["No published record matches its title and author."] };
  const page = ev({ pages: ["Plans and gadgets\nAda Example\nNowhere Press"], headline: undefined, filename: "x1.pdf" });
  const lib = (title: string) => ({ entries: [entry("ENTRY001", { title, DOI: "" })], attachments: [] });
  assert.equal(planStray(stray(), page, none, lib("Plans and gadgets")).target?.key, "ENTRY001");
  const not = planStray(stray(), page, none, lib("Plans"));
  assert.equal(not.action, null);
  assert.equal(not.item?.title, "Plans and gadgets");
});

test("the details the PDF gives of itself", () => {
  const d = draftItem({ pages: ["Implications of Notes\nAda Example\nKeynote, Nowhere 2022"], metaTitle: "<em>Implications of Notes</em>", metaAuthor: "Ada Example; Ben Sample" });
  assert.deepEqual(d, { itemType: "presentation", title: "Implications of Notes", creators: [{ creatorType: "author", firstName: "Ada", lastName: "Example" }, { creatorType: "author", firstName: "Ben", lastName: "Sample" }], date: "2022" });
});

test("what the owner types is a DOI, an arXiv id or a title", async () => {
  const src = sources([work()], { "2402.01234": "Notes" });
  assert.equal((await findRecords("https://doi.org/10.1234/notes.1", src))[0].DOI, "10.1234/notes.1");
  assert.equal((await findRecords("2402.01234", src))[0].archiveID, "arXiv:2402.01234");
  assert.equal((await findRecords("why readers keep notes", src)).length, 1);
  assert.deepEqual(await findRecords("10.1234/none.0", src), []);
});

test("only plain fields of a known type reach Zotero", () => {
  assert.equal(cleanItem({ itemType: "attachment", title: "x" }), null);
  assert.equal(cleanItem({ itemType: "book", title: " " }), null);
  assert.deepEqual(cleanItem({ itemType: "book", title: " A ", parentItem: "ABCDEFGH", deleted: 1, collections: ["X"], creators: [{ lastName: "Example", firstName: "Ada", evil: 1 }, {}] }), {
    itemType: "book",
    title: "A",
    creators: [{ creatorType: "author", firstName: "Ada", lastName: "Example" }],
  });
});

/** A small Zotero library behind ZoteroCall. */
function library(items: Record<string, Record<string, any>>, fail?: (method: string, path: string, applied: () => void) => { status: number; json: any } | Error | undefined) {
  let version = 10;
  const at = new Map(Object.entries(items).map(([k, data]) => [k, { version: 1, data: { key: k, ...data } as Record<string, any> }]));
  const writes: string[] = [];
  const call: ZoteroCall = async (method, path, body, want) => {
    const key = path.match(/^\/items\/(\w+)/)?.[1];
    const apply = () => {
      if (method === "PATCH") {
        Object.assign(at.get(key!)!.data, body);
        at.get(key!)!.version = ++version;
      }
    };
    if (method !== "GET") writes.push(`${method} ${path} ${JSON.stringify(body)}`);
    const f = fail?.(method, path, apply);
    if (f instanceof Error) throw f;
    if (f) return f;
    if (path.endsWith("/children")) return { status: 200, json: [...at].filter(([, i]) => i.data.parentItem === key && !i.data.deleted).map(([k, i]) => ({ key: k, ...i })) };
    if (method === "POST") {
      const data = (body as Array<Record<string, any>>)[0];
      at.set("NEWENTRY", { version: ++version, data: { key: "NEWENTRY", ...data } });
      return { status: 200, json: { successful: { "0": { key: "NEWENTRY", version } } } };
    }
    const it = at.get(key!);
    if (!it) return { status: 404, json: null };
    if (method === "GET") return { status: 200, json: { key, version: it.version, data: structuredClone(it.data) } };
    if (want !== undefined && want !== it.version) return { status: 412, json: null };
    apply();
    return { status: 204, json: null };
  };
  return { call, at, writes };
}
const PDF = { itemType: "attachment", contentType: "application/pdf", filename: "x.pdf", md5: "aaa", title: "x", tags: [{ tag: "mine" }], collections: ["COLL0001"] };
const NOTE = { itemType: "annotation", parentItem: "STRAY001" };

test("filing changes the PDF's parent and nothing else, and undoing puts all of it back", async () => {
  const z = library({ STRAY001: { ...PDF }, MARK0001: { ...NOTE } });
  const before = structuredClone(z.at.get("STRAY001")!.data);
  const done = await fileStray(z.call, "STRAY001", { kind: "create", item: { itemType: "book", title: "A" } });
  assert.deepEqual(z.at.get("STRAY001")!.data, { ...before, parentItem: "NEWENTRY", collections: [] });
  assert.deepEqual(z.at.get("NEWENTRY")!.data.collections, ["COLL0001"], "the new entry stands where the PDF stood");
  assert.equal(z.at.get("MARK0001")!.version, 1, "the highlights are not touched");
  assert.deepEqual(await undoStray(z.call, "STRAY001", done), { entryKept: false });
  assert.deepEqual(z.at.get("STRAY001")!.data, { ...before, parentItem: false });
  assert.equal(z.at.get("NEWENTRY")!.data.deleted, 1, "the entry made for it goes to the bin");
  assert.ok(!z.writes.some((w) => w.startsWith("DELETE")));
});

test("undoing keeps an entry that was edited or used since, and one that was there before", async () => {
  const z = library({ STRAY001: { ...PDF } });
  const done = await fileStray(z.call, "STRAY001", { kind: "create", item: { itemType: "book", title: "A" } });
  z.at.set("NOTE0001", { version: 1, data: { key: "NOTE0001", itemType: "note", parentItem: "NEWENTRY" } });
  assert.deepEqual(await undoStray(z.call, "STRAY001", done), { entryKept: true });
  assert.equal(z.at.get("NEWENTRY")!.data.deleted, undefined);

  const y = library({ STRAY001: { ...PDF }, ENTRY001: { itemType: "book", title: "A" } });
  const put = await fileStray(y.call, "STRAY001", { kind: "attach", itemKey: "ENTRY001" });
  await undoStray(y.call, "STRAY001", put);
  assert.equal(y.at.get("ENTRY001")!.version, 1);
  // Moved by hand in Zotero since: left where it is.
  const again = await fileStray(y.call, "STRAY001", { kind: "attach", itemKey: "ENTRY001" });
  y.at.get("STRAY001")!.data.parentItem = "ENTRY002";
  await assert.rejects(undoStray(y.call, "STRAY001", again), StrayGoneError);
});

test("an undo that was cut short can be finished", async () => {
  let down = true;
  const z = library({ STRAY001: { ...PDF } }, (m, p) => (down && m === "GET" && p === "/items/NEWENTRY" ? new Error("timeout") : undefined));
  const done = await fileStray(z.call, "STRAY001", { kind: "create", item: { itemType: "book", title: "A" } });
  await assert.rejects(undoStray(z.call, "STRAY001", done), /timeout/);
  down = false;
  assert.deepEqual(await undoStray(z.call, "STRAY001", done), { entryKept: false });
  assert.equal(z.at.get("NEWENTRY")!.data.deleted, 1);
});

test("what is about to be done is told first, can be called off, and is recognised afterwards", async () => {
  const z = library({ STRAY001: { ...PDF } });
  const make = { kind: "create" as const, item: { itemType: "book", title: "Notes on gadgets" } };
  await assert.rejects(fileStray(z.call, "STRAY001", make, () => Promise.reject(new Error("no"))), /no/);
  assert.deepEqual(z.writes, []);
  let intent: any;
  await fileStray(z.call, "STRAY001", make, async (i) => void (intent = { ...i, title: "Notes on gadgets" }));
  const back = await recoverStray(z.call, "STRAY001", intent);
  assert.deepEqual([back?.itemKey, back?.collections, back?.created], ["NEWENTRY", ["COLL0001"], true]);
  assert.deepEqual(await undoStray(z.call, "STRAY001", back!), { entryKept: true });
  z.at.get("STRAY001")!.data.parentItem = "NEWENTRY";
  // Filed by hand somewhere else instead: not ours to undo.
  assert.equal(await recoverStray(z.call, "STRAY001", { ...intent, title: "Another work" }), null);
});

test("a PDF filed by hand meanwhile is not moved", async () => {
  const z = library({ STRAY001: { ...PDF, parentItem: "ENTRY009" } });
  await assert.rejects(fileStray(z.call, "STRAY001", { kind: "create", item: { itemType: "book", title: "A" } }), StrayGoneError);
  assert.deepEqual(z.writes, []);
});

test("a move that fails leaves no empty entry; one whose answer was lost keeps its entry", async () => {
  const onMove = (then: (applied: () => void) => { status: number; json: any } | Error) => (m: string, p: string, applied: () => void) => (m === "PATCH" && p === "/items/STRAY001" ? then(applied) : undefined);
  const no = library({ STRAY001: { ...PDF } }, onMove(() => ({ status: 412, json: null })));
  await assert.rejects(fileStray(no.call, "STRAY001", { kind: "create", item: { itemType: "book", title: "A" } }), /Zotero changed/);
  assert.equal(no.at.get("NEWENTRY")!.data.deleted, 1);

  const lost = library({ STRAY001: { ...PDF } }, onMove((applied) => (applied(), new Error("socket hang up"))));
  assert.equal((await fileStray(lost.call, "STRAY001", { kind: "create", item: { itemType: "book", title: "A" } })).itemKey, "NEWENTRY");
  assert.equal(lost.at.get("NEWENTRY")!.data.deleted, undefined);
});

test("only a second copy with nothing marked on it goes to the bin, and it comes back", async () => {
  const copy = { ...PDF, parentItem: "ENTRY001" };
  const z = library({ STRAY001: { ...PDF }, OTHERPDF: copy });
  const done = await fileStray(z.call, "STRAY001", { kind: "bin", copyOf: "OTHERPDF" });
  assert.equal(z.at.get("STRAY001")!.data.deleted, 1);
  await undoStray(z.call, "STRAY001", done);
  assert.equal(z.at.get("STRAY001")!.data.deleted, 0);

  await assert.rejects(fileStray(library({ STRAY001: { ...PDF }, OTHERPDF: copy, MARK0001: { ...NOTE } }).call, "STRAY001", { kind: "bin", copyOf: "OTHERPDF" }), /so it was kept/);
  await assert.rejects(fileStray(library({ STRAY001: { ...PDF }, OTHERPDF: { ...copy, deleted: 1 } }).call, "STRAY001", { kind: "bin", copyOf: "OTHERPDF" }), /this one was kept/);
});
