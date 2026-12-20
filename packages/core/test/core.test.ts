// Tests for @lit-workbench/core: the logic the CLI and the viewer API now share.
import { test } from "node:test";
import assert from "node:assert/strict";
import { titleTokens, zoteroMatchStrength, isPreprintDoi, recordArxivId } from "../src/match.ts";
import { normalizeAuthors, normalizeTitle } from "../src/normalize.ts";
import { cleanAbstract } from "../src/abstractPolicy.ts";
import { inferLenses } from "../src/lensInfer.ts";
import { isWebPageItem, matchStrength, matchableZoteroItem, zoteroCopyPreference, zoteroItemDoi } from "../src/zoteroItem.ts";
import { preScreenCandidate, screenRecord } from "../src/preScreen.ts";
import { disciplineFromVenue, resolveDiscipline } from "../src/discipline.ts";
import { COLOUR_CLASSES, ZOTERO_HEX, colourClassOf, documentOrder, effectivePalette, overrideTagOf, pageOf, paperReadDepthFor } from "../src/highlights.ts";
import { scoreRelevance, scorePapers, tierFromScore } from "../src/relevance.ts";
import { DEFAULT_ADMISSION, admit, parseAdmissionConfig } from "../src/admission.ts";
import { classifyPaperVerification, paperStage, summarizeLedgerRows } from "../src/pipeline.ts";
import { validateLitConfig, type LitConfig } from "../src/litConfig.ts";

const ABSTRACT =
  "We study how teachers rely on large language model assistants when planning lessons, and whether that reliance " +
  "reduces their own deliberation. Interviews with thirty teachers show cognitive offloading of routine drafting, " +
  "with metacognitive monitoring kept for adapting tasks to their classes.";

test("titleTokens joins en-dash prefixes and bounds its cache", () => {
  assert.deepEqual(titleTokens("De–Skilling in Practice"), titleTokens("Deskilling in Practice"));
  for (let i = 0; i < 50_005; i++) {
    assert.ok(titleTokens(`Unique Synthetic Paper Title Number ${i}`).includes(String(i)));
  }
});

test("matchStrength reads Zotero item data the way the CLI worker does", () => {
  const data = {
    title: "LLMs as Teaching Assistants: A Field Study",
    creators: [{ creatorType: "author", lastName: "Kim", firstName: "Ana" }, { creatorType: "editor", name: "Org Press" }],
    date: "2024-05-01",
    DOI: "https://doi.org/10.1145/1234.5678",
    url: "https://arxiv.org/abs/2401.01234v2",
  };
  const item = matchableZoteroItem(data);
  assert.deepEqual(item, { title: data.title, authors: ["Ana Kim", "Org Press"], year: 2024, doi: "10.1145/1234.5678", arxivId: "2401.01234" });
  assert.equal(matchStrength({ title: "x", doi: "10.1145/1234.5678" }, data), 3);
  assert.equal(matchStrength({ title: "x", arxiv_id: "2401.01234" }, data), 2.5);
  const byTitle = matchStrength({ title: "Large Language Models as Teaching Assistants: a field study", authors: ["Kim, A."], year: 2023 }, data);
  assert.ok(byTitle > 0.8 && byTitle <= 1);
  assert.equal(byTitle, zoteroMatchStrength({ title: "Large Language Models as Teaching Assistants: a field study", authors: ["Kim, A."], year: 2023 }, item));
  // Year more than two apart: no title match.
  assert.equal(matchStrength({ title: data.title, authors: ["Kim"], year: 2019 }, data), 0);
  assert.ok(isPreprintDoi("10.5281/zenodo.123"));
});

test("overrideTagOf takes the deepest override tag", () => {
  assert.equal(overrideTagOf([{ tag: "#Unread" }, { tag: " #deep " }]), "#deep");
  assert.equal(overrideTagOf(undefined), null);
});

test("pre-screen uses built-in terms without a config and the config's terms with one", () => {
  const builtIn = preScreenCandidate("Teachers and cognitive offloading", ABSTRACT);
  assert.equal(builtIn.decision, "maybe");
  const cfg: LitConfig = { screening: { pre_screen: { context_terms: ["astronomy"], mechanism_terms: ["telescope\\w*"], exclusion_reason: "off_topic" } } };
  const custom = preScreenCandidate("Teachers and cognitive offloading", ABSTRACT, cfg);
  assert.equal(custom.decision, "exclude");
  assert.equal(custom.reason, "off_topic");
  assert.match(custom.rationale, /0 domain context terms/);
  assert.equal(screenRecord("Teachers and AI", "too short").decision, "needs_abstract");
});

test("discipline: built-in venue rules, or the config's rules when it lists disciplines", () => {
  assert.equal(disciplineFromVenue({ venue: "Proceedings of CHI 2025" }), "HCI");
  assert.equal(disciplineFromVenue({ doi: "10.18653/v1/2023.bea-1.1" }), "AIEd");
  const cfg: LitConfig = { disciplines: [{ id: "Astro", venue_patterns: ["astrophys"] }] };
  assert.equal(disciplineFromVenue({ venue: "Proceedings of CHI 2025" }, cfg), undefined);
  assert.equal(disciplineFromVenue({ venue: "The Astrophysical Journal" }, cfg), "Astro");
  assert.equal(resolveDiscipline({ venue: "Teaching and Teacher Education", title: "Teacher efficacy over time" }), "Education");
  assert.equal(resolveDiscipline({ venue: "Teaching and Teacher Education", title: "ChatGPT in lesson planning" }), "AIEd");
});

