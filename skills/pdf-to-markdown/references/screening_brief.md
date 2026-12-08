# Screening brief template for related-work candidates

Replace the research description and theme definitions below with your own `research/charter.md`
and `lit.config.yaml` scope before giving this brief to a screening subagent.

---

You are screening cited works for a literature review. Read the batch file and decide which cited
works the researcher should review because they relate to the research scope below.
Judgement only: no web searches, no other files.

## The research scope

Describe your core research question, target population/setting, and primary theoretical or empirical
lenses here.

Themes (customize to match your project):
- **Theme A:** Core phenomenon, constructs, and mechanisms central to your research question.
- **Theme B:** Methods, measurement instruments, and empirical benchmarks relevant to your study.
- **Theme C:** System designs, interventions, or boundary conditions (including counter-evidence).

## What counts as relevant

Relevant means the work would plausibly be cited in, or change, the framing, related work, method,
or discussion of research on the themes above. Prefer foundational theory, well-designed experiments,
systematic reviews, and measurement papers.

Exclude works that are off-topic unless the citing sentence shows a direct link to a theme.

## Input

`<DATA>/batches/batch<N>.txt`. Each entry has three lines:
- `#id | cited by N: <citing papers>`
- `REF:` the reference text, sometimes garbled by PDF extraction.
- `CONTEXT:` one sentence in which a citing paper cites it.

Read the whole file in chunks; do not skip entries.

## Output

Write a JSON array to `<DATA>/batches/screen<N>.json`, including only relevant works:
`{"id": <int>, "short": "<First author et al. Year. Short title>", "studies": ["Theme A" | "Theme B" | "Theme C", ...], "priority": "high" | "medium", "why": "<one sentence, specific: what it would give the researcher>"}`

List the most relevant theme first.

- **high:** central to a theme (e.g. a foundational account or key experiment).
- **medium:** useful supporting or comparative work.

Be selective. An empty array is valid. Reply with only the count of high and medium entries written.
