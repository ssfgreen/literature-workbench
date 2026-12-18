-- Link reading_list and screening_decisions to immutable works.work_id.
-- Legacy item_id / id primary keys stay intact for backward compatibility until Phase 3 cutover.
ALTER TABLE reading_list ADD COLUMN work_id TEXT REFERENCES works(work_id);
CREATE INDEX IF NOT EXISTS idx_reading_list_work_id ON reading_list(work_id);

ALTER TABLE screening_decisions ADD COLUMN work_id TEXT REFERENCES works(work_id);
CREATE INDEX IF NOT EXISTS idx_screening_decisions_work_id ON screening_decisions(work_id);

-- Backfill reading_list.work_id from live works (preferring work_id, then catalogue papers, then lone screening records).
UPDATE reading_list
SET work_id = COALESCE(
  (SELECT w.work_id FROM works w WHERE w.retired_at IS NULL AND w.work_id = reading_list.item_id LIMIT 1),
  (SELECT w.work_id FROM works w WHERE w.retired_at IS NULL AND w.legacy_paper_id = reading_list.item_id ORDER BY w.work_id LIMIT 1),
  (SELECT w.work_id FROM works w WHERE w.retired_at IS NULL AND w.citekey = reading_list.item_id ORDER BY w.work_id LIMIT 1),
  (SELECT w.work_id FROM works w WHERE w.retired_at IS NULL AND w.legacy_screening_id = reading_list.item_id ORDER BY w.work_id LIMIT 1)
)
WHERE work_id IS NULL;

-- Backfill screening_decisions.work_id from live works (preferring work_id, then legacy_screening_id, then legacy_paper_id).
UPDATE screening_decisions
SET work_id = COALESCE(
  (SELECT w.work_id FROM works w WHERE w.retired_at IS NULL AND w.work_id = screening_decisions.id LIMIT 1),
  (SELECT w.work_id FROM works w WHERE w.retired_at IS NULL AND w.legacy_screening_id = screening_decisions.id ORDER BY w.work_id LIMIT 1),
  (SELECT w.work_id FROM works w WHERE w.retired_at IS NULL AND w.legacy_paper_id = screening_decisions.id ORDER BY w.work_id LIMIT 1)
)
WHERE work_id IS NULL;
