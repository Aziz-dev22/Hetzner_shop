ALTER TABLE orders ADD COLUMN server_id INTEGER REFERENCES servers(id);
ALTER TABLE orders ADD COLUMN term_days INTEGER;
ALTER TABLE plans ADD COLUMN is_default INTEGER NOT NULL DEFAULT 0;
ALTER TABLE plans ADD COLUMN sort_order INTEGER NOT NULL DEFAULT 100;

CREATE TABLE server_renewals (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  server_id INTEGER NOT NULL REFERENCES servers(id),
  user_id INTEGER NOT NULL REFERENCES users(id),
  days INTEGER NOT NULL,
  amount_usd_cents INTEGER NOT NULL,
  payment_source TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  created_at INTEGER NOT NULL DEFAULT (unixepoch()),
  completed_at INTEGER
);
CREATE INDEX idx_server_renewals_server ON server_renewals(server_id,created_at DESC);
