-- Idea cards (docs/specs/idea-cards.md): one card per quotable idea of a paper, for a project's Desk
-- view. Reading aids under rule 1 of CONTRIBUTING.md, like focus reading highlights: verbatim quotes
-- verified against the paper, always agent_draft, written only by `lit cards` and read only by it and
-- /api/idea-cards. An agent's weight is shown as a suggestion only; the ring that marks a key idea is
-- the owner's and lives in idea_card_state, which `lit cards` never writes.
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

-- The owner's own arrangement and rings. Never written by `lit cards`.
CREATE TABLE IF NOT EXISTS idea_card_state (
  project_id TEXT NOT NULL,
  card_id    TEXT NOT NULL,              -- a card id, or 'entry:<entry_id>' for a placeholder card
  x          REAL,
  y          REAL,
  ring       TEXT CHECK (ring IN ('key', 'none')),
  hidden     INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (project_id, card_id)
);
