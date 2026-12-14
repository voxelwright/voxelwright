-- A report's screenshot and trace, kept in D1 while no R2 bucket is bound (#1735). The report row's r2_shot_key and
-- r2_trace_key say where each went: `d1:<kind>/<report id>` here, `skip:<reason>` when it was dropped, a path in R2.
-- Rows older than 30 days are deleted on the next write, as the R2 bucket's expiry would.
CREATE TABLE IF NOT EXISTS feedback_blobs (
  report_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  content_type TEXT NOT NULL,
  content_encoding TEXT,
  bytes BLOB NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (report_id, kind)
);
CREATE INDEX IF NOT EXISTS idx_feedback_blobs_created ON feedback_blobs (created_at);