test("palette: colour classes, Zotero hex values and lit.config.yaml overrides", () => {
  assert.equal(COLOUR_CLASSES.size, 8);
  assert.equal(ZOTERO_HEX.purple, "#a28ae5");
  assert.equal(colourClassOf("#ffd400"), "yellow");
  assert.equal(colourClassOf("#a28ae5"), "purple");
  assert.equal(colourClassOf("#808080"), "grey");
  assert.equal(colourClassOf(null), "grey");
  const palette = effectivePalette({ zotero: { highlight_palette: { grey: { label: "methods" } } } });
  assert.equal(palette.find((p) => p.cls === "grey")?.meaning, "methods");
  assert.equal(palette.find((p) => p.cls === "grey")?.hex, "#aaaaaa");
});

test("annotation order and page labels", () => {
  const a = (key: string, attachment_key: string, sort_index: string) => ({ key, attachment_key, sort_index, page_index: 2, page_label: null });
  const ordered = documentOrder([a("k3", "B", "1"), a("k2", "A", "2"), a("k1", "A", "1")], "A");
  assert.deepEqual(ordered.map((x) => x.key), ["k1", "k2", "k3"]);
  assert.equal(pageOf({ page_label: null, page_index: 2 }), "3");
  assert.equal(pageOf({ page_label: "iv", page_index: 2 }), "iv");
});

test("read depth follows Zotero", () => {
  assert.equal(paperReadDepthFor({ read_depth: "abstract_only", markdown_path: undefined }, "deep_read"), "human_read_deep");
  assert.equal(paperReadDepthFor({ read_depth: "human_skimmed", markdown_path: "x.md" }, "unread"), "fulltext_unread");
  assert.equal(paperReadDepthFor({ read_depth: "human_skimmed", markdown_path: "x.md" }, "unread", null, true), "agent_extracted");
});

test("relevance: score, tiers, and scorePapers with a fixed year", () => {
  const r = scoreRelevance({ cited_by_included: 5, cites_included: 8, queries: 3, terms: 8, citation_count: 0, year: 2020 }, 2026);
  assert.equal(r.score, 90);
  assert.equal(tierFromScore(r.score), "tier1");
  assert.equal(tierFromScore(30), "tier2");
  const papers = [
    { id: "a", title: "Teachers and cognitive offloading", abstract: ABSTRACT, year: 2024, citation_count: 10, discovery_events: [] },
    { id: "b", title: "Unrelated", year: 2024, discovery_events: [{ method: "database_search" as const, run_id: "r1", date: "2024-01-01", agent_or_human: "agent" as const }] },
  ];
  const scored = scorePapers(papers, [{ source_id: "b", target_id: "a" }], { r1: [{ paper_id: "a" }] }, new Set(["r1"]), { currentYear: 2026 });
  assert.equal(scored.get("a")?.cited_by_included, 1);
  assert.equal(scored.get("b")?.cites_included, 1);
  assert.equal(scored.get("a")?.relevance.parts.queries, 5);
  assert.equal(scored.get("b")?.relevance.parts.queries, 5);
});

test("admission rule and its config", () => {
  assert.equal(admit({ decided_by: "agent_draft", agent_screen: undefined }).reason, "not scored yet");
  assert.throws(() => parseAdmissionConfig({ min_proximity: 11 }, "x.json"), /x\.json: min_proximity/);
  assert.equal(parseAdmissionConfig({}).min_proximity, DEFAULT_ADMISSION.min_proximity);
});

test("pipeline stage, PRISMA verification and ledger totals", () => {
  assert.equal(paperStage({ markdown_path: undefined, zotero_status: "in_zotero_pdf", read_depth: "abstract_only" }, false), 4);
  assert.equal(classifyPaperVerification({ discovery_events: [{ method: "citation_forward" }] }), "citation_verified");
  assert.equal(classifyPaperVerification({}), "unverified_curated");
  const s = summarizeLedgerRows([
    { input_tokens: 10, output_tokens: 5, estimated_usd: 0.1, measurement: "exact_api", task_type: "screen" },
    { input_tokens: 1 },
  ] as never);
  assert.equal(s.total_runs, 2);
  assert.equal(s.total_input_tokens, 11);
  assert.equal(s.by_measurement.exact_api, 1);
});

test("validateLitConfig rejects a bad regex", () => {
  assert.throws(() => validateLitConfig({ screening: { pre_screen: { context_terms: ["("] } } }, "lit.config.yaml"), /Invalid regex/);
  assert.deepEqual(validateLitConfig(null, "lit.config.yaml"), {});
});

