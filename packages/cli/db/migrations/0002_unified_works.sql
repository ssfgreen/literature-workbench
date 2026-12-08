-- Phase 3 unified relational schema (additive & non-destructive; legacy tables remain intact).
CREATE TABLE IF NOT EXISTS schema_migrations (
  version INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  applied_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS works (
  work_id TEXT PRIMARY KEY,
  citekey TEXT UNIQUE,
  legacy_paper_id TEXT,
  legacy_screening_id TEXT,
  lifecycle_status TEXT NOT NULL CHECK (lifecycle_status IN ('candidate','needs_abstract','included','excluded','deferred')),
  title TEXT NOT NULL,
  year INTEGER,
  venue TEXT,
  work_type TEXT,
  discipline TEXT,
  reading_tier TEXT,
  read_depth TEXT,
  has_abstract INTEGER NOT NULL DEFAULT 0,
  citation_count INTEGER,
  zotero_item_key TEXT,
  zotero_pdf_key TEXT,
  data TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_works_legacy_paper ON works(legacy_paper_id);
CREATE INDEX IF NOT EXISTS idx_works_legacy_screening ON works(legacy_screening_id);
CREATE INDEX IF NOT EXISTS idx_works_lifecycle ON works(lifecycle_status);

CREATE TABLE IF NOT EXISTS work_identifiers (
  scheme TEXT NOT NULL,
  value TEXT NOT NULL,
  work_id TEXT NOT NULL REFERENCES works(work_id),
  PRIMARY KEY (scheme, value)
);
CREATE INDEX IF NOT EXISTS idx_work_identifiers_work ON work_identifiers(work_id);

CREATE TABLE IF NOT EXISTS work_identifier_conflicts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  scheme TEXT NOT NULL,
  value TEXT NOT NULL,
  existing_work_id TEXT NOT NULL,
  incoming_legacy_id TEXT NOT NULL,
  detected_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS screening_events (
  id TEXT PRIMARY KEY,
  work_id TEXT NOT NULL REFERENCES works(work_id),
  run_id TEXT,
  stage TEXT,
  decision TEXT,
  reason TEXT,
  decided_by TEXT,
  note TEXT,
  occurred_at TEXT NOT NULL,
  data TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_screening_events_work ON screening_events(work_id);
