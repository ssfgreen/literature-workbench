import assert from "node:assert/strict";
import test from "node:test";
import { extractAbstractFromMarkdown } from "../src/abstractExtract.ts";

const CHARITY =
  "The Foundation is an independent charity dedicated to breaking the link between family income and achievement. " +
  "We support schools, nurseries and colleges to improve teaching and learning through better use of evidence.";
const PROJECT =
  "The trial aimed to evaluate the impact of the assistant on the time teachers spend planning lessons. " +
  "Participating teachers used their allocated approach over ten weeks during the autumn term, and schools were randomised to two groups.";
const CONCLUSION = "1. Teachers in the assistant group spent less time preparing lessons and resources than teachers in the other group.";

const report = (summaryHeading: string): string =>
  [
    "<!-- page 1 -->",
    "Evaluation Report",
    "<!-- page 2 -->",
    CHARITY,
    "<!-- page 3 -->",
    "## **Contents**",
    "|Executive summary ........ 5|\n|---|\n|Introduction ........ 7|",
    "<!-- page 5 -->",
    summaryHeading,
    "### The project",
    PROJECT,
    "Table 1: Key conclusions",
    "##### **Key conclusions**",
    CONCLUSION,
    "<!-- page 7 -->",
    "## Introduction",
    "Lesson planning takes up a large share of the working week of teachers. This section reviews what is known about it.",
  ].join("\n\n");

test("a report's executive summary is used, not the publisher's page before it", () => {
  const found = extractAbstractFromMarkdown(report("## Executive summary"));
  assert.equal(found?.source, "pdf");
  assert.equal(found?.method, "executive_summary");
  assert.equal(found?.text, `${PROJECT} ${CONCLUSION}`);
});

test("without an executive summary heading the opening text is still only an excerpt", () => {
  const found = extractAbstractFromMarkdown(report("## Overview"));
  assert.equal(found?.source, "pdf_excerpt");
});

test("a labelled abstract on the opening pages wins over a later executive summary", () => {
  const abstract = `${PROJECT} The time spent on planning fell, and the quality of the lessons did not change.`;
  const md = report("## Executive summary").replace(CHARITY, `## Abstract\n\n${abstract}`);
  const found = extractAbstractFromMarkdown(md);
  assert.equal(found?.method, "abstract_heading");
  assert.equal(found?.text, abstract);
});
