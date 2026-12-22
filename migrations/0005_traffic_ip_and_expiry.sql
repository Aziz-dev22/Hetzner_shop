ALTER TABLE servers ADD COLUMN traffic_in_bytes INTEGER NOT NULL DEFAULT 0;
ALTER TABLE servers ADD COLUMN traffic_out_bytes INTEGER NOT NULL DEFAULT 0;
ALTER TABLE servers ADD COLUMN traffic_warning_sent INTEGER NOT NULL DEFAULT 0;
ALTER TABLE servers ADD COLUMN admin_reactivated INTEGER NOT NULL DEFAULT 0;
ALTER TABLE servers ADD COLUMN expired_powered_off_at INTEGER;
ALTER TABLE servers ADD COLUMN deletion_requested_at INTEGER;
ALTER TABLE servers ADD COLUMN deletion_notified INTEGER NOT NULL DEFAULT 0;
ALTER TABLE servers ADD COLUMN ip_change_count INTEGER NOT NULL DEFAULT 0;
ALTER TABLE servers ADD COLUMN previous_ip_id TEXT;
ALTER TABLE servers ADD COLUMN previous_ip_address TEXT;
ALTER TABLE servers ADD COLUMN previous_ip_cleanup_at INTEGER;
CREATE TABLE pending_ip_cleanup (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  provider_id INTEGER NOT NULL REFERENCES providers(id),
  ip_id TEXT NOT NULL,
  ip_address TEXT,
  cleanup_at INTEGER NOT NULL,
  UNIQUE(provider_id,ip_id)
);
