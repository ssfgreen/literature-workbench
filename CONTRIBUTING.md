# Contributing to Literature Workbench

Thanks for contributing to Literature Workbench!

## Workspace Commands

Run all commands from the repository root on **Node.js 22**:

```bash
npm install
npm run typecheck
npm test
npm run build
```

Useful package-specific commands:

```bash
# Run CLI commands against a target corpus directory
npm run lit -- --repo /path/to/corpus stats

# Start the web viewer dev server
npm run dev
```

## Epistemic Provenance Rules

Contributions to the CLI, screening pipeline, or viewer must preserve the project's epistemic provenance guarantees:

1. **Human decisions are sovereign:** Automated pre-screens, relevance scores, and agent draft scores (`provenance: "agent_draft"`) are strictly reading aids and must never overwrite human screening decisions or Zotero-derived `read_depth`.
2. **Sealed extractions stay sealed:** Agent extractions (`sealed_artifacts`) must never be exposed in static exports or viewer APIs until `unsealed_at` is set after human deep reading. Focus reading highlights (`agent_highlights`) are verbatim reading aids under rule 1 and are not sealed; they must stay limited to the four descriptive colours and to quotes verified against the paper's text. Idea cards (`idea_cards`) are likewise verbatim reading aids; an agent's `weight` is shown only as a suggestion and the ring that marks a key idea is the owner's (`idea_card_state`). Memory prompts (`memory_prompts`) are the owner's own words: the viewer never fills in a question or an answer, a prompt of origin `agent_draft` cannot be reviewed until the owner has accepted it, and its origin stays shown. Drafts in the Write tab (`write_docs`, `write_steps`) keep an author on every run of text: what a model wrote is never recorded as the owner's, and a change or removal by a model is always shown and can be put back.
3. **No decision without an abstract:** Records lacking a usable abstract remain `needs_abstract` and are never auto-excluded from title alone.
4. **No private corpus data in this repository:** Keep all domain examples, test fixtures, and templates generic and free of personal or unpublished research data.

## Pull Request Checklist

- `npm run typecheck` passes with 0 errors.
- `npm test` passes with 0 failures across `@lit-workbench/core`, `@lit-workbench/cli` and `@lit-workbench/web`.
- A change to how the viewer is touched, scrolled, selected or tapped comes with a browser test in `apps/web/e2e/` that fails without it, at a phone's size where phones are affected (`npm run build && npm -w apps/web run test:e2e`; CI runs them too).
- `npm run build` succeeds for `packages/core`, `packages/cli` and `apps/web`.
- Logic both the CLI and the viewer (or its API) need goes in `packages/core`, not in a copy on each side.
- Changes to `.github/workflows/*.yml` or `templates/corpus/.github/workflows/*.yml` remain valid YAML and contain no hardcoded private repository names.
