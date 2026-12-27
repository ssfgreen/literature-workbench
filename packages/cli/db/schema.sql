-- Literature review state. The database is the single source of truth; JSONL files in
-- corpus data/ and the viewer's graph.json are snapshots derived from it.
CREATE TABLE IF NOT EXISTS papers (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  year INTEGER,
  venue TEXT,
  doi TEXT,
  arxiv_id TEXT,
  work_type TEXT,
  discipline TEXT,
  reading_tier TEXT,
  read_depth TEXT,
  zotero_status TEXT,
  zotero_item_key TEXT,
  zotero_pdf_key TEXT,
  markdown_path TEXT,
  citation_count INTEGER,
  has_abstract INTEGER NOT NULL DEFAULT 0,
  data TEXT NOT NULL,            -- the full Paper record as JSON (authoritative; columns above mirror it for querying)
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS edges (
  source_id TEXT NOT NULL,
  target_id TEXT NOT NULL,
  edge_type TEXT NOT NULL,
  origin TEXT,
  data TEXT NOT NULL,            -- full Edge JSON
  PRIMARY KEY (source_id, target_id, edge_type)
);
CREATE INDEX IF NOT EXISTS idx_edges_target ON edges(target_id);
CREATE TABLE IF NOT EXISTS search_runs (
  id TEXT PRIMARY KEY,
  date TEXT,
  channel TEXT,
  lens_id TEXT,
  source TEXT,
  query TEXT,
  data TEXT NOT NULL             -- full SearchRun JSON (without hits)
);
CREATE TABLE IF NOT EXISTS search_run_hits (
  run_id TEXT NOT NULL,
  rank INTEGER NOT NULL,
  status TEXT,
  paper_id TEXT,
  screening_id TEXT,
  title TEXT,
  data TEXT NOT NULL,            -- full SearchRunHit JSON
  PRIMARY KEY (run_id, rank)
);
-- Automated / agent pre-screen records (one per identified record), mirrors data/screening_log.jsonl.
CREATE TABLE IF NOT EXISTS screening_log (
  id TEXT PRIMARY KEY,
  paper_id TEXT,
  run_id TEXT,
  stage TEXT,
  decision TEXT,
  reason TEXT,
  decided_by TEXT,
  date TEXT,
  title TEXT,
  doi TEXT,
  has_abstract INTEGER NOT NULL DEFAULT 0,
  data TEXT NOT NULL             -- full ScreeningDecision JSON
);
CREATE INDEX IF NOT EXISTS idx_screening_log_decision ON screening_log(decision);
-- The owner's own screening decisions, made on the site's Screening page. One row per candidate id
-- (the screening_log id / graph node id). Clearing a decision deletes the row.
CREATE TABLE IF NOT EXISTS screening_decisions (
  id TEXT PRIMARY KEY,
  work_id TEXT,                  -- immutable works.work_id once migrated (0006_work_id_references.sql)
  decision TEXT NOT NULL CHECK (decision IN ('include','exclude')),
  note TEXT,
  decided_at TEXT NOT NULL,
  applied_at TEXT                -- set by the worker once `lit candidates apply` has consumed it
);
-- The owner's reading list. item_id is a catalogue paper id (papers.id) or candidate id.
CREATE TABLE IF NOT EXISTS reading_list (
  item_id TEXT PRIMARY KEY,
  work_id TEXT,                  -- immutable works.work_id once migrated (0006_work_id_references.sql)
  added_at TEXT NOT NULL,
  position REAL NOT NULL,        -- manual order; lower comes first
  status TEXT NOT NULL DEFAULT 'to_read' CHECK (status IN ('to_read','reading','done')),
  note TEXT,
  projects TEXT NOT NULL DEFAULT '[]', -- JSON array of project tags, e.g. ["reading","core"]
  -- How deeply the owner means to read it (the plan; papers.read_depth records what was read).
  depth TEXT CHECK (depth IS NULL OR depth IN ('full_read','structured_skim','abstract')),
  note_updated_at TEXT          -- when the note was last changed (which of two edits is the later)
);
-- The owner's current thesis idea (Markdown), one row per saved version; the highest version is the
-- current text. The viewer's Thesis idea tab writes it (/api/thesis-idea, which also seeds version 1),
-- and a screening prompt reads the latest as <thesis_idea>:
--   SELECT text FROM thesis_idea_versions ORDER BY version DESC LIMIT 1
CREATE TABLE IF NOT EXISTS thesis_idea_versions (
  version INTEGER PRIMARY KEY,
  text TEXT NOT NULL,
  saved_at TEXT NOT NULL,
  source TEXT NOT NULL           -- 'seed' or 'viewer'
);
-- Work queue for anything long running (search, Zotero import, PDF conversion, apply screening).
CREATE TABLE IF NOT EXISTS jobs (
  id TEXT PRIMARY KEY,
  type TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'queued' CHECK (status IN ('queued','running','succeeded','failed')),
  payload TEXT,                  -- JSON
  result TEXT,                   -- JSON
  error TEXT,
  run_url TEXT,
  created_at TEXT NOT NULL,
  started_at TEXT,
  finished_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_jobs_status ON jobs(status, created_at);
-- Small whole-file JSON documents (lineages, overrides, cost priors, reviewed audits ...).
CREATE TABLE IF NOT EXISTS documents (
  key TEXT PRIMARY KEY,
  data TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
-- ---------------------------------------------------------------------------------------------
-- Migration 2026-12: the Zotero-anchored reading loop (additive; `lit db migrate` is safe to repeat).
--
-- Zotero is the single reader and the single source of truth for read depth. `lit zotero sync`
-- copies the owner's annotations and child notes into the three tables below (through the files
-- data/zotero_annotations.jsonl, data/zotero_notes.jsonl and data/paper_reading_state.jsonl, which
-- `lit db pull` / `lit db push` keep in step like every other CLI owned table). As elsewhere, `data`
-- is the full record as JSON and the other columns mirror it for querying.
-- ---------------------------------------------------------------------------------------------
-- One row per Zotero annotation on any attachment (PDF, EPUB, snapshot) of a catalogue paper.
CREATE TABLE IF NOT EXISTS zotero_annotations (
  key TEXT PRIMARY KEY,          -- Zotero item key of the annotation
  paper_id TEXT NOT NULL,        -- papers.id of the attachment's parent item
  attachment_key TEXT NOT NULL,  -- Zotero key of the annotated attachment
  type TEXT NOT NULL,            -- highlight | underline | note | text | ink | image
  text TEXT,                     -- highlighted text (null for note, text, ink and image annotations)
  comment TEXT,                  -- the owner's comment
  color TEXT,                    -- the colour as Zotero stores it (#rrggbb)
  colour_class TEXT NOT NULL,    -- nearest of the 8 palette colours: purple yellow green red blue magenta orange grey
  page_index INTEGER,            -- 0-based PDF page from Zotero (null for EPUB and snapshot annotations)
  page_label TEXT,               -- the page label Zotero shows (printed page number)
  sort_index TEXT,               -- Zotero's annotationSortIndex (document order)
  date_modified TEXT,
  version INTEGER,
  data TEXT NOT NULL             -- the full record as JSON (authoritative; columns above mirror it)
);
CREATE INDEX IF NOT EXISTS idx_zotero_annotations_paper ON zotero_annotations(paper_id, attachment_key, sort_index);
CREATE INDEX IF NOT EXISTS idx_zotero_annotations_colour ON zotero_annotations(colour_class);
-- One row per Zotero child note of a catalogue paper's parent item.
CREATE TABLE IF NOT EXISTS zotero_notes (
  key TEXT PRIMARY KEY,
  paper_id TEXT NOT NULL,
  html TEXT NOT NULL,            -- the note as Zotero stores it
  markdown TEXT NOT NULL,        -- the same note converted to Markdown
  is_generated_from_annotations INTEGER NOT NULL DEFAULT 0, -- 1: made by "Add Note from Annotations" (not the owner's own note)
  date_modified TEXT,
  version INTEGER,
  data TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_zotero_notes_paper ON zotero_notes(paper_id);
-- Read depth derived from Zotero activity (not monotonic: it follows Zotero). One row per paper in Zotero.
CREATE TABLE IF NOT EXISTS paper_reading_state (
  paper_id TEXT PRIMARY KEY,
  read_depth TEXT NOT NULL CHECK (read_depth IN ('unread','abstract_read','skimmed','deep_read')),
  derived_from TEXT NOT NULL,    -- zotero_activity | override_tag
  annotation_count INTEGER NOT NULL DEFAULT 0,
  note_count INTEGER NOT NULL DEFAULT 0,      -- the owner's own child notes (generated notes excluded)
  comment_count INTEGER NOT NULL DEFAULT 0,
  pages_spanned INTEGER NOT NULL DEFAULT 0,
  override_tag TEXT,             -- #deep | #skimmed | #unread on the Zotero item, when present
  updated_at TEXT NOT NULL,      -- when the derived state last changed
  data TEXT NOT NULL
);
-- Agent extractions and examiner questions, kept sealed (database only, never in git) until the owner
-- has deep-read the paper. `lit db push` sets unsealed_at once paper_reading_state says deep_read;
-- `lit export` then writes the artifact once to library/extractions/<paper_id>.<kind>.json.
CREATE TABLE IF NOT EXISTS sealed_artifacts (
  paper_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('extraction','relevance','examiner_questions')),
  schema_version TEXT,
  model TEXT,
  body TEXT NOT NULL,            -- JSON
  quotes_passed INTEGER NOT NULL DEFAULT 0,
  quotes_failed INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  unsealed_at TEXT,
  PRIMARY KEY (paper_id, kind)
);
-- The owner's per-project reading state for works in a reading project (written by the viewer's
-- /api/projects endpoint: reading status, priority override, and compare-and-set notes).
CREATE TABLE IF NOT EXISTS project_entry_state (
  project_id TEXT NOT NULL,
  entry_id   TEXT NOT NULL,
  status     TEXT,
  priority   TEXT,
  notes      TEXT,
  notes_rev  INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (project_id, entry_id)
);

-- OpenAlex candidate-to-library citation links, subject keywords and relevance signals
-- (mirrors data/candidate_links.json).
CREATE TABLE IF NOT EXISTS candidate_links (
  id TEXT PRIMARY KEY,
  openalex_id TEXT,
  topic TEXT,
  citation_count INTEGER,
  relevance_score REAL NOT NULL DEFAULT 0,
  data TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_candidate_links_relevance ON candidate_links(relevance_score DESC);

CREATE TABLE IF NOT EXISTS paper_keywords (
  paper_id TEXT PRIMARY KEY,
  data TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

-- Focus reading (lit focus, /api/focus-reading; migration 0005): reader text and agent_draft key passages.
-- Reading aids, never merged with the owner's highlights or used to derive read_depth.
CREATE TABLE IF NOT EXISTS paper_fulltext (
  paper_id       TEXT PRIMARY KEY,
  format_version INTEGER NOT NULL,
  sha256         TEXT NOT NULL,
  source_sha256  TEXT NOT NULL,
  chars          INTEGER NOT NULL,
  pages          INTEGER,
  body           TEXT NOT NULL,
  updated_at     TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS agent_highlight_sets (
  paper_id       TEXT PRIMARY KEY,
  provenance     TEXT NOT NULL DEFAULT 'agent_draft' CHECK (provenance = 'agent_draft'),
  schema_version INTEGER NOT NULL,
  prompt_version INTEGER,
  model          TEXT,
  text_sha256    TEXT NOT NULL,
  proposed       INTEGER NOT NULL,
  kept           INTEGER NOT NULL,
  coverage       REAL NOT NULL,
  created_at     TEXT NOT NULL,
  pushed_at      TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS agent_highlights (
  paper_id TEXT NOT NULL,
  seq      INTEGER NOT NULL,
  start    INTEGER NOT NULL,
  "end"    INTEGER NOT NULL,
  colour   TEXT NOT NULL CHECK (colour IN ('purple', 'yellow', 'orange', 'blue')),
  quote    TEXT NOT NULL,
  why      TEXT,
  page     INTEGER,
  PRIMARY KEY (paper_id, seq)
);

-- Idea cards (lit cards, /api/idea-cards; migration 0007): agent_draft quote cards per project for the
-- Desk view. idea_card_state is the owner's own arrangement and rings and is never written by `lit cards`.
CREATE TABLE IF NOT EXISTS idea_card_sets (
  project_id     TEXT PRIMARY KEY,
  provenance     TEXT NOT NULL DEFAULT 'agent_draft' CHECK (provenance = 'agent_draft'),
  schema_version INTEGER NOT NULL,
  model          TEXT,
  vocabulary     TEXT NOT NULL,          -- JSON array of { id, label }
  proposed       INTEGER NOT NULL,
  kept           INTEGER NOT NULL,
  created_at     TEXT NOT NULL,
  pushed_at      TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS idea_cards (
  project_id  TEXT NOT NULL,
  card_id     TEXT NOT NULL,
  paper_id    TEXT NOT NULL,
  entry_id    TEXT,
  seq         INTEGER NOT NULL,
  source      TEXT NOT NULL CHECK (source IN ('text', 'abstract')),
  start       INTEGER,
  "end"       INTEGER,
  page        INTEGER,
  quote       TEXT NOT NULL,
  idea        TEXT NOT NULL,
  keywords    TEXT NOT NULL,             -- JSON array of vocabulary ids
  weight      TEXT NOT NULL CHECK (weight IN ('key', 'support', 'background')),
  text_sha256 TEXT,
  PRIMARY KEY (project_id, card_id)
);
CREATE INDEX IF NOT EXISTS idea_cards_paper ON idea_cards (paper_id);

CREATE TABLE IF NOT EXISTS idea_card_state (
  project_id TEXT NOT NULL,
  card_id    TEXT NOT NULL,              -- a card id, or 'entry:<entry_id>' for a placeholder card
  x          REAL,
  y          REAL,
  ring       TEXT CHECK (ring IN ('key', 'none')),
  hidden     INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL,
  liked      INTEGER NOT NULL DEFAULT 0,
  saved      INTEGER NOT NULL DEFAULT 0,
  comment    TEXT,
  PRIMARY KEY (project_id, card_id)
);
