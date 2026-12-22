# Baluch Market — Serverless Telegram Shop

An isolated serverless rewrite of the Hetzner sales bot with a Telegram Mini App. The production repository `Aziz-dev22/Server_shop` is not modified.

## Current foundation
- Cloudflare Worker API with Hono
- Telegram Mini App `initData` signature and freshness validation
- Telegram webhook secret-token validation
- Cloudflare D1 schema for users, products, servers, wallet ledger, orders and webhook idempotency
- USD-cent integer accounting model

## Local development
1. Install Node.js 20+ and dependencies: `npm install`.
2. Create a D1 database and replace the placeholder `database_id` in `wrangler.toml`.
3. Apply the local schema: `npm run db:local`.
4. Add local secrets (never commit them):
   ```sh
   npx wrangler secret put BOT_TOKEN
   npx wrangler secret put TELEGRAM_WEBHOOK_SECRET
   npx wrangler secret put ENCRYPTION_KEY
   npx wrangler secret put ADMIN_TELEGRAM_IDS
   ```
   For local development, use a `.dev.vars` file with those names instead.
5. Start the Worker: `npm run dev`.

## API endpoints
- `GET /api/health` — health check
- `POST /api/auth/telegram` — verifies Telegram Mini App initData and upserts the Telegram user
- `POST /api/telegram/webhook` — validates Telegram's webhook secret; update handlers are the next implementation phase

## Deployment
Configure a real D1 database ID, set Worker secrets, apply remote migrations with `npm run db:remote`, then deploy with `npm run deploy`. Set the Telegram webhook to the deployed `/api/telegram/webhook` URL and use the same secret token configured in the Worker.

## Roadmap
See [docs/architecture.md](docs/architecture.md). The current commit is a foundation, not a production-ready shop: Mini App UI, bot handlers, Hetzner operations, payments and scheduled jobs are still to be implemented and tested.
