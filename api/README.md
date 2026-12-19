# JESUS Website API

Backend for [jesuschristcanada.com](https://jesuschristcanada.com). The static
frontend stays on Cloudflare Pages; this small Node.js API runs on **Railway**
with **Railway Postgres** and is reachable at `api.jesuschristcanada.com`.
It powers real messaging (groups, teams and DMs), publishing (words,
pictures, reel/video links), member Christian portfolios, Like/Amen/Save
reactions and comments, the community wall, prayer requests, the church
directory, Christian content discovery with categories (below), a curated Christian books shelf, and Stripe donations (hosted Checkout — no card details ever
touch this server).

Identity is a **login account** (email + unique display name + password)
or, for visitors who prefer it, a guest **display name** the frontend
remembers. Logged in, everything a person publishes, comments, prays,
reacts to or messages carries their `user_id` and their account display
name (forced server-side, never client-supplied); a guest can no longer
use a registered display name. Groups and teams are public to read and
anyone can join; sending to a group/team joins it. **DMs are private** —
only the two participants can read or send, and DMs never appear in public
lists. An **account DM** (between two registered accounts) can only be
opened with a participant's login token: typing the display name as a
guest never opens it. Guest DMs between guest names keep working as
before, and pre-account ("legacy") guest DMs keep their guest access
model. Four starter conversations are seeded on first startup: Prayer
Group, Bible Study Group, Worship Team, Evangelism Team (each with one
welcome message from "JESUS platform"). See **Login accounts** below.

## Endpoints

| Method | Path | Description |
| --- | --- | --- |
| GET | `/health` | `{ ok: true }` |
| POST | `/api/auth/register` | Create account `{ email, display_name, password, ref? \| invite_code? }` (optional invite code, see Invites below; unknown codes are ignored, never block registration) (display name 2–40 chars, unique case-insensitively; password ≥ 8) → `201 { user: { id, email, display_name, created_at, school_progress, reading_state }, token, expires_at }`; `409` duplicate email/display name (`code: email_taken \| display_name_taken`) |
| POST | `/api/auth/login` | `{ email, password }` → `{ user, token, expires_at }`; generic `401` for wrong email/password; rate-limited to 10 attempts / 10 min / IP+email (`429`) |
| POST | `/api/auth/logout` | Bearer token → revokes that session, `{ ok: true }` |
| GET | `/api/auth/me` | Bearer token → `{ user, school_progress, reading_state }` (saved Jesus School progress + Bible reading state) |
| PATCH | `/api/auth/me` | Bearer token; `{ display_name?, school_progress?, reading_state? }` — rename (unique, `409` if taken) and/or save JSON state (each ≤ 16 KB serialized; `null` clears) → same shape as GET |
| GET | `/api/auth/activity` | Bearer token → my `{ user, posts, reactions, prayers, portfolios, portfolio, comments, community_posts, conversations }`, private to the account |
| POST | `/api/auth/password-reset/request` | `{ email, language? }` → always the same generic `200` (no account enumeration, token never returned). When an email provider is configured (below), a 1-hour, single-use reset link `SITE_URL/#reset-password?token=...` is emailed to the account address; `email_sending_configured` reports whether a provider is set |
| POST | `/api/auth/password-reset/confirm` | `{ token, new_password }` → sets the password, revokes all sessions; invalid/expired/reused token → `400` |
| POST | `/api/analytics/pageview` | Privacy-friendly page view `{ path, referrer? }` (hashed visitor, no cookies/raw IP) |
| GET | `/api/founder/analytics` | Founder session: views/uniques, top pages, growth, platform counts |
| GET | `/api/invites/me` | Bearer auth → my invite `{ code, link: "https://jesuschristcanada.com/?ref=CODE", clicks, registrations, inviter_name, created_at }`, created on first call (one code per account, display-name slug + random suffix, e.g. `alice-faith-k7m2`); no email exposed |
| POST | `/api/invites/click` | Public, rate-limited (30/min/IP): `{ code }` (aliases `ref`, `invite_code`) counts a click when the code exists; always the same generic `{ ok: true }`, so codes cannot be probed |
| GET | `/api/invites/stats` | Founder only (founder session or `x-admin-key`): `{ totals: { invites, clicks, registrations }, top_inviters: [{ code, inviter_user_id, inviter_name, clicks, registrations, created_at }] }` — display names/codes only, never emails |
| GET | `/api/admin/users` | Founder (`x-admin-key`): account list `{ id, email, display_name, created_at }` (never password hashes) |
| POST | `/api/admin/users/:id/reset-password` | Founder (founder session or `x-admin-key`): `{ new_password }` → resets that member's password and revokes their sessions |
| DELETE | `/api/admin/users/:id` | Founder (founder session or `x-admin-key`): deletes the account, its sessions/resets/reactions; published content stays, detached (`user_id` set to null) |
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
| GET | `/api/conversations` | `{ groups, teams }` public lists (never DMs); `?kind=group\|team` for one list |
| POST | `/api/conversations` | Create group/team `{ kind, name, display_name, website }` |
| POST | `/api/conversations/dm` | Start/reopen a DM. Logged in (Bearer): account DM `{ other_name }` (their registered display name) or `{ other_user_id }`; unregistered name → `404 code: other_not_registered`. As guest: `{ display_name, other_name, website }`, neither name may belong to an account (`403`) |
| GET | `/api/conversations/dm` | My DMs. Logged in: account DMs (+ legacy guest DMs under my display name). As guest: `?name=` lists only legacy guest DMs — account DMs are never listed by name |
| POST | `/api/conversations/:id/join` | Join a group/team `{ display_name, website }` (logged in, the account name is used) |
| GET | `/api/conversations/:id/messages` | Messages, oldest first; account DMs require a participant's Bearer token, legacy guest DMs require `?name=` of a guest participant. Response conversation carries `participants`, `participant_details: [{ display_name, user_id }]`, `account_dm` |
| POST | `/api/conversations/:id/messages` | Send `{ display_name, text, website }` (logged in, sender is forced to the account name); DM participant check; group/team send auto-joins |
| GET | `/api/posts` | Published posts, newest first; `?media=1` for the Media gallery; `?category=books\|music\|documentaries\|movies\|videos\|podcast\|worship\|faith\|encouragement\|prophetic` library sections to filter (aliases documented below) |
| GET | `/api/books` | Curated Christian books: Endel's book first, then public-domain classics (Gutenberg/CCEL read links, typographic covers); featured order rotates every 10 minutes; `?category=` filters |
| GET | `/api/search?q=&limit=` | Platform search over posts (incl. discovery), portfolios, churches, prayers, community and the books catalog; grouped `{ results: { posts, portfolios, churches, prayers, community, books }, total }`, each item `{ type, id, title, text, media_url, image_url, category, author, date }`. Standing content rule: a violent/political/sexual-explicit query returns `{ blocked: true, message, suggestions }` with no results, and blocked results are filtered out. Blog posts/daily verses are frontend static content — the frontend searches those locally and merges |
| POST | `/api/assistant` | Guided assistant / Faith Chat bot `{ question, language?, history?: [{ role: user\|assistant, text }], name? }` (`en\|fr\|es\|pt`, auto-detected when omitted; history max 20, used lightly for follow-ups like “tell me more”) → `{ blocked, topic, intent, language, answer, verse: { reference, text, version: "KJV" }, verses, prayer, prayer_suggestion, cards, suggestions: [{ intent, topic, label, query }], assistant: { mode: "guided" } }`. Faith topics (Scripture-grounded KJV answers, warm invitation to faith/prayer): God, truth of the Bible, the Gospel, Jesus is God, Holy Spirit, heaven, suffering (gentle), plus intents comfort/healing/strength/prayer/worship/encouragement/prophetic/faith/family/salvation/thanksgiving/hope/peace/love/forgiveness/guidance, EN/FR/ES/PT. Lawful finding cards (`video\|book\|verse\|post`) from trusted YouTube channel RSS, discovery posts, Spotify seeds and the books catalog — never IG/FB/TikTok scraping. Violent/sexual/political questions get a gentle refusal + edifying suggestions. Stateless unless `name` is given, in which case the exchange is stored in `faith_chat_messages` — private, never listed by any route, never searched, never mirrored. Honest guided assistant, not ChatGPT; network failures still return the verse |
| POST | `/api/posts` | Publish `{ author_name?, text?, image_url?, image_data?, media_url?, website }` — at least one of text/picture/media; reel platform auto-detected |
| GET | `/api/posts/:id/image` | Uploaded picture for a post |
| GET | `/api/portfolios` | Member Christian portfolios, newest first |
| POST | `/api/portfolios` | Create `{ name, bio?, picture_url?, picture_data?, instagram?, facebook?, tiktok?, youtube?, website?, blog?, featured_links? (max 3), company }` — socials accept URL or @handle; `company` is the honeypot |
| GET | `/api/portfolios/:id/picture` | Uploaded portfolio picture |
| GET | `/api/reactions?keys=a,b` | Like/Amen/Save + comment counts per post key (e.g. `verse-2026-12-16`, `blog-5`, `post-12`); with a Bearer token each key also carries `mine: { like, amen, save }` |
| POST | `/api/reactions` | `{ post_key, kind: like\|amen\|save, action?: add\|remove }`; logged in, the reaction is recorded per account and is idempotent (liking twice counts once) |
| GET | `/api/comments?post_key=` | Comments for a post key, oldest first |
| POST | `/api/comments` | Add comment `{ post_key, author_name?, text, website }` |
| POST | `/api/support-requests` | Receive-help request `{ name, contact, need?, message?, website }` — private, never listed publicly |
| GET | `/api/discovery/sources` | Discovery source registry + schedule (`feed_hours`, `media_minutes`, `media_hours`, caps) |
| POST | `/api/discovery/run` | Run discovery now (admin `x-admin-key`; 503 until `ADMIN_KEY` set) |
| POST | `/api/discovery/queue` | Queue an approved link `{ url, author_name?, text?, category? }` (admin): Instagram/Facebook/TikTok/YouTube reels, Spotify playlist/track/album/episode/show (oEmbed-validated, `embed_url` returned), Amazon Music (pattern-validated link card — no public oEmbed exists); shared as a categorized post |
| POST | `/api/discovery/sources` | Add/update a source `{ platform, handle, display_name?, channel_id?, url?, trust? }` (admin) |
| DELETE | `/api/admin/:resource/:id` | Moderation delete (`community`, `prayers`, `churches`, `posts`, `portfolios`, `comments`, `conversations`, `messages`, `support-requests`, `discovery-sources`); requires founder account session (Bearer) or header `x-admin-key` |

> **Honeypot note:** every public form includes a hidden field that humans
> leave empty and bots fill in. It is named `website` on the community,
> prayer, and donation forms, and `company` on the church form (where
> `website` is the church's real site URL). The frontend must render these
> hidden fields and submit them empty.

Cross-cutting: CORS allowlist (site + www, `Authorization` header allowed),
JSON body limit 32 KB (700 KB only on `POST /api/posts` and
`POST /api/portfolios` for one small picture upload; 64 KB on `/api/auth`
for saved state), security headers, per-IP rate limits (10 form submissions /
10 min, 20 publishes / 10 min, 30 messages / min, 60 taps / min,
20 checkouts / 10 min, 20 registrations / 10 min, login 10 attempts /
10 min / IP+email), HTML stripped from all text input, link fields
restricted to http(s).

## Login accounts

Register/login return an opaque **Bearer token** (32 random bytes, shown
once); the frontend stores it and sends `Authorization: Bearer <token>`.
Only the token's SHA-256 hash is stored server-side, sessions expire after
30 days, and logout / password reset / founder reset / account deletion
revoke them immediately. A request with an invalid or expired token gets
`401 { code: "invalid_token" }` so the frontend can clear it; requests
with no token are guests and work exactly as before (except a guest may
not use a registered display name — `403 code:
account_name_requires_login` — and may not DM a registered account —
`403 code: recipient_requires_login`; prompt them to register/log in).

Passwords are hashed with **scrypt** (Node `crypto`, per-user salt,
`timingSafeEqual` verification) and are never stored or logged in
plaintext. Display names are unique case-insensitively, which is what
protects DM identity; reserved names ("JESUS platform", "admin", …)
cannot be registered. There is **no email verification** yet, so an
account's email is not proven to belong to its owner.

**Token storage tradeoff:** an httpOnly cookie would need
`SameSite=None; Secure` for the cross-site `api.` subdomain plus CSRF
handling; Bearer-in-`localStorage` is simpler for this SPA but readable by
any script running on the page, so the frontend must stay XSS-clean (the
API already strips HTML from all stored text).

**Password reset by email:** `POST /api/auth/password-reset/request`
creates a hashed, 1-hour, single-use reset token and emails the link
`SITE_URL/#reset-password?token=...` to the account's email address
(the token itself is never returned in the API response and only its
SHA-256 hash is stored; requesting a new link invalidates earlier
ones; a successful reset revokes all sessions). Delivery needs one
provider in Railway Variables — `RESEND_API_KEY` (plus `EMAIL_FROM`
once the domain is verified in Resend; before that Resend's
onboarding sender delivers only to the Resend account owner's email)
or `SMTP_HOST`/`SMTP_PORT`/`SMTP_USER`/`SMTP_PASS` + `EMAIL_FROM`
(see `src/mailer.js` and `.env.example`). With no provider set the
endpoint answers `email_sending_configured: false` honestly and a
locked-out member contacts the founder, who can still reset them with
`POST /api/admin/users/:id/reset-password` (founder session or
`x-admin-key`) as a fallback.

While logged in, posts, comments, prayers, community posts, portfolios,
group/DM messages, reactions, support requests, donations and Faith Chat
history carry the account's `user_id` (nullable; guest content keeps
`user_id: null`), and the author/sender name is forced to the account
display name. `GET /api/auth/activity` returns everything the account has
done, grouped; `GET/PATCH /api/auth/me` carries the saved Jesus School
progress and Bible reading state as JSON. Content created as a guest
before registering is **not** claimed into the account (anyone could have
typed that name), and legacy guest DMs keep guest-name access — only
account DMs are token-private.

**Picture uploads:** prefer `image_url` / `picture_url`. A small upload may
instead be sent as `image_data` / `picture_data`: a jpeg/png/webp/gif data
URI, about 400 KB decoded max. It is stored in the database and served back
via `/api/posts/:id/image` or `/api/portfolios/:id/picture`; list responses
carry `image_path` / `picture_path` (prefix with the API origin), never the
raw data.

If `STRIPE_SECRET_KEY` is not set, the donation endpoints return **503**
with a clear message and everything else works normally — so the API can go
live before the Stripe account exists.

## Invites / referrals

Every account has one shareable invite code (`GET /api/invites/me`,
create-or-get): a safe display-name slug plus a 4-character random
suffix, so nobody can claim a bare or impersonating name (reserved
slugs like `jesus`/`admin` get a `member-` prefix). The share link is
`https://jesuschristcanada.com/?ref=CODE`. When a visitor opens it,
the frontend posts the code to `POST /api/invites/click` (public,
rate-limited, always a generic `{ ok: true }`) and carries it into
registration as `ref` (or `invite_code`) on `POST /api/auth/register`;
a valid code increments the inviter's `registrations` and is stored
as the new account's `referred_by` (returned on the user object).
Clicks/registrations live on the `invites` table (code unique, one
row per account); deleting an account detaches its invite row but
keeps the code and counts. Founder stats (`GET /api/invites/stats`)
show totals and top inviters by display name only — no emails or
other private data anywhere in the invite responses.

## Christian content discovery

Lawful sources only — no scraping. **YouTube**: public channel RSS feeds
(`youtube.com/feeds/videos.xml?channel_id=...`, no API key) for a curated
registry of ministry/worship channels (seeded in `src/discovery.js`, each
verified live; Endel's own channel first). Two cadences: the Feed is fed
every 1 hour (up to 4 new inspiring posts) and the Media library grows
every 10 minutes (`DISCOVERY_MEDIA_INTERVAL_MINUTES`, default 10; legacy
`DISCOVERY_MEDIA_INTERVAL_HOURS` / `DISCOVERY_INTERVAL_HOURS` still work
when the minutes variable is unset; `DISCOVERY_ENABLED=0` disables), plus
a media run on startup (30 s delay), so a redeploy shares fresh content
the same day. Media runs add at most 2 new posts (1 per source), rotate
through the sources (Endel's channel plus a rotating window of 5 others,
so every source is checked about every 50 minutes), prefer category
diversity, and never overlap. New videos pass the standing content rule
(no violent/political/sexual-explicit content; Jesus exalted, hope, faith
and the love of God — blocklist always wins, Vision Video disabled),
dedupe is by video id and media URL, and each video becomes a platform
post (`source='discovery'`,
author = channel, text = title, thumbnail as image) shown in Feed/Media
with the autoplay embed. Every discovered/queued post is classified
into a category — `faith`, `encouragement`, `prophetic`, `worship`,
`podcast`, `movies` or `documentaries` — by EN/FR/ES/PT keywords
(accent-insensitive) with a per-source default (worship channels →
worship, Vision Video/EncourageTV → movies, Answers in Genesis/Living
Waters → documentaries, Bible Recap/Craig Groeschel → podcast);
pre-category discovery posts are backfilled on startup. Sources
include encouragement/faith/prophetic ministries (Joyce Meyer, Joel
Osteen, The Potter's House, BibleProject, Desiring God, GotQuestions,
Sid Roth), Christian movie rights holders/distributors (Vision Video,
EncourageTV/Bridgestone), documentary ministries and podcast channels,
each RSS-verified live, plus Phil Wickham, Passion Music, Gateway
Worship, AFFIRM Films, Spoken Gospel and Ligonier Ministries (verified
2026-12-16). Library sections for `GET /api/posts?category=` are `books`,
`music`, `documentaries`, `movies`, `videos`, `podcast`, `worship`,
`faith`, `encouragement`, `prophetic`: canonical categories filter on the
stored category, `music` maps to worship + Spotify/Amazon Music posts,
`videos` to video-platform posts, `books` to book posts (the shelf is
`GET /api/books`); singular forms are accepted too. Discovery posts are
platform content — never
deleted by syncs; remove one only via admin moderation.

**Spotify** intake uses the official oEmbed endpoint for validation
and `open.spotify.com/embed/{type}/{id}` embeds. A curated pool of
19 oEmbed-verified Christian items (verified live 2026-12-16:
WorshipNow, Praise and Worship, This Is Elevation Worship, Hillsong
Worship – Best Of Everything, Top Christian & Gospel, a Bible Recap
podcast episode, the songs The Blessing (Live), What A Beautiful
Name, Goodness of God and Holy Forever, This Is Maverick City
Music / CeCe Winans / Praise Worship Songs, Top Worship, Top 100
Worship Songs of All Time, Pray & Worship, Maverick City Music Mix,
Anthem Lights Mix, and the Old Church Basement album) rotates onto
the platform: every 10-minute media run reserves 1 of its cap of 2
and every hourly Feed run 1 of its cap of 4 for the next unposted
pool item (category `worship`, podcast episode `podcast`; Music
alias includes all Spotify posts). Dedupe by `type:id` and media
URL — never duplicated; when the pool is exhausted the slot returns
to videos and Music keeps every shared song/playlist. The pool is
listed in `GET /api/discovery/sources` (`spotify_pool`).
**Amazon Music** has no public oEmbed endpoint (probed 2026-12-16), so
`music.amazon.*` album/track/playlist links are pattern-validated and
shared as link cards, reported honestly as `validation: "pattern"`.

**Books** (`GET /api/books`): Endel's *Jésus, révélation de la
connaissance de Dieu* always first, then public-domain classics
(Pilgrim's Progress, Imitation of Christ EN/FR, Morning and Evening,
Practice of the Presence of God, Confessions, Foxe's Book of Martyrs,
Calvin's Institutes, Murray on intercession, humility and absolute
surrender) with lawful Gutenberg/CCEL read links verified live and
typographic cover data (no copyrighted covers). The classics' featured
order rotates deterministically on the same 10-minute cycle
(`rotation_minutes` / `rotation_bucket` in the response); nothing is
ever removed.

**Instagram/Facebook/TikTok** have no open search API, so intake is
curated: approved accounts live in the same registry (Endel's seeded), and
approved reel links are added via `POST /api/discovery/queue` (admin key).
Links are validated with official oEmbed where available (TikTok and
YouTube work without a token; Meta oEmbed needs `META_OEMBED_TOKEN`,
otherwise Instagram/Facebook links are pattern-validated and reported as
such), deduped, and shared as posts.

## Environment variables

See `.env.example`. Summary:

| Variable | Purpose |
| --- | --- |
| `DATABASE_URL` | Postgres connection string. Unset → local SQLite fallback (`data.db`) |
| `STRIPE_SECRET_KEY` | Stripe secret key (`sk_live_...` in production) |
| `STRIPE_WEBHOOK_SECRET` | Webhook signing secret (`whsec_...`) |
| `ADMIN_KEY` | Long random string for moderation deletes (backup; founder account session also works) |
| `FOUNDER_EMAIL` | Email whose account gets role `founder` + admin power (default `endelchristian7@gmail.com`) |
| `SITE_URL` | Public site origin for Stripe return URLs (default `https://jesuschristcanada.com`) |
| `CORS_ORIGINS` | Comma-separated allowed browser origins |
| `PORT` | Listen port (Railway sets this) |
| `DISCOVERY_ENABLED` | `0` disables the discovery interval (default on) |
| `DISCOVERY_MEDIA_INTERVAL_MINUTES` | Media library cadence in minutes (default 10) |
| `DISCOVERY_FEED_INTERVAL_HOURS` | Feed cadence in hours (default 1) |
| `DISCOVERY_MEDIA_INTERVAL_HOURS` / `DISCOVERY_INTERVAL_HOURS` | Legacy media cadence in hours (used only when the minutes variable is unset) |
| `META_OEMBED_TOKEN` | Optional Meta token enabling Instagram/Facebook oEmbed validation |
| `ASSISTANT_AI_API_KEY` | Optional, future: reserved for wiring a real AI model into `POST /api/assistant` (guided assistant runs without it; nothing is claimed until then) |

Login accounts need **no new variables**. Password-reset email delivery is
not configured yet (see Login accounts); wiring an email provider later is
what activates self-service reset links.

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

Cloudflare Pages redeploys the static site on every push to `main`. The
Railway API does **not** auto-deploy (no Railway GitHub App installation):
after pushing API changes, redeploy manually in Railway (open the service,
command palette `Ctrl+K` → Service → "Deploy latest commit"). New tables
and columns are created/migrated automatically on startup, idempotently,
on both Postgres and SQLite.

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

Note: the ministry is not a CRA-registered charity, so the Support page must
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

## Founder taste + linked socials

`GET/PUT /api/founder/taste` and `POST /api/founder/taste/reset`
(founder login only) expose what discovery learned from the
founder's Likes/Amens/Saves/comments: categories, sources,
keywords and languages, with strength, boosts, mutes and reset.
Discovery scoring boosts similar candidates while caps, category
diversity and the content rule still win.

`GET /api/founder/socials`, `PUT /api/founder/socials/:platform`,
`POST /api/founder/socials/:platform/sync` and
`POST /api/founder/socials/sync-all` link YouTube, Instagram,
TikTok, Facebook, Spotify and Amazon Music. YouTube auto-syncs by
public RSS. Manual Share now validates/dedupes his own content
links on every platform. Spotify/Meta/TikTok official API
auto-sync activates only with the Railway variables in
`.env.example`; Amazon Music is link-only. No passwords or tokens
are stored in the database or browser.
