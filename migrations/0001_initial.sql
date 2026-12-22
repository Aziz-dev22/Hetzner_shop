PRAGMA foreign_keys = ON;

CREATE TABLE users (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  telegram_id TEXT NOT NULL UNIQUE,
  username TEXT,
  first_name TEXT NOT NULL DEFAULT '',
  last_name TEXT NOT NULL DEFAULT '',
  email TEXT,
  role TEXT NOT NULL DEFAULT 'customer' CHECK (role IN ('customer', 'admin')),
  wallet_balance_usd_cents INTEGER NOT NULL DEFAULT 0,
  is_blocked INTEGER NOT NULL DEFAULT 0 CHECK (is_blocked IN (0, 1)),
  created_at INTEGER NOT NULL DEFAULT (unixepoch()),
  updated_at INTEGER NOT NULL DEFAULT (unixepoch())
);

CREATE TABLE products (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  category TEXT NOT NULL,
  title TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  price_usd_cents INTEGER NOT NULL CHECK (price_usd_cents >= 0),
  stock INTEGER NOT NULL DEFAULT 0,
  is_active INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0, 1)),
  created_at INTEGER NOT NULL DEFAULT (unixepoch()),
  updated_at INTEGER NOT NULL DEFAULT (unixepoch())
);

CREATE TABLE servers (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  hetzner_server_id TEXT NOT NULL UNIQUE,
  owner_user_id INTEGER REFERENCES users(id),
  name TEXT NOT NULL,
  server_type TEXT,
  location TEXT,
  ipv4 TEXT,
  ipv6 TEXT,
  status TEXT NOT NULL DEFAULT 'unknown',
  expires_at INTEGER,
  traffic_limit_bytes INTEGER,
  traffic_used_bytes INTEGER NOT NULL DEFAULT 0,
  protected_from_automation INTEGER NOT NULL DEFAULT 0 CHECK (protected_from_automation IN (0, 1)),
  created_at INTEGER NOT NULL DEFAULT (unixepoch()),
  updated_at INTEGER NOT NULL DEFAULT (unixepoch())
);

CREATE TABLE wallet_transactions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users(id),
  amount_usd_cents INTEGER NOT NULL,
  balance_after_usd_cents INTEGER NOT NULL,
  type TEXT NOT NULL,
  reference TEXT,
  description TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL DEFAULT (unixepoch())
);

CREATE TABLE orders (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users(id),
  product_id INTEGER REFERENCES products(id),
  amount_usd_cents INTEGER NOT NULL CHECK (amount_usd_cents >= 0),
  status TEXT NOT NULL DEFAULT 'pending',
  payment_provider TEXT,
  provider_reference TEXT,
  created_at INTEGER NOT NULL DEFAULT (unixepoch()),
  updated_at INTEGER NOT NULL DEFAULT (unixepoch())
);

CREATE TABLE webhook_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  provider TEXT NOT NULL,
  event_id TEXT NOT NULL,
  received_at INTEGER NOT NULL DEFAULT (unixepoch()),
  UNIQUE(provider, event_id)
);

CREATE INDEX idx_servers_owner ON servers(owner_user_id);
CREATE INDEX idx_servers_expiry ON servers(expires_at);
CREATE INDEX idx_orders_user_created ON orders(user_id, created_at DESC);
CREATE INDEX idx_wallet_user_created ON wallet_transactions(user_id, created_at DESC);