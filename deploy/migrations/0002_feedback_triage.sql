-- Add compact diagnostic context column (used when R2 is not bound yet) and
-- hotspot triage lifecycle columns (open -> promoted -> resolved -> re-opened).

ALTER TABLE feedback_reports ADD COLUMN context_json TEXT;

ALTER TABLE feedback_hotspots ADD COLUMN status TEXT NOT NULL DEFAULT 'open';
ALTER TABLE feedback_hotspots ADD COLUMN github_issue_number INTEGER;
ALTER TABLE feedback_hotspots ADD COLUMN resolved_release TEXT;
ALTER TABLE feedback_hotspots ADD COLUMN resolved_at TEXT;

CREATE INDEX IF NOT EXISTS idx_hotspots_status
  ON feedback_hotspots (status, city_id, max_severity_rank DESC, report_count DESC);
