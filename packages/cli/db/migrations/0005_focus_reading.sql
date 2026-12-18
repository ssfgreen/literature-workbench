-- Focus reading (docs/specs/focus-reading.md): a paper's reader text and the key passages an agent
-- picked in it. Reading aids under rule 1 of CONTRIBUTING.md: verbatim spans of the paper in four
-- descriptive colours, always agent_draft, written only by `lit focus` and read only by it and
-- /api/focus-reading. Never merged with the owner's highlights or used to derive read_depth.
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
