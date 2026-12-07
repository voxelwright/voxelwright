-- Community pin-reporting tables for voxelwright.world (multi-city, keyed by (city_id, grid_cell)).
-- All user-submitted text and classifier summaries stored here are STRICTLY UNTRUSTED DATA
-- and must never be fed to coding agents.

CREATE TABLE IF NOT EXISTS feedback_reports (
  id TEXT PRIMARY KEY,
  created_at TEXT NOT NULL,
  city_id TEXT NOT NULL,
  grid_cell TEXT NOT NULL,
  category TEXT NOT NULL,
  message TEXT NOT NULL,
  pin_u REAL,
  pin_v REAL,
  cell_x INTEGER,
  cell_y INTEGER,
  cell_z INTEGER,
  lat REAL,
  lon REAL,
  tile TEXT,
  street TEXT,
  release_sha TEXT,
  build TEXT,
  r2_trace_key TEXT,
  r2_shot_key TEXT,
  trace_bytes INTEGER NOT NULL DEFAULT 0,
  shot_bytes INTEGER NOT NULL DEFAULT 0,
  bucket TEXT,
  pipeline_system TEXT,
  canonical_issue TEXT,
  severity TEXT,
  classifier_status TEXT NOT NULL DEFAULT 'pending',
  classified_at TEXT,
  trust_level TEXT NOT NULL DEFAULT 'untrusted'
);

CREATE INDEX IF NOT EXISTS idx_feedback_city_cell
  ON feedback_reports (city_id, grid_cell, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_feedback_created
  ON feedback_reports (created_at DESC);

CREATE TABLE IF NOT EXISTS feedback_hotspots (
  city_id TEXT NOT NULL,
  grid_cell TEXT NOT NULL,
  report_count INTEGER NOT NULL DEFAULT 1,
  max_severity_rank INTEGER NOT NULL DEFAULT 1,
  max_severity TEXT NOT NULL DEFAULT 'low',
  top_bucket TEXT NOT NULL DEFAULT 'other',
  top_pipeline_system TEXT NOT NULL DEFAULT 'other',
  top_canonical_issue TEXT NOT NULL DEFAULT '',
  sample_lat REAL,
  sample_lon REAL,
  sample_tile TEXT,
  sample_street TEXT,
  last_report_id TEXT NOT NULL,
  last_report_at TEXT NOT NULL,
  latest_shot_key TEXT,
  latest_trace_key TEXT,
  trust_level TEXT NOT NULL DEFAULT 'untrusted',
  updated_at TEXT NOT NULL,
  PRIMARY KEY (city_id, grid_cell)
);

CREATE INDEX IF NOT EXISTS idx_hotspots_rank
  ON feedback_hotspots (city_id, max_severity_rank DESC, report_count DESC, last_report_at DESC);
