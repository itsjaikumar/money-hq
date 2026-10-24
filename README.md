# money-hq

A private, single-user app for my own money: spends, subscriptions, investments and reminders.
It installs on my iPhone's home screen as a web app, and only my login can open it.

## How it works

- **Bank SMS** — an iPhone Shortcuts automation forwards each transaction text to the backend as it arrives.
- **Gmail** — subscription receipts and bank emails, checked daily.
- **IBKR** — a daily portfolio snapshot through the Flex Web Service (read-only token).
- **Supabase** (free tier, Singapore region) — Postgres database, password login, server functions and
  scheduled jobs. Row-level security locks every table to my account.
- **Cloudflare Workers** (free) — serves the app's files from `web/` (see `wrangler.jsonc`). Every push to
  `main` redeploys it.

## Stages

1. **Spends** — SMS capture, automatic categories, monthly view, manual entries for cash
2. **Subscriptions** — recurring-payment detection and email receipts, with renewal dates
3. **Investments** — IBKR portfolio with daily history
4. **Reminders** — bills and renewals as phone notifications

## Rules for this repo

- **No secrets in git.** API keys, tokens and passwords live in Supabase or Cloudflare secrets, or in a
  local `.env` file, which git ignores.
- **No financial data in git.** It lives only in the database.
