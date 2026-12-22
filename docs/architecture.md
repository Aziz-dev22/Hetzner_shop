# Serverless architecture

## Isolation and goal

This is an experimental rewrite in `Aziz-dev22/Hetzner_shop`. The production repository `Aziz-dev22/Server_shop` and its running server are not modified.

The target runtime uses no dedicated VPS:

- **Cloudflare Workers + Hono** for the API, Telegram webhook and scheduled jobs.
- **Cloudflare Worker Assets** for the Persian-first customer storefront and admin Mini App.
- **Cloudflare D1** for relational data, ledger, orders, inventory and audit records.
- **Cloudflare Cron Triggers** every minute for expiry, quota, payment reconciliation, notification delivery, IP cleanup and provisioning retries.
- **Telegram Bot API** using webhooks and Mini App launch buttons.
- **Hetzner Cloud API** for server lifecycle and Primary IP operations. Core operations do not require SSH access.
- **Resend API** for email OTP and account notifications.

## Application modules

- `src/index.ts`: HTTP API, auth, admin/customer routes and webhook.
- `src/telegram.ts`: Telegram Mini App signature validation.
- `src/bot.ts`: Telegram commands and account shortcuts.
- `src/hetzner.ts`: Hetzner API client.
- `src/payments.ts`: OxaPay, NOWPayments, Zarinpal and live USDT/IRR rate.
- `src/jobs.ts`: expiry/quota automation, payment reconciliation, notification outbox, old-IP cleanup and server provisioning retries.
- `web/`: Mini App and email-login storefront.
- `migrations/`: ordered D1 schema migrations.

## Financial model

- All internal prices and wallet balances are integer USD cents.
- Zarinpal conversion is performed only at checkout using a live USDT/IRR quote (converted to Toman); a recent cache is used only during temporary source failure.
- Wallet credit is append-only in `wallet_transactions`.
- Wallet top-up approval is protected by a D1 trigger that credits only on the first pending-to-approved transition.
- Gateway payments are linked to a top-up or order, reconciled server-side, checked against order ID and amount where supplied, and settled idempotently.
- Product and server checkout support wallet plus external payment portions.
- Coupon use is reserved and released on failed checkout.

## Server lifecycle rules

- Imported Hetzner servers without an expiry receive a 30-day initial deadline.
- Customers can operate only their own assigned servers; administrators can inspect and manage all servers.
- Admin-owned servers are protected from automated shutdown.
- Server expiry triggers warning, power-off and admin review. The automation never deletes an expired server.
- Traffic warning begins at 19.5 TB; at 20 TB the server is powered off and sent to admin review.
- A server can be renewed without an active sales plan by using its stored price or a live Hetzner server-type price fallback.
- IPv6 is allocated through the Hetzner API without SSH. IPv4 replacement requires the server to be off, retains the old IP for 30 minutes, and attempts rollback if the replacement fails.

## Authentication and secrets

- Telegram Mini App `initData` is checked using HMAC-SHA-256 and an age limit.
- Telegram webhook requests require the configured secret token and are deduplicated by update ID.
- Email login uses short-lived OTP codes delivered through Resend; only code hashes and session-token hashes are stored.
- Hetzner and payment credentials are encrypted at rest using the Worker `ENCRYPTION_KEY`.
- Bot token, webhook secret, admin Telegram IDs, encryption key and Resend API key are Worker secrets, not repository variables.
- Every server operation checks account role and ownership.

## Current prototype boundaries

The repository includes the main API, Mini App, Telegram commands, admin console, server and IP workflows, wallet, top-ups, mixed product/server checkout, coupons, support and scheduled jobs.

It is not yet a production release. The owner must create the Cloudflare D1 database, configure secrets and public URLs, connect real Hetzner/payment/email credentials, and run sandbox plus live end-to-end tests. A successful CI dry-run does not prove that third-party credentials or real payment callbacks work.

D1 is used for the first Cloudflare-native prototype. Before high-volume production financial use, concurrency, backups, audit retention and migration to managed PostgreSQL should be evaluated.
