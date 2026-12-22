ALTER TABLE payments ADD COLUMN wallet_topup_id INTEGER REFERENCES wallet_topups(id);
ALTER TABLE payments ADD COLUMN payment_details TEXT NOT NULL DEFAULT '';
ALTER TABLE wallet_topups ADD COLUMN currency_rate REAL;

CREATE TRIGGER wallet_topup_credit_once
AFTER UPDATE OF status ON wallet_topups
WHEN OLD.status='pending' AND NEW.status='approved'
BEGIN
  UPDATE users
  SET wallet_balance_usd_cents=wallet_balance_usd_cents+NEW.amount_usd_cents,
      updated_at=unixepoch()
  WHERE id=NEW.user_id;

  INSERT INTO wallet_transactions(user_id,amount_usd_cents,balance_after_usd_cents,type,reference,description)
  SELECT id,NEW.amount_usd_cents,wallet_balance_usd_cents,'wallet_topup','topup-'||NEW.id,'تأیید شارژ کیف پول'
  FROM users WHERE id=NEW.user_id;
END;
