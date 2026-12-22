# Architecture — Serverless Telegram Shop

## Target
A serverless replacement for the existing Hetzner sales bot, isolated from the production repository.

## Runtime
- Cloudflare Workers: HTTP API and Telegram webhook.
- Cloudflare D1: initial relational database for the prototype.
- Telegram Mini App: customer storefront and account interface.
- Cloudflare Cron Triggers: expiry, quota and reconciliation jobs (added in a later phase).
- Hetzner Cloud API: server lifecycle and IP management. No SSH access is required for core operations.

## Security requirements
- Verify Telegram Mini App `initData` with Telegram's HMAC-SHA-256 algorithm and enforce an age limit.
- Verify Telegram webhook secret token.
- Store bot/API/payment credentials only as Worker secrets; never commit them.
- Use integer USD cents for all internal monetary values.
- Use append-only wallet ledger entries and idempotent payment/webhook processing.
- Enforce role and ownership checks on every server operation.

## Planned phases
1. Runtime skeleton, Telegram authentication and database schema.
2. Mini App storefront, customer account and admin interface.
3. Telegram bot commands and webhook update processing.
4. Hetzner integration, server ownership, lifecycle and IPv6.
5. Wallet, Zarinpal and NOWPayments integrations.
6. Scheduled expiry/quota jobs, audit logs, tests and deployment guide.

## Prototype caveat
D1 is selected to make the first Cloudflare-native prototype easy to run. Before production-scale financial workflows, concurrency and transaction requirements will be validated; the data layer can be moved to managed PostgreSQL if needed.