-- Full feature model aligned with the legacy Server_shop capabilities.
PRAGMA foreign_keys = ON;

CREATE TABLE providers (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  provider_type TEXT NOT NULL DEFAULT 'hetzner',
  api_token_ciphertext TEXT NOT NULL,
  is_active INTEGER NOT NULL DEFAULT 1 CHECK(is_active IN (0,1)),
  sales_enabled INTEGER NOT NULL DEFAULT 1 CHECK(sales_enabled IN (0,1)),
  priority INTEGER NOT NULL DEFAULT 100,
  created_at INTEGER NOT NULL DEFAULT (unixepoch()),
  updated_at INTEGER NOT NULL DEFAULT (unixepoch())
);

CREATE TABLE plans (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  provider_id INTEGER NOT NULL REFERENCES providers(id),
  server_type TEXT NOT NULL,
  location TEXT NOT NULL DEFAULT '*',
  display_name TEXT NOT NULL,
  margin_percent REAL NOT NULL DEFAULT 20,
  is_active INTEGER NOT NULL DEFAULT 1 CHECK(is_active IN (0,1)),
  include_ipv6 INTEGER NOT NULL DEFAULT 0 CHECK(include_ipv6 IN (0,1)),
  created_at INTEGER NOT NULL DEFAULT (unixepoch()),
  updated_at INTEGER NOT NULL DEFAULT (unixepoch()),
  UNIQUE(provider_id, server_type, location)
);

ALTER TABLE servers ADD COLUMN provider_id INTEGER REFERENCES providers(id);
ALTER TABLE servers ADD COLUMN provider_type TEXT NOT NULL DEFAULT 'hetzner';
ALTER TABLE servers ADD COLUMN plan_id INTEGER REFERENCES plans(id);
ALTER TABLE servers ADD COLUMN monthly_price_usd_cents INTEGER NOT NULL DEFAULT 0;
ALTER TABLE servers ADD COLUMN margin_percent REAL NOT NULL DEFAULT 20;
ALTER TABLE servers ADD COLUMN expiry_warning_sent_at INTEGER;
ALTER TABLE servers ADD COLUMN quota_warning_sent_at INTEGER;
ALTER TABLE servers ADD COLUMN pending_admin_action TEXT;
ALTER TABLE servers ADD COLUMN imported INTEGER NOT NULL DEFAULT 0 CHECK(imported IN (0,1));
ALTER TABLE servers ADD COLUMN last_synced_at INTEGER;

ALTER TABLE products ADD COLUMN image_url TEXT;
ALTER TABLE products ADD COLUMN delivery_method TEXT NOT NULL DEFAULT 'manual';
ALTER TABLE products ADD COLUMN is_hidden_when_sold_out INTEGER NOT NULL DEFAULT 1;
ALTER TABLE orders ADD COLUMN wallet_amount_usd_cents INTEGER NOT NULL DEFAULT 0;
ALTER TABLE orders ADD COLUMN external_amount_usd_cents INTEGER NOT NULL DEFAULT 0;
ALTER TABLE orders ADD COLUMN delivered_at INTEGER;
ALTER TABLE orders ADD COLUMN failure_reason TEXT;

CREATE TABLE inventory_items (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  product_id INTEGER NOT NULL REFERENCES products(id),
  secret_payload TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'available' CHECK(status IN ('available','reserved','delivered','disabled')),
  order_id INTEGER REFERENCES orders(id),
  created_at INTEGER NOT NULL DEFAULT (unixepoch()),
  delivered_at INTEGER
);
CREATE INDEX idx_inventory_available ON inventory_items(product_id,status,id);

CREATE TABLE payments (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users(id),
  order_id INTEGER REFERENCES orders(id),
  provider TEXT NOT NULL,
  provider_payment_id TEXT,
  amount_usd_cents INTEGER NOT NULL,
  amount_local INTEGER,
  currency TEXT NOT NULL DEFAULT 'USD',
  status TEXT NOT NULL DEFAULT 'pending',
  checkout_url TEXT,
  raw_status TEXT,
  expires_at INTEGER,
  created_at INTEGER NOT NULL DEFAULT (unixepoch()),
  updated_at INTEGER NOT NULL DEFAULT (unixepoch()),
  UNIQUE(provider, provider_payment_id)
);

CREATE TABLE coupons (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  code TEXT NOT NULL UNIQUE COLLATE NOCASE,
  discount_percent REAL NOT NULL DEFAULT 0,
  discount_usd_cents INTEGER NOT NULL DEFAULT 0,
  applies_to TEXT NOT NULL DEFAULT 'all',
  max_uses INTEGER,
  used_count INTEGER NOT NULL DEFAULT 0,
  expires_at INTEGER,
  is_active INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL DEFAULT (unixepoch())
);

