-- Works are never deleted. A work whose paper or screening record is gone (deleted, or a record now
-- projected onto its paper's work) is marked retired instead, and comes back if its row does.
-- Readers that mirror the live corpus (the site) skip retired works.
ALTER TABLE works ADD COLUMN retired_at TEXT;
CREATE INDEX IF NOT EXISTS idx_works_retired ON works(retired_at);
