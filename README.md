# Hetzner Shop — Serverless Telegram Shop

An isolated serverless rewrite of the existing Hetzner shop. This repository does **not** modify the production repository `Aziz-dev22/Server_shop`.

## Implemented foundation

- Cloudflare Workers API using Hono; static Telegram Mini App served from the same Worker.
- Telegram Mini App `initData` HMAC validation and per-request authentication; email OTP login with hashed sessions via Resend.
- Telegram webhook with secret-token validation, update deduplication and commands: `/start`, `/menu`, `/servers`, `/wallet`, `/help`; customer bot messages support Persian/English while admin messages remain Persian.
- D1 schema for users, plans, provider accounts, servers, traffic, IP assets, orders, inventory, wallet ledger, payments, coupons, support tickets and audit logs.
- Hetzner API integration: provider tokens encrypted at rest, server catalog/pricing, server creation, import/sync, power actions, password reset, deletion, IPv4 replacement, IPv6 allocation and ownership transfer.
- Server maintenance Cron: one-time 48-hour expiry warning; expired servers are powered off and sent to admin review, never auto-deleted. Traffic at 19.5 TB warns only; at 20 TB the server is powered off and sent to admin review.
- Wallet and split-payment checkout for servers and products, renewals, coupon discounts, manual top-ups and automated OxaPay, NOWPayments and Zarinpal payments; payment status reconciliation runs every minute.
- Automatic encrypted inventory delivery, manual order delivery, support tickets, email OTP login/notifications, broadcast queue and admin audit records. Admin operations are available inside the role-protected Mini App.

## Local development

1. Install Node.js 22+.
2. Run `npm install`.
3. Create a local D1 database binding in Wrangler and run `npm run db:local`.
4. Create `.dev.vars` locally (never commit it):
   ```
   BOT_TOKEN=your_telegram_bot_token
   TELEGRAM_WEBHOOK_SECRET=a_long_random_secret
   ADMIN_TELEGRAM_IDS=123456789
   ENCRYPTION_KEY=at_least_32_random_characters
   RESEND_API_KEY=your_resend_api_key
   ```
5. Run `npm run dev`.

## Cloudflare deployment

1. Authenticate Wrangler: `npx wrangler login`.
2. Create D1: `npx wrangler d1 create hetzner-shop-db`.
3. Copy the returned database ID into `wrangler.toml` in place of the placeholder.
4. Set Worker secrets:
   ```sh
   npx wrangler secret put BOT_TOKEN
   npx wrangler secret put TELEGRAM_WEBHOOK_SECRET
   npx wrangler secret put ADMIN_TELEGRAM_IDS
   npx wrangler secret put ENCRYPTION_KEY
   npx wrangler secret put RESEND_API_KEY
   ```
   Use a random encryption key of at least 32 characters and keep a secure backup; changing it without re-encrypting stored credentials will make those credentials unreadable.
5. Set `PUBLIC_BASE_URL`, `MINI_APP_URL` and a verified `EMAIL_FROM` sender in Wrangler variables to the final HTTPS Worker/custom-domain URL.
6. Apply migrations: `npm run db:remote`.
7. Deploy: `npm run deploy`.
8. In BotFather, set the bot menu Web App URL to `MINI_APP_URL` (or use a Telegram `startapp` link) so the first administrator can open the Mini App. Sign in with an ID listed in `ADMIN_TELEGRAM_IDS`, open Admin → Telegram webhook, and press “ثبت webhook”. This registers the webhook, bot commands and the persistent Mini App menu button.

## Important configuration

- Add Hetzner API tokens from the admin API. Tokens are encrypted with `ENCRYPTION_KEY`.
- Configure OxaPay, NOWPayments and Zarinpal credentials from admin gateway settings. Credentials are encrypted at rest.
- Set `ADMIN_TELEGRAM_IDS` to comma-separated numeric Telegram IDs.
- The Zarinpal top-up conversion uses the live USDT/IRR quote and converts Rial to Toman; a recent cached quote is used only if the live quote temporarily fails.
- Internal prices and wallet balances are integer USD cents.
- Default server traffic limit is 20,000,000,000,000 bytes (20 TB decimal); 19.5 TB is warning-only.

## API and implementation status

See [docs/architecture.md](docs/architecture.md). The repository now contains the main serverless application foundation, customer Mini App, admin console, Telegram bot handlers, Hetzner operations, wallet/payment workflows, support and scheduled jobs. It remains an **untested deployment prototype**: credentials, Cloudflare D1 creation, live Hetzner/payment-provider sandbox tests, UI walkthroughs and production hardening are still required before real customer use.

## CI

GitHub Actions runs strict TypeScript checks, applies every SQL migration to an in-memory SQLite database, and performs a Wrangler dry-run on pushes and pull requests.
