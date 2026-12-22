import { Hono } from "hono";
import { verifyTelegramInitData } from "./telegram";

type Bindings = {
  DB: D1Database;
  BOT_TOKEN: string;
  TELEGRAM_WEBHOOK_SECRET: string;
  APP_ENV: string;
  TELEGRAM_WEBHOOK_PATH: string;
};

const app = new Hono<{ Bindings: Bindings }>();

app.get("/api/health", (c) => c.json({
  ok: true,
  service: "baluch-market-serverless",
  environment: c.env.APP_ENV || "unknown",
}));

app.post("/api/auth/telegram", async (c) => {
  const body = await c.req.json<{ initData?: string }>().catch(() => ({}));
  if (!body.initData) return c.json({ ok: false, error: "initData_required" }, 400);

  const verified = await verifyTelegramInitData(body.initData, c.env.BOT_TOKEN);
  if (!verified.ok) return c.json({ ok: false, error: verified.reason }, 401);

  const user = verified.user;
  const telegramId = String(user.id);
  const firstName = typeof user.first_name === "string" ? user.first_name : "";
  const lastName = typeof user.last_name === "string" ? user.last_name : "";
  const username = typeof user.username === "string" ? user.username : null;

  await c.env.DB.prepare(`
    INSERT INTO users (telegram_id, username, first_name, last_name, updated_at)
    VALUES (?, ?, ?, ?, unixepoch())
    ON CONFLICT(telegram_id) DO UPDATE SET
      username = excluded.username,
      first_name = excluded.first_name,
      last_name = excluded.last_name,
      updated_at = unixepoch()
  `).bind(telegramId, username, firstName, lastName).run();

  return c.json({ ok: true, user: { telegramId, username, firstName, lastName } });
});

app.post("/api/telegram/webhook", async (c) => {
  const secret = c.req.header("X-Telegram-Bot-Api-Secret-Token");
  if (!c.env.TELEGRAM_WEBHOOK_SECRET || secret !== c.env.TELEGRAM_WEBHOOK_SECRET) {
    return c.json({ ok: false, error: "unauthorized" }, 401);
  }
  const update = await c.req.json().catch(() => null);
  if (!update || typeof update !== "object") return c.json({ ok: false, error: "invalid_update" }, 400);
  // Updates are acknowledged only after basic validation. Bot handlers are added in the next phase.
  return c.json({ ok: true });
});

app.notFound((c) => c.json({ ok: false, error: "not_found" }, 404));

app.onError((error, c) => {
  console.error("request_failed", error);
  return c.json({ ok: false, error: "internal_error" }, 500);
});

export default app;