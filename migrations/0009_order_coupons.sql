ALTER TABLE orders ADD COLUMN coupon_id INTEGER REFERENCES coupons(id);
ALTER TABLE server_renewals ADD COLUMN order_id INTEGER REFERENCES orders(id);
