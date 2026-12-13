-- One row a UTC day: how many feedback reports were stored, so a flood stops costing money (#1090).
CREATE TABLE IF NOT EXISTS feedback_budget (day TEXT PRIMARY KEY, reports INTEGER NOT NULL);
