import { verifyTelegramInitData } from "./telegram";

export type AppEnv = {
  DB: D1Database;
  BOT_TOKEN: string;
  ADMIN_TELEGRAM_IDS?: string;
  ENCRYPTION_KEY: string;
  TELEGRAM_WEBHOOK_SECRET: string;
  APP_ENV: string;
};

export async function resolveTelegramUser(db: D1Database, initData: string, token: string, admins = "") {
  const verified = await verifyTelegramInitData(initData, token);
  if (!verified.ok) return { error: verified.reason } as const;
  const u = verified.user;
  const telegramId = String(u.id);
  const adminIds = new Set(admins.split(",").map(x => x.trim()).filter(Boolean));
  const role = adminIds.has(telegramId) ? "admin" : "customer";
  await db.prepare(`
    INSERT INTO users (telegram_id, username, first_name, last_name, role, updated_at)
    VALUES (?, ?, ?, ?, ?, unixepoch())
    ON CONFLICT(telegram_id) DO UPDATE SET
      username=excluded.username, first_name=excluded.first_name,
      last_name=excluded.last_name,
      role=CASE WHEN excluded.role='admin' THEN 'admin' ELSE users.role END,
      updated_at=unixepoch()
  `).bind(
    telegramId,
    typeof u.username === "string" ? u.username : null,
    typeof u.first_name === "string" ? u.first_name : "",
    typeof u.last_name === "string" ? u.last_name : "",
    role,
  ).run();
  const user = await db.prepare("SELECT id,telegram_id,username,first_name,last_name,role,wallet_balance_usd_cents,is_blocked FROM users WHERE telegram_id=?")
    .bind(telegramId).first<Record<string, unknown>>();
  if (!user || user.is_blocked) return { error: "user_blocked" } as const;
  return { user } as const;
}