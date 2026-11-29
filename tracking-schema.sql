CREATE TABLE IF NOT EXISTS deliveries (
  token TEXT PRIMARY KEY,
  reference TEXT NOT NULL,
  status INTEGER NOT NULL CHECK (status BETWEEN 0 AND 4),
  updated_at TEXT NOT NULL
);