test("a versioned arXiv DOI or id still matches the Zotero copy by arXiv id", () => {
  assert.equal(recordArxivId({ doi: "10.48550/arXiv.2301.12345v2" }), "2301.12345");
  assert.equal(recordArxivId({ arxiv_id: "2301.12345v3" }), "2301.12345");
  assert.equal(recordArxivId({ arxiv_id: "2301.12345" }), "2301.12345");
  assert.equal(recordArxivId({ doi: "10.1145/3544548.3581234" }), "");
  const item = { title: "Something Else Entirely", creators: [], url: "https://arxiv.org/abs/2301.12345" };
  assert.equal(matchStrength({ title: "A Renamed Preprint", doi: "10.48550/arXiv.2301.12345v2" }, item), 2.5);
  assert.equal(matchStrength({ title: "A Renamed Preprint", arxiv_id: "2301.12345v2" }, item), 2.5);
});

test("the helpers the viewer API feeds database values to tolerate missing or odd values", () => {
  assert.equal(normalizeTitle(undefined), "");
  assert.equal(normalizeTitle(null), "");
  assert.deepEqual(titleTokens(undefined), []);
  assert.deepEqual(normalizeAuthors("Smith, J."), []);
  assert.deepEqual(normalizeAuthors(["Smith, J.", null, 42]), ["J. Smith"]);
  assert.equal(cleanAbstract(123 as never), "123");
  const lenses = [{ id: "a", name: "A", description: "cognitive offloading" }] as never;
  assert.doesNotThrow(() =>
    inferLenses(lenses, [
      { id: "1", title: "Cognitive offloading", keywords: ["offloading"], lens_ids: ["a"] },
      { id: "2", title: "Another work", keywords: [null, 7] as never, lens_ids: [] },
    ])
  );
});

test("zoteroItemDoi reads the DOI field, then Extra, then a publisher /doi/ link", () => {
  assert.equal(zoteroItemDoi({ DOI: "10.1177/0018720810376055", url: "https://dl.acm.org/doi/10.1145/1.2" }), "10.1177/0018720810376055");
  assert.equal(zoteroItemDoi({ extra: "Type: article\nDOI: 10.1002/kpm.378" }), "10.1002/kpm.378");
  assert.equal(zoteroItemDoi({ url: "https://journals.sagepub.com/doi/epub/10.1177/02632764211049475" }), "10.1177/02632764211049475");
  assert.equal(zoteroItemDoi({ url: "https://dl.acm.org/doi/epdf/10.1145/2317956.2317968" }), "10.1145/2317956.2317968");
  assert.equal(zoteroItemDoi({ url: "https://dl.acm.org/doi/10.1145/3630107?casa_token=x" }), "10.1145/3630107");
  assert.equal(zoteroItemDoi({ url: "https://www.fast.ai/posts/2026-01-21-reading-LLMs/" }), undefined);
  assert.equal(zoteroItemDoi(undefined), undefined);
  // The view a link names after the DOI is not part of it.
  assert.equal(zoteroItemDoi({ url: "https://onlinelibrary.wiley.com/doi/10.1111/j.1467-8721.2008.00599.x/full" }), "10.1111/j.1467-8721.2008.00599.x");
  assert.equal(zoteroItemDoi({ url: "https://onlinelibrary.wiley.com/doi/abs/10.1002/kpm.378/abstract" }), "10.1002/kpm.378");
  assert.equal(zoteroItemDoi({ url: "https://www.emerald.com/insight/content/doi/10.1108/JD-01-2020-0001/full/html" }), "10.1108/jd-01-2020-0001");
  assert.equal(zoteroItemDoi({ url: "https://dl.acm.org/doi/10.1145/3630107/" }), "10.1145/3630107");
  // A chapter's link often names its book: a book section, and a /doi/book/ link, give no DOI.
  assert.equal(zoteroItemDoi({ itemType: "bookSection", url: "https://journals.sagepub.com/doi/10.4135/9781446200001.n3" }), undefined);
  assert.equal(zoteroItemDoi({ url: "https://journals.sagepub.com/doi/book/10.4135/9781446200001" }), undefined);
  assert.equal(zoteroItemDoi({ url: "https://doi.org/10.1177/02632764211049475" }), "10.1177/02632764211049475");
});

test("a saved web page of a paper does not outrank the paper's own record in a match", () => {
  const rec = { title: "Emotions and the Systematization of Connective Labor", authors: ["Allison J. Pugh"], year: 2021, doi: "10.1177/02632764211049475" };
  const web = { itemType: "webpage", title: rec.title, url: "https://journals.sagepub.com/doi/epub/10.1177/02632764211049475" };
  assert.ok(matchStrength(rec, web) > 0, "the web page matches by the DOI in its link");
  assert.equal(isWebPageItem(web), true);
  assert.equal(isWebPageItem({ itemType: "journalArticle" }), false);
  // Published record, then preprint record, then a saved web page (even of an arXiv abstract).
  assert.ok(zoteroCopyPreference({ itemType: "journalArticle" }) > zoteroCopyPreference({ itemType: "preprint" }));
  assert.ok(zoteroCopyPreference({ itemType: "preprint" }) > zoteroCopyPreference({ itemType: "webpage" }));
});
