# JESUS Website API

Backend for [jesuschristcanada.com](https://jesuschristcanada.com). The static
frontend stays on Cloudflare Pages; this small Node.js API runs on **Railway**
with **Railway Postgres** and is reachable at `api.jesuschristcanada.com`.
It powers the community wall, prayer requests, church directory, and Stripe
donations (hosted Checkout — no card details ever touch this server).

## Endpoints

| Method | Path | Description |
| --- | --- | --- |
| GET | `/health` | `{ ok: true }` |
| GET | `/api/community` | Community posts, newest first (max 100) |
| POST | `/api/community` | Create post `{ name?, message, website }` (`website` is a honeypot — leave empty) |
| POST | `/api/community/:id/amen` | Increment a post's Amen count |
| GET | `/api/prayers` | Prayer requests, newest first (max 100) |
| POST | `/api/prayers` | Create request `{ name?, request, website }` |
| POST | `/api/prayers/:id/praying` | Increment "I'm praying" count |
| GET | `/api/churches` | Church directory |
| POST | `/api/churches` | Register a church `{ name, city, province?, country?, address?, service_times?, contact_email?, website?, company }` (`company` is the honeypot — leave empty; `website` is the church's real site URL) |
| POST | `/api/donations/checkout` | `{ tier, amount?, email? }` → `{ url }` (Stripe Checkout). Tiers: `bronze` $1.95, `gold` $9.95, `platinum` $24.95, `diamond` $49.95, `premium` $99.95 per month (USD, subscription); `onetime` with `amount` in dollars |
| POST | `/api/donations/webhook` | Stripe webhook (signature-verified); records donations on `checkout.session.completed`, idempotent per session |
| DELETE | `/api/admin/:resource/:id` | Moderation delete (`community`, `prayers`, `churches`); requires header `x-admin-key` |

> **Honeypot note:** every public form includes a hidden field that humans
> leave empty and bots fill in. It is named `website` on the community,
> prayer, and donation forms, and `company` on the church form (where
> `website` is the church's real site URL). The frontend must render these
> hidden fields and submit them empty.

Cross-cutting: CORS allowlist (site + www), JSON body limit 32 KB,
security headers, per-IP rate limits (10 submissions / 10 min, 60 taps / min,
20 checkouts / 10 min), HTML stripped from all text input.

If `STRIPE_SECRET_KEY` is not set, the donation endpoints return **503**
with a clear message and everything else works normally — so the API can go
live before the Stripe account exists.

## Environment variables

See `.env.example`. Summary:

| Variable | Purpose |
| --- | --- |
| `DATABASE_URL` | Postgres connection string. Unset → local SQLite fallback (`data.db`) |
| `STRIPE_SECRET_KEY` | Stripe secret key (`sk_live_...` in production) |
| `STRIPE_WEBHOOK_SECRET` | Webhook signing secret (`whsec_...`) |
| `ADMIN_KEY` | Long random string for moderation deletes |
| `SITE_URL` | Public site origin for Stripe return URLs (default `https://jesuschristcanada.com`) |
| `CORS_ORIGINS` | Comma-separated allowed browser origins |
| `PORT` | Listen port (Railway sets this) |

No secrets live in code. Tables are created automatically on startup.

## Deploy on Railway

The API lives in the `api/` folder of the
`endelchristian7-collab/jesuschristcanada` GitHub repo.

1. In Railway, create a **new project** → **Deploy from GitHub repo** →
   `endelchristian7-collab/jesuschristcanada`.
2. In the service **Settings**:
   - **Root Directory:** `api`
   - **Start Command:** `npm start` (also the default from `package.json`)
   - Railway auto-detects Node via Nixpacks; no build command needed.
3. Add a database: project **+ New** → **Database** → **PostgreSQL**.
4. In the API service **Variables**, add:
   - `DATABASE_URL` = `${{Postgres.DATABASE_URL}}` (reference variable)
   - `ADMIN_KEY` = a long random string (generate one, keep it private)
   - `SITE_URL` = `https://jesuschristcanada.com`
   - `CORS_ORIGINS` = `https://jesuschristcanada.com,https://www.jesuschristcanada.com`
   - `STRIPE_SECRET_KEY` and `STRIPE_WEBHOOK_SECRET` — add once Stripe is set up (below); the API runs without them.
5. Custom domain: service **Settings → Networking → Custom Domain** →
   `api.jesuschristcanada.com`. Railway shows a CNAME target; add that CNAME
   record in Cloudflare DNS (DNS only / grey cloud is fine; Railway issues
   the TLS certificate automatically).
6. Verify: `https://api.jesuschristcanada.com/health` → `{"ok":true}`.
7. Set a usage/spend limit in Railway billing so a traffic spike can't
   produce a surprise bill.

Every push to the repo's `main` branch redeploys the API automatically
(Cloudflare Pages keeps deploying the static site from the same repo).

## Stripe setup

1. Create the Stripe account (individual, Canada) and finish identity/bank
   verification.
2. **Developers → API keys:** copy the secret key into Railway as
   `STRIPE_SECRET_KEY`.
3. **Developers → Webhooks → Add endpoint:**
   - URL: `https://api.jesuschristcanada.com/api/donations/webhook`
   - Event: `checkout.session.completed`
   - Copy the signing secret into Railway as `STRIPE_WEBHOOK_SECRET`.
4. Test with Stripe **test mode** keys first (test card `4242 4242 4242 4242`),
   confirm a donation row appears, then switch to live keys.
5. Enable the **Customer Portal** (Settings → Billing → Customer portal) so
   monthly partners can update cards or cancel themselves.

Note: the ministry is not a CRA-registered charity, so the Give page must
state plainly that gifts are not tax-deductible and no official receipts are
issued. Stripe still emails payment receipts.

## Local development & tests

Requires Node 22+ for the built-in SQLite fallback (production on Railway
uses Postgres via `DATABASE_URL` and works on Node 20+).

```bash
cd api
npm install
npm test        # smoke test: boots on an ephemeral port, exercises every endpoint
npm start       # http://localhost:3000  (SQLite data.db, no Stripe needed)
```

Try it:

```bash
curl localhost:3000/health
curl -X POST localhost:3000/api/community -H 'Content-Type: application/json' \
  -d '{"name":"Marie","message":"God is good!"}'
curl localhost:3000/api/community
```

To test against real Postgres locally, set `DATABASE_URL` before `npm start`.

## Moderation

Delete a post / prayer request / church:

```bash
curl -X DELETE https://api.jesuschristcanada.com/api/admin/community/123 \
  -H "x-admin-key: $ADMIN_KEY"
```