CREATE TABLE coupon_redemptions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  coupon_id INTEGER NOT NULL REFERENCES coupons(id),
  user_id INTEGER NOT NULL REFERENCES users(id),
  order_id INTEGER REFERENCES orders(id),
  created_at INTEGER NOT NULL DEFAULT (unixepoch()),
  UNIQUE(coupon_id,user_id,order_id)
);

CREATE TABLE support_tickets (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users(id),
  subject TEXT NOT NULL DEFAULT 'پشتیبانی',
  status TEXT NOT NULL DEFAULT 'open' CHECK(status IN ('open','answered','closed')),
  created_at INTEGER NOT NULL DEFAULT (unixepoch()),
  updated_at INTEGER NOT NULL DEFAULT (unixepoch())
);
CREATE TABLE support_messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ticket_id INTEGER NOT NULL REFERENCES support_tickets(id),
  sender_user_id INTEGER REFERENCES users(id),
  is_admin INTEGER NOT NULL DEFAULT 0,
  body TEXT NOT NULL,
  created_at INTEGER NOT NULL DEFAULT (unixepoch())
);

CREATE TABLE wallet_topups (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users(id),
  amount_usd_cents INTEGER NOT NULL,
  method TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  receipt_url TEXT,
  admin_note TEXT,
  created_at INTEGER NOT NULL DEFAULT (unixepoch()),
  reviewed_at INTEGER
);

CREATE TABLE ip_assets (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  provider_id INTEGER NOT NULL REFERENCES providers(id),
  hetzner_ip_id TEXT,
  ip_address TEXT NOT NULL,
  ip_type TEXT NOT NULL CHECK(ip_type IN ('ipv4','ipv6')),
  location TEXT,
  server_id INTEGER REFERENCES servers(id),
  owner_user_id INTEGER REFERENCES users(id),
  status TEXT NOT NULL DEFAULT 'unassigned',
  hold_until INTEGER,
  created_at INTEGER NOT NULL DEFAULT (unixepoch()),
  updated_at INTEGER NOT NULL DEFAULT (unixepoch()),
  UNIQUE(provider_id,ip_address)
);

CREATE TABLE server_actions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  server_id INTEGER NOT NULL REFERENCES servers(id),
  requested_by_user_id INTEGER REFERENCES users(id),
  action TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  details TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL DEFAULT (unixepoch()),
  completed_at INTEGER
);

CREATE TABLE admin_audit_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  admin_user_id INTEGER REFERENCES users(id),
  action TEXT NOT NULL,
  target_type TEXT,
  target_id TEXT,
  details TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL DEFAULT (unixepoch())
);

CREATE TABLE scheduled_job_runs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  job_name TEXT NOT NULL,
  run_key TEXT NOT NULL UNIQUE,
  status TEXT NOT NULL DEFAULT 'running',
  started_at INTEGER NOT NULL DEFAULT (unixepoch()),
  finished_at INTEGER,
  result_json TEXT
);

CREATE TABLE notification_outbox (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER REFERENCES users(id),
  channel TEXT NOT NULL DEFAULT 'telegram',
  message TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  attempts INTEGER NOT NULL DEFAULT 0,
  next_attempt_at INTEGER NOT NULL DEFAULT (unixepoch()),
  created_at INTEGER NOT NULL DEFAULT (unixepoch())
);

CREATE TABLE exchange_rates (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  base_currency TEXT NOT NULL,
  quote_currency TEXT NOT NULL,
  rate REAL NOT NULL,
  source TEXT NOT NULL,
  fetched_at INTEGER NOT NULL DEFAULT (unixepoch())
);

CREATE TABLE admin_settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at INTEGER NOT NULL DEFAULT (unixepoch())
);

CREATE UNIQUE INDEX idx_servers_provider_external_id ON servers(provider_id,hetzner_server_id);
CREATE INDEX idx_provider_sales ON providers(sales_enabled,is_active,priority);
CREATE INDEX idx_plan_active ON plans(is_active,provider_id);
CREATE INDEX idx_payments_status ON payments(status,created_at);
CREATE INDEX idx_tickets_user_status ON support_tickets(user_id,status);
CREATE INDEX idx_actions_status ON server_actions(status,created_at);
CREATE INDEX idx_outbox_status ON notification_outbox(status,next_attempt_at);
CREATE INDEX idx_ip_owner ON ip_assets(owner_user_id,status);
