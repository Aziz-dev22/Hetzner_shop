ALTER TABLE orders ADD COLUMN server_plan_id INTEGER REFERENCES plans(id);
ALTER TABLE orders ADD COLUMN server_image TEXT;
ALTER TABLE orders ADD COLUMN server_name TEXT;
ALTER TABLE orders ADD COLUMN server_include_ipv6 INTEGER NOT NULL DEFAULT 0;
ALTER TABLE orders ADD COLUMN server_monthly_price_usd_cents INTEGER NOT NULL DEFAULT 0;
ALTER TABLE orders ADD COLUMN server_margin_percent REAL NOT NULL DEFAULT 0;
