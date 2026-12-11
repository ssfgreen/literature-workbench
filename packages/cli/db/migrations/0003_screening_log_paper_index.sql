-- Index screening_log by the paper it links to: `lit db push` refreshes the works of the papers it
-- touched, and finds their screening records through this column.
CREATE INDEX IF NOT EXISTS idx_screening_log_paper_id ON screening_log(paper_id);
