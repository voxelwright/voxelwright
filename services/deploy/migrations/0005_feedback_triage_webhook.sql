-- Per-target debounce state for owner-only urgent triage webhooks (#2556).
-- Additive migration: safe to apply while the previous Worker serves traffic.
CREATE TABLE IF NOT EXISTS feedback_triage_webhook (
  target TEXT PRIMARY KEY,
  last_sent_at TEXT NOT NULL,
  last_report_id TEXT NOT NULL,
  burst_count INTEGER NOT NULL DEFAULT 1
);
