'use strict';

const crypto = require('crypto');
const express = require('express');
const discovery = require('./discovery');
const books = require('./books');
const assistant = require('./assistant');
const auth = require('./auth');
const mailer = require('./mailer');

const TIERS = {
  bronze: { label: 'Bronze', amountCents: 195 },
  gold: { label: 'Gold', amountCents: 995 },
  platinum: { label: 'Platinum', amountCents: 2495 },
  diamond: { label: 'Diamond', amountCents: 4995 },
  premium: { label: 'Premium', amountCents: 9995 },
};

// ---------- helpers ----------

// Strip HTML tags and control characters; keep newlines/tabs.
function cleanText(value) {
  if (typeof value !== 'string') return '';
  return value
    .replace(/<[^>]*>/g, '')
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '')
    .trim();
}

function optionalText(value, maxLen) {
  const text = cleanText(value);
  if (!text) return null;
  return text.slice(0, maxLen);
}

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const POST_KEY_RE = /^[a-z0-9][a-z0-9:_-]{0,79}$/i;

// Display names compare case-insensitively. Registered display
// names are unique by this key, which protects account identity.
function nameKeyOf(displayName) {
  return String(displayName || '').trim().toLowerCase().replace(/\s+/g, ' ');
}

// Only http(s) URLs are accepted for links/media. Returns cleaned URL or null;
// returns undefined when a non-empty value is invalid.
function cleanUrl(value, maxLen = 500) {
  const text = cleanText(value);
  if (!text) return null;
  if (text.length > maxLen) return undefined;
  let url;
  try {
    url = new URL(text);
  } catch {
    return undefined;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return undefined;
  return url.toString();
}

// Social link: full URL, or a bare handle/@handle expanded to the platform URL.
function cleanSocial(value, baseUrl) {
  const text = cleanText(value);
  if (!text) return null;
  if (/^https?:\/\//i.test(text)) return cleanUrl(text);
  const handle = text.replace(/^@/, '');
  if (!/^[A-Za-z0-9._-]{1,60}$/.test(handle)) return undefined;
  return baseUrl + handle;
}

function detectMediaPlatform(url) {
  if (!url) return null;
  let host = '';
  try {
    host = new URL(url).hostname.toLowerCase();
  } catch {
    return null;
  }
  if (host.includes('youtube.com') || host.includes('youtu.be')) return 'youtube';
  if (host.includes('instagram.com')) return 'instagram';
  if (host.includes('facebook.com') || host.includes('fb.watch')) return 'facebook';
  if (host.includes('tiktok.com')) return 'tiktok';
  if (host.includes('open.spotify.com')) return 'spotify';
  if (/^music\.amazon\./.test(host)) return 'amazon-music';
  return 'link';
}

// Small picture upload as a data URI (jpeg/png/webp/gif, ~400 KB decoded max).
// Preferred route is image_url; uploads are capped and served back through
// GET /api/posts/:id/image (or the portfolio picture route), never in lists.
const IMAGE_DATA_RE = /^data:image\/(jpeg|png|webp|gif);base64,[A-Za-z0-9+/=]+$/;
function cleanImageData(value) {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value !== 'string') return undefined;
  if (value.length > 550000 || !IMAGE_DATA_RE.test(value)) return undefined;
  return value;
}

function parseId(value) {
  const id = Number.parseInt(value, 10);
  return Number.isInteger(id) && id >= 1 ? id : null;
}

// Serialize a conversation row (pg returns COUNT as a string).
// participantDetails: [{ display_name, user_id }] when known; the
// plain participants name list is kept for older frontend code.
function publicConversation(row, participantDetails) {
  if (!row) return null;
  const out = {
    id: row.id,
    kind: row.kind,
    name: row.name,
    is_seed: Boolean(Number(row.is_seed)),
    user_id: row.user_id || null,
    participant_count:
      row.participant_count === undefined ? undefined : Number(row.participant_count),
    created_at: row.created_at,
    last_message_at: row.last_message_at,
  };
  if (participantDetails) {
    out.participant_details = participantDetails.map((p) => ({
      display_name: p.display_name,
      user_id: p.user_id || null,
    }));
    out.participants = out.participant_details.map((p) => p.display_name);
    // True when this DM belongs to registered accounts: it can only
    // be read/sent with a participant's login token, never by typing
    // a display name as a guest.
    out.account_dm =
      row.kind === 'dm' && out.participant_details.some((p) => p.user_id);
  }
  return out;
}


// Simple in-memory per-IP rate limiter (fixed window buckets).
function rateLimit({ windowMs, max, message }) {
  const hits = new Map(); // ip -> [timestamps]
  return (req, res, next) => {
    const now = Date.now();
    const ip = req.ip || 'unknown';
    const recent = (hits.get(ip) || []).filter((t) => now - t < windowMs);
    if (recent.length >= max) {
      return res
        .status(429)
        .json({ error: message || 'Too many requests. Please try again later.' });
    }
    recent.push(now);
    hits.set(ip, recent);
    // Occasional cleanup so the map cannot grow unbounded.
    if (hits.size > 10000) {
      for (const [key, times] of hits) {
        if (times.every((t) => now - t >= windowMs)) hits.delete(key);
      }
    }
    next();
  };
}

function timingSafeEqual(a, b) {
  const bufA = Buffer.from(String(a));
  const bufB = Buffer.from(String(b));
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

// Wrap async route handlers so rejections reach the error handler.
const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

// ---------- app ----------

function createApp(db, options = {}) {
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', 1); // Railway sits behind a proxy; req.ip = client IP

  const siteUrl = (process.env.SITE_URL || 'https://jesuschristcanada.com').replace(/\/$/, '');
  const corsOrigins = (
    process.env.CORS_ORIGINS ||
    'https://jesuschristcanada.com,https://www.jesuschristcanada.com'
  )
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);

  // Security headers (helmet-style, no extra dependency).
  app.use((req, res, next) => {
    res.set({
      'X-Content-Type-Options': 'nosniff',
      'X-Frame-Options': 'DENY',
      'Referrer-Policy': 'no-referrer',
      'Cross-Origin-Resource-Policy': 'same-site',
      'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
    });
    next();
  });

  // CORS allowlist. Requests without an Origin header (curl, health checks)
  // are allowed through; browsers only get CORS headers for listed origins.
  app.use((req, res, next) => {
    const origin = req.headers.origin;
    if (origin && corsOrigins.includes(origin)) {
      res.set({
        'Access-Control-Allow-Origin': origin,
        'Access-Control-Allow-Methods': 'GET, POST, PATCH, PUT, DELETE, OPTIONS',
        'Access-Control-Allow-Headers': 'Content-Type, Authorization, x-admin-key',
        'Access-Control-Max-Age': '86400',
        Vary: 'Origin',
      });
    }
    if (req.method === 'OPTIONS') return res.sendStatus(204);
    next();
  });

  // Stripe client, created lazily so the API runs fine before Stripe exists.
  let stripe = null;
  function getStripe() {
    if (!process.env.STRIPE_SECRET_KEY) return null;
    if (!stripe) stripe = require('stripe')(process.env.STRIPE_SECRET_KEY);
    return stripe;
  }

  // ---- Stripe webhook (needs the raw body, so mount before JSON parsing) ----
  app.post(
    '/api/donations/webhook',
    express.raw({ type: 'application/json', limit: '1mb' }),
    wrap(async (req, res) => {
      const stripeClient = getStripe();
      const webhookSecret = process.env.STRIPE_WEBHOOK_SECRET;
      if (!stripeClient || !webhookSecret) {
        return res.status(503).json({ error: 'Donations are not configured yet.' });
      }
      let event;
      try {
        event = stripeClient.webhooks.constructEvent(
          req.body,
          req.headers['stripe-signature'],
          webhookSecret
        );
      } catch (err) {
        return res.status(400).json({ error: `Webhook signature verification failed: ${err.message}` });
      }

      if (event.type === 'checkout.session.completed') {
        const session = event.data.object;
        await db.recordDonation({
          tier: (session.metadata && session.metadata.tier) || null,
          amount:
            typeof session.amount_total === 'number' ? session.amount_total / 100 : null,
          currency: session.currency || null,
          email:
            (session.customer_details && session.customer_details.email) ||
            session.customer_email ||
            null,
          stripe_session_id: session.id,
          mode: session.mode || null,
          user_id:
            session.metadata && session.metadata.user_id
              ? Number.parseInt(session.metadata.user_id, 10) || null
              : null,
        });
      }
      res.json({ received: true });
    })
  );

  // Publishing/portfolio forms may carry one small picture upload (capped in
  // cleanImageData); every other endpoint keeps the tight 32 KB limit.
  app.use(['/api/posts', '/api/portfolios', '/api/founder', '/api/media', '/api/social', '/api/notifications', '/api/bible'], express.json({ limit: '700kb' }));
  // Saved school/reading state rides on PATCH /api/auth/me.
  app.use('/api/auth', express.json({ limit: '64kb' }));
  app.use(express.json({ limit: '32kb' }));

  const createLimit = rateLimit({
    windowMs: 10 * 60 * 1000,
    max: 10,
    message: 'Too many submissions. Please wait a few minutes and try again.',
  });
  const churchLimit = rateLimit({
    windowMs: 10 * 60 * 1000, max: 30,
    message: 'Too many church submissions. Please wait a few minutes and try again.',
  });
  const tapLimit = rateLimit({ windowMs: 60 * 1000, max: 60 });
  const checkoutLimit = rateLimit({ windowMs: 10 * 60 * 1000, max: 20 });
  const messageLimit = rateLimit({
    windowMs: 60 * 1000,
    max: 30,
    message: 'Too many messages. Please slow down a little.',
  });
  const publishLimit = rateLimit({
    windowMs: 10 * 60 * 1000,
    max: 20,
    message: 'Too many submissions. Please wait a few minutes and try again.',
  });
  const searchLimit = rateLimit({ windowMs: 60 * 1000, max: 60 });
  const assistantLimit = rateLimit({
    windowMs: 10 * 60 * 1000,
    max: 30,
    message: 'Too many questions. Please wait a few minutes and try again.',
  });
  const registerLimit = rateLimit({
    windowMs: 10 * 60 * 1000,
    max: 20,
    message: 'Too many account attempts. Please wait a few minutes and try again.',
  });
  const resetLimit = rateLimit({
    windowMs: 10 * 60 * 1000,
    max: 20,
    message: 'Too many password reset attempts. Please wait a few minutes and try again.',
  });
  const dmLimit = rateLimit({
    windowMs: 10 * 60 * 1000,
    max: 30,
    message: 'Too many conversations. Please wait a few minutes and try again.',
  });
  const pageViewLimit = rateLimit({
    windowMs: 60 * 1000,
    max: 120,
    message: 'Too many requests. Please try again later.',
  });
  const mediaSubmitLimit = rateLimit({
    windowMs: 10 * 60 * 1000, max: 30,
    message: 'Too many media submissions. Please wait a few minutes and try again.',
  });
  const inviteClickLimit = rateLimit({
    windowMs: 60 * 1000,
    max: 30,
    message: 'Too many requests. Please try again later.',
  });

  // Honeypot: real visitors never fill the hidden field. Default field is
  // "website"; the church form uses "company" because "website" there is the
  // church's real site URL.
  const honeypot = (field = 'website') => (req, res, next) => {
    if (req.body && typeof req.body[field] === 'string' && req.body[field].trim() !== '') {
      return res.status(400).json({ error: 'Invalid submission.' });
    }
    next();
  };


  // ---- Login accounts (Endel, 2026-12-16) ----
  // Bearer-token sessions for the SPA: register/login return a token
  // once, the frontend sends `Authorization: Bearer <token>`. Only
  // the token's SHA-256 hash is stored (30-day expiry, revocable on
  // logout / password reset). An httpOnly cookie would need
  // SameSite=None; Secure for the cross-site api subdomain plus CSRF
  // handling; Bearer in localStorage is simpler for this SPA but is
  // readable by any script on the page, so the frontend must keep
  // the site XSS-clean (all API text is HTML-stripped server-side).
  // Requests without a header stay guests, exactly as before. A
  // present-but-invalid/expired token is a 401 so the frontend can
  // clear it and ask the person to log in again.
  app.use(
    wrap(async (req, res, next) => {
      req.user = null;
      req.sessionTokenHash = null;
      const header = req.headers.authorization;
      if (!header) return next();
      const match = /^Bearer\s+(.+)$/i.exec(String(header).trim());
      if (!match) {
        return res
          .status(401)
          .json({ error: 'Invalid authorization header.', code: 'invalid_token' });
      }
      const tokenHash = auth.hashToken(match[1].trim());
      const row = await db.getSessionUser(tokenHash);
      if (!row || new Date(row.session_expires_at).getTime() <= Date.now()) {
        if (row) await db.deleteSession(tokenHash).catch(() => {});
        return res.status(401).json({
          error: 'Your session has expired. Please log in again.',
          code: 'invalid_token',
        });
      }
      // Founder-email account registered before roles existed:
      // upgrade its stored role on first authenticated request.
      if (auth.isFounderEmail(row.email) && row.role !== 'founder') {
        await db.updateUser(row.id, { role: 'founder' }).catch(() => {});
        row.role = 'founder';
      }
      req.user = row;
      req.sessionTokenHash = tokenHash;
      next();
    })
  );

  function parseSavedState(value) {
    if (value === null || value === undefined) return null;
    try {
      return JSON.parse(value);
    } catch {
      return null;
    }
  }

  // Never exposes password_hash / display_name_key.
  function publicUser(user) {
    return {
      id: user.id,
      email: user.email,
      display_name: user.display_name,
      role: auth.isFounderUser(user) ? 'founder' : 'user',
      founder: auth.isFounderUser(user),
      referred_by: user.referred_by || null,
      bio: user.bio || null,
      public_email: user.public_email || null,
      email_public: Boolean(Number(user.email_public)),
      instagram: user.instagram || null, facebook: user.facebook || null,
      tiktok: user.tiktok || null, youtube: user.youtube || null,
      spotify: user.spotify || null, amazon_music: user.amazon_music || null,
      website: user.website || null,
      created_at: user.created_at,
      school_progress: parseSavedState(user.school_progress),
      reading_state: parseSavedState(user.reading_state),
    };
  }

  function meResponse(user) {
    const pub = publicUser(user);
    return {
      user: pub,
      school_progress: pub.school_progress,
      reading_state: pub.reading_state,
    };
  }

  function requireAuth(req, res) {
    if (!req.user) {
      res.status(401).json({ error: 'Please log in.', code: 'login_required' });
      return false;
    }
    return true;
  }

  async function notifyUser(userId, n) {
    if (!userId) return null;
    try { return await db.createNotification({ user_id: userId, ...n }); }
    catch { return null; }
  }
  async function notifyFounder(n) {
    const founder = await db.getUserByEmail(auth.founderEmail()).catch(() => null);
    if (!founder) return null;
    return notifyUser(founder.id, n);
  }
  async function notifyMediaDecision(submission, actorUserId) {
    if (!submission || !submission.user_id) return;
    const title = submission.title || submission.media_url;
    const map = {
      auto_approved: ['media_auto_approved', '✓ Your media was auto-approved',
        `"${title}" is now published in Christian Media. Thank you for building the library!`, '#media'],
      pending: ['media_pending', '⏳ Your media was forwarded to the JESUS team',
        `"${title}" needs a closer look. Endel will review it; we will notify you of the decision.`, '#media'],
      approved: ['media_approved', '✓ Endel approved your media',
        `"${title}" is now published in Christian Media. Thank you!`, '#media'],
      rejected: ['media_rejected', 'Your media was not approved',
        `"${title}" will not be published. ${submission.reason || ''}`.trim(), '#media'],
    };
    const m = map[submission.status];
    if (!m) return;
    await notifyUser(submission.user_id, {
      actor_user_id: actorUserId || null, type: m[0], title: m[1], body: m[2],
      link: m[3], related_type: 'media_submission', related_id: submission.id,
    });
  }

  async function startSession(user) {
    const token = auth.newToken();
    const expiresAt = new Date(Date.now() + auth.SESSION_TTL_MS).toISOString();
    await db.createSession({
      token_hash: auth.hashToken(token),
      user_id: user.id,
      expires_at: expiresAt,
    });
    return { token, expires_at: expiresAt };
  }

  // A guest may not publish/message under a registered display name:
  // that name now belongs to an account. Sends the 403 and returns
  // true when blocked.
  async function guestNameBlocked(req, res, name) {
    if (req.user || !name) return false;
    const existing = await db.getUserByDisplayNameKey(nameKeyOf(name));
    if (!existing) return false;
    res.status(403).json({
      error:
        'That display name belongs to a registered account. Please log in to use it.',
      code: 'account_name_requires_login',
    });
    return true;
  }

  function validPassword(value) {
    return typeof value === 'string' && value.length >= 8 && value.length <= 200;
  }

  function cleanDisplayName(value) {
    return cleanText(value).replace(/\s+/g, ' ');
  }

  // Names nobody may register or rename to (the seeded platform
  // sender must never be impersonated by an account).
  const RESERVED_NAME_KEYS = new Set([
    'jesus platform', 'admin', 'administrator', 'moderator', 'system',
  ]);

  // ---- Invites / referrals (2026-12-17) ----
  // Each account gets one shareable code: a display-name slug plus
  // a short random suffix, e.g. alice-faith-k7m2. Codes are safe
  // URL text only; reserved/impersonating slugs get a member-
  // prefix, and the suffix keeps codes unique and unguessable
  // enough that nobody can claim a bare name.
  const INVITE_CODE_RE = /^[a-z0-9][a-z0-9-]{1,63}$/;
  const RESERVED_INVITE_SLUGS = new Set([
    'jesus', 'jesus-platform', 'jesuschristcanada', 'admin',
    'administrator', 'moderator', 'system', 'founder', 'official',
    'support', 'platform', 'staff', 'team',
  ]);
  function normalizeInviteCode(value) {
    const code = cleanText(value).toLowerCase();
    return INVITE_CODE_RE.test(code) ? code : null;
  }
  function inviteSlug(displayName) {
    let slug = String(displayName || '')
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 24)
      .replace(/-+$/g, '');
    if (slug.length < 3) slug = slug ? `friend-${slug}` : 'friend';
    if (RESERVED_INVITE_SLUGS.has(slug)) slug = `member-${slug}`;
    return slug;
  }
  function inviteSuffix() {
    // Unambiguous alphabet (no 0/o, 1/l/i) for spoken/typed links.
    const alphabet = 'abcdefghjkmnpqrstuvwxyz23456789';
    const bytes = crypto.randomBytes(4);
    return [...bytes].map((b) => alphabet[b % alphabet.length]).join('');
  }
  function publicInvite(invite) {
    return {
      code: invite.code,
      link: `${siteUrl}/?ref=${invite.code}`,
      clicks: Number(invite.clicks || 0),
      registrations: Number(invite.registrations || 0),
      inviter_name: invite.inviter_name || null,
      created_at: invite.created_at,
    };
  }
  // Create-or-get the account's one invite code. A unique clash on
  // the generated code retries with a new suffix; a clash on the
  // account (concurrent first requests) returns the winner's row.
  async function inviteForUser(user) {
    const existing = await db.getInviteByUserId(user.id);
    if (existing) {
      if (existing.inviter_name !== user.display_name) {
        return (
          (await db.updateInviteName(existing.id, user.display_name)) ||
          existing
        );
      }
      return existing;
    }
    const slug = inviteSlug(user.display_name);
    for (let attempt = 0; attempt < 12; attempt += 1) {
      try {
        return await db.createInvite({
          code: `${slug}-${inviteSuffix()}`,
          inviter_user_id: user.id,
          inviter_name: user.display_name,
        });
      } catch (err) {
        if (!/unique|duplicate/i.test(String(err && err.message))) throw err;
        const winner = await db.getInviteByUserId(user.id);
        if (winner) return winner;
      }
    }
    throw new Error('Could not create an invite code. Please try again.');
  }
  // The invite code a registration arrived through, or null. An
  // unknown/malformed code never blocks registration.
  async function referredByFromBody(body) {
    const code = normalizeInviteCode(
      body && (body.ref || body.invite_code || body.inviteCode)
    );
    if (!code) return null;
    const invite = await db.getInviteByCode(code).catch(() => null);
    return invite ? invite.code : null;
  }

  // Login attempts: 10 per 10 minutes per IP + email.
  const loginAttempts = new Map();
  function loginRateLimited(req, email) {
    const now = Date.now();
    const windowMs = 10 * 60 * 1000;
    const key = `${req.ip || 'unknown'}|${email}`;
    const recent = (loginAttempts.get(key) || []).filter(
      (t) => now - t < windowMs
    );
    if (recent.length >= 10) return true;
    recent.push(now);
    loginAttempts.set(key, recent);
    if (loginAttempts.size > 10000) {
      for (const [k, times] of loginAttempts) {
        if (times.every((t) => now - t >= windowMs)) loginAttempts.delete(k);
      }
    }
    return false;
  }

  // Dummy hash so unknown-email logins take the same scrypt time as
  // wrong-password logins (no account enumeration by timing).
  let dummyHashPromise = null;
  function dummyHash() {
    if (!dummyHashPromise) {
      dummyHashPromise = auth.hashPassword(crypto.randomBytes(24).toString('hex'));
    }
    return dummyHashPromise;
  }

  app.post(
    '/api/auth/register',
    registerLimit,
    wrap(async (req, res) => {
      const body = req.body || {};
      const email = cleanText(body.email).toLowerCase();
      if (email.length > 254 || !EMAIL_RE.test(email)) {
        return res.status(400).json({ error: 'A valid email is required.' });
      }
      const displayName = cleanDisplayName(body.display_name || body.name);
      if (displayName.length < 2 || displayName.length > 40) {
        return res
          .status(400)
          .json({ error: 'Display name is required (2-40 characters).' });
      }
      if (!validPassword(body.password)) {
        return res
          .status(400)
          .json({ error: 'Password must be at least 8 characters.' });
      }
      if (await db.getUserByEmail(email)) {
        return res.status(409).json({
          error: 'An account with this email already exists.',
          code: 'email_taken',
        });
      }
      const displayNameKey = nameKeyOf(displayName);
      if (RESERVED_NAME_KEYS.has(displayNameKey)) {
        return res.status(400).json({
          error: 'That display name is reserved. Please choose another.',
          code: 'display_name_reserved',
        });
      }
      if (await db.getUserByDisplayNameKey(displayNameKey)) {
        return res.status(409).json({
          error: 'That display name is already taken. Please choose another.',
          code: 'display_name_taken',
        });
      }
      // Invite attribution: ?ref=CODE carried into the register
      // form as ref / invite_code. Unknown codes are ignored.
      const referredBy = await referredByFromBody(body);
      let user;
      try {
        user = await db.createUser({
          email,
          display_name: displayName,
          display_name_key: displayNameKey,
          password_hash: await auth.hashPassword(body.password),
          // Founder email account carries admin power (Endel).
          role: auth.roleForEmail(email),
          referred_by: referredBy,
        });
      } catch (err) {
        if (/unique|duplicate/i.test(String(err && err.message))) {
          return res.status(409).json({
            error: 'That email or display name is already taken.',
            code: 'already_taken',
          });
        }
        throw err;
      }
      if (referredBy) {
        await db.incrementInviteRegistrations(referredBy).catch(() => {});
      }
      const session = await startSession(user);
      res.status(201).json({ user: publicUser(user), ...session });
    })
  );

  app.post(
    '/api/auth/login',
    wrap(async (req, res) => {
      const body = req.body || {};
      const email = cleanText(body.email).toLowerCase();
      const password = typeof body.password === 'string' ? body.password : '';
      if (loginRateLimited(req, email)) {
        return res.status(429).json({
          error: 'Too many login attempts. Please wait a few minutes and try again.',
        });
      }
      const user = email ? await db.getUserByEmail(email) : null;
      const ok = await auth.verifyPassword(
        password,
        user ? user.password_hash : await dummyHash()
      );
      if (!user || !ok) {
        return res
          .status(401)
          .json({ error: 'Email or password is incorrect.' });
      }
      // Upgrade an already-registered founder-email account (and
      // keep the stored role in sync if FOUNDER_EMAIL changed).
      const wantedRole = auth.roleForEmail(user.email);
      let account = user;
      if (user.role !== wantedRole) {
        account =
          (await db.updateUser(user.id, { role: wantedRole })) || user;
      }
      const session = await startSession(account);
      return res.json({ user: publicUser(account), ...session });
    })
  );

  app.post(
    '/api/auth/logout',
    wrap(async (req, res) => {
      if (!requireAuth(req, res)) return;
      await db.deleteSession(req.sessionTokenHash);
      res.json({ ok: true });
    })
  );

  app.get(
    '/api/auth/me',
    wrap(async (req, res) => {
      if (!requireAuth(req, res)) return;
      res.json(meResponse(req.user));
    })
  );

  app.patch(
    '/api/auth/me',
    wrap(async (req, res) => {
      if (!requireAuth(req, res)) return;
      const body = req.body || {};
      const fields = {};
      if ('display_name' in body) {
        const displayName = cleanDisplayName(body.display_name);
        if (displayName.length < 2 || displayName.length > 40) {
          return res
            .status(400)
            .json({ error: 'Display name must be 2-40 characters.' });
        }
        const key = nameKeyOf(displayName);
        if (RESERVED_NAME_KEYS.has(key)) {
          return res.status(400).json({
            error: 'That display name is reserved. Please choose another.',
            code: 'display_name_reserved',
          });
        }
        const existing = await db.getUserByDisplayNameKey(key);
        if (existing && Number(existing.id) !== Number(req.user.id)) {
          return res.status(409).json({
            error: 'That display name is already taken. Please choose another.',
            code: 'display_name_taken',
          });
        }
        fields.display_name = displayName;
        fields.display_name_key = key;
      }
      for (const field of ['school_progress', 'reading_state']) {
        if (!(field in body) || body[field] === undefined) continue;
        const serialized =
          body[field] === null ? null : JSON.stringify(body[field]);
        if (serialized && serialized.length > 16000) {
          return res
            .status(400)
            .json({ error: `${field} is too large (max 16 KB of JSON).` });
        }
        fields[field] = serialized;
      }
      if ('bio' in body) fields.bio = optionalText(body.bio, 500);
      if ('public_email' in body) {
        const email = cleanText(body.public_email).toLowerCase();
        if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
          return res.status(400).json({ error: 'public_email must be a valid email.' });
        }
        fields.public_email = email || null;
      }
      if ('email_public' in body) fields.email_public = body.email_public ? 1 : 0;
      const profileSocials = {
        instagram: 'https://www.instagram.com/', facebook: 'https://www.facebook.com/',
        tiktok: 'https://www.tiktok.com/@', youtube: 'https://www.youtube.com/@',
      };
      for (const [field, base] of Object.entries(profileSocials)) {
        if (!(field in body)) continue;
        const value = cleanSocial(body[field], base);
        if (value === undefined) return res.status(400).json({ error: `${field} must be a valid URL or handle.` });
        fields[field] = value;
      }
      for (const field of ['spotify', 'amazon_music', 'website']) {
        if (!(field in body)) continue;
        const value = cleanUrl(body[field]);
        if (value === undefined) return res.status(400).json({ error: `${field} must be a valid http(s) URL.` });
        fields[field] = value;
      }
      if (!Object.keys(fields).length) {
        return res.status(400).json({ error: 'No changes provided.' });
      }
      const updated = await db.updateUser(req.user.id, fields);
      if (!updated) return res.status(404).json({ error: 'Account not found.' });
      res.json(meResponse(updated));
    })
  );

  // Everything this account has done, grouped. Private: only the
  // account's own token can read it.
  app.get(
    '/api/auth/activity',
    wrap(async (req, res) => {
      if (!requireAuth(req, res)) return;
      const userId = req.user.id;
      const [posts, reactions, prayers, portfolios, comments, community, conversations, bibleNotes] =
        await Promise.all([
          db.listPostsByUser(userId, 100),
          db.listUserReactions(userId, 200),
          db.listPrayersByUser(userId, 100),
          db.listPortfoliosByUser(userId, 100),
          db.listCommentsByUser(userId, 200),
          db.listCommunityByUser(userId, 100),
          db.listConversationsForUser(req.user, 100),
          db.listBibleNotes(userId),
        ]);
      res.json({
        user: publicUser(req.user),
        posts,
        reactions,
        prayers,
        portfolios,
        portfolio: portfolios[0] || null,
        comments,
        community_posts: community,
        bible_notes: bibleNotes,
        conversations: conversations.map((r) =>
          publicConversation(r, r.participant_details)
        ),
      });
    })
  );

  // My invite link (create-or-get) + its counts. Bearer auth.
  app.get(
    '/api/invites/me',
    wrap(async (req, res) => {
      if (!requireAuth(req, res)) return;
      res.json(publicInvite(await inviteForUser(req.user)));
    })
  );

  // A visitor opened an invite link (?ref=CODE). Public and
  // rate-limited; the answer is always the same generic ok, so
  // nobody can probe which codes exist. Only a real code counts.
  app.post(
    '/api/invites/click',
    inviteClickLimit,
    wrap(async (req, res) => {
      const body = req.body || {};
      const code = normalizeInviteCode(
        body.code || body.ref || body.invite_code || body.inviteCode
      );
      if (code) await db.incrementInviteClicks(code).catch(() => {});
      res.json({ ok: true });
    })
  );

  // Founder invite stats: totals + top inviters. Founder session
  // or x-admin-key (requireAdmin, defined with the admin routes
  // below); display names and codes only, never emails.
  app.get(
    '/api/invites/stats',
    wrap(async (req, res) => {
      if (!requireAdmin(req, res)) return;
      res.json(await db.inviteStats(20));
    })
  );

  // Password reset by email (Endel, 2026-12-19). The token is
  // 32 random bytes, stored only as a SHA-256 hash, expires in
  // 1 hour, single use (creating a new one invalidates earlier
  // links), and is NEVER returned in the response — it only
  // travels inside the emailed link
  //   SITE_URL/#reset-password?token=...
  // Email delivery needs one provider in Railway Variables
  // (RESEND_API_KEY or SMTP_HOST/SMTP_PORT/SMTP_USER/SMTP_PASS,
  // plus EMAIL_FROM; see src/mailer.js). Until one is set,
  // email_sending_configured is false and the founder reset
  // (POST /api/admin/users/:id/reset-password) is the fallback.
  const resetMailer = options.mailer || mailer;
  app.post(
    '/api/auth/password-reset/request',
    resetLimit,
    wrap(async (req, res) => {
      const body = req.body || {};
      const email = cleanText(body.email).toLowerCase();
      const language = ['en', 'fr', 'es', 'pt'].includes(body.language)
        ? body.language
        : 'en';
      const configured = resetMailer.isConfigured();
      if (configured && EMAIL_RE.test(email)) {
        const user = await db.getUserByEmail(email);
        if (user) {
          const token = auth.newToken();
          const tokenHash = auth.hashToken(token);
          await db.createPasswordResetRecord({
            token_hash: tokenHash,
            user_id: user.id,
            expires_at: new Date(Date.now() + auth.RESET_TTL_MS).toISOString(),
          });
          try {
            await resetMailer.sendPasswordResetEmail({
              to: user.email,
              displayName: user.display_name,
              resetUrl: `${siteUrl}/#reset-password?token=${encodeURIComponent(token)}`,
              language,
              expiresMinutes: Math.round(auth.RESET_TTL_MS / 60000),
            });
          } catch (err) {
            // Never log the token/link. Drop the undelivered token
            // so a retry starts clean; the reply stays generic.
            console.error('Password reset email failed:', err && err.message);
            await db.deletePasswordReset(tokenHash).catch(() => {});
          }
        }
      }
      // Always the same generic answer, account or not, so nobody
      // can probe which emails have accounts.
      res.json({
        ok: true,
        email_sending_configured: configured,
        message: configured
          ? 'If an account exists for that email, a password reset link has been sent. Please check your inbox (and spam folder). The link expires in 1 hour.'
          : 'If an account exists for that email, password reset instructions will be sent. Email sending is not configured yet, so please contact the platform founder if you cannot log in.',
      });
    })
  );

  app.post(
    '/api/auth/password-reset/confirm',
    resetLimit,
    wrap(async (req, res) => {
      const body = req.body || {};
      const token = cleanText(body.token);
      const newPassword = body.new_password || body.password;
      if (!validPassword(newPassword)) {
        return res
          .status(400)
          .json({ error: 'New password must be at least 8 characters.' });
      }
      const row = token
        ? await db.getPasswordReset(auth.hashToken(token))
        : null;
      if (
        !row ||
        row.used_at ||
        new Date(row.expires_at).getTime() <= Date.now()
      ) {
        return res.status(400).json({
          error: 'This password reset link is invalid or has expired.',
        });
      }
      await db.updateUser(row.user_id, {
        password_hash: await auth.hashPassword(newPassword),
      });
      await db.deleteUserPasswordResets(row.user_id);
      await db.deleteUserSessions(row.user_id);
      res.json({ ok: true });
    })
  );

  // ---- Health ----
  app.get('/health', (req, res) => res.json({ ok: true }));
  app.get('/api/health', (req, res) => res.json({ ok: true }));

  // ---- Community wall ----
  app.get(
    '/api/community',
    wrap(async (req, res) => {
      res.json({ posts: await db.listCommunity(100) });
    })
  );

  app.post(
    '/api/community',
    createLimit,
    honeypot(),
    wrap(async (req, res) => {
      const message = cleanText(req.body && req.body.message);
      if (message.length < 1 || message.length > 1000) {
        return res
          .status(400)
          .json({ error: 'Message is required and must be 1-1000 characters.' });
      }
      const name = req.user
        ? req.user.display_name
        : optionalText(req.body.name, 60);
      if (await guestNameBlocked(req, res, name)) return;
      const post = await db.createCommunity({
        name,
        message,
        user_id: req.user ? req.user.id : null,
      });
      res.status(201).json({ post });
    })
  );

  app.post(
    '/api/community/:id/amen',
    tapLimit,
    wrap(async (req, res) => {
      const id = Number.parseInt(req.params.id, 10);
      if (!Number.isInteger(id) || id < 1) {
        return res.status(400).json({ error: 'Invalid post id.' });
      }
      const result = await db.incrementAmen(id);
      if (!result) return res.status(404).json({ error: 'Post not found.' });
      res.json(result);
    })
  );

  // ---- Prayer requests ----
  app.get(
    '/api/prayers',
    wrap(async (req, res) => {
      res.json({ prayers: await db.listPrayers(100) });
    })
  );

  app.post(
    '/api/prayers',
    createLimit,
    honeypot(),
    wrap(async (req, res) => {
      const request = cleanText(req.body && req.body.request);
      if (request.length < 1 || request.length > 1000) {
        return res
          .status(400)
          .json({ error: 'Prayer request is required and must be 1-1000 characters.' });
      }
      const name = req.user
        ? req.user.display_name
        : optionalText(req.body.name, 60);
      if (await guestNameBlocked(req, res, name)) return;
      const prayer = await db.createPrayer({
        name,
        request,
        user_id: req.user ? req.user.id : null,
      });
      res.status(201).json({ prayer });
    })
  );

  app.post(
    '/api/prayers/:id/praying',
    tapLimit,
    wrap(async (req, res) => {
      const id = Number.parseInt(req.params.id, 10);
      if (!Number.isInteger(id) || id < 1) {
        return res.status(400).json({ error: 'Invalid prayer id.' });
      }
      const result = await db.incrementPraying(id);
      if (!result) return res.status(404).json({ error: 'Prayer request not found.' });
      res.json(result);
    })
  );

  // ---- Church directory + live services + near me (2026-12-20) ----
  const CHURCH_LANGUAGES = ['en', 'fr', 'es', 'pt', 'other'];
  // Curated live-service channels (official YouTube /live pages).
  // A channel is live on its own schedule; /live opens the current
  // or next service, /streams lists upcoming. FR/ES/PT also get
  // YouTube live-search links per language (lawful, no scraping).
  const LIVE_CHURCHES = [
    { name: 'Elevation Church', language: 'en', city: 'Charlotte, USA', handle: '@ElevationChurch' },
    { name: 'Hillsong Worship', language: 'en', city: 'Sydney, Australia', handle: '@hillsongworship' },
    { name: 'Bethel Music', language: 'en', city: 'Redding, USA', handle: '@bethelmusic' },
    { name: 'TBN', language: 'en', city: 'USA', handle: '@tbn' },
    { name: "The Potter's House", language: 'en', city: 'Dallas, USA', handle: '@tphdallas' },
    { name: 'Joel Osteen / Lakewood', language: 'en', city: 'Houston, USA', handle: '@JoelOsteen' },
    { name: 'Endel Christian', language: 'fr', city: 'Joliette, Canada', handle: '@endel_christian' },
  ].map((c) => ({
    ...c,
    live_url: `https://www.youtube.com/${c.handle}/live`,
    upcoming_url: `https://www.youtube.com/${c.handle}/streams`,
    platform: 'youtube',
  }));
  const LIVE_SEARCH = {
    en: 'church service live now', fr: 'culte en direct église',
    es: 'culto en vivo iglesia', pt: 'culto ao vivo igreja',
  };
  function churchDistanceKm(aLat, aLng, bLat, bLng) {
    const R = 6371, rad = (x) => (x * Math.PI) / 180;
    const dLat = rad(bLat - aLat), dLng = rad(bLng - aLng);
    const h = Math.sin(dLat / 2) ** 2 +
      Math.cos(rad(aLat)) * Math.cos(rad(bLat)) * Math.sin(dLng / 2) ** 2;
    return Math.round(2 * R * Math.asin(Math.sqrt(h)) * 10) / 10;
  }
  app.get('/api/churches/live', wrap(async (req, res) => {
    const language = cleanText(req.query.language).toLowerCase();
    const registered = (await db.listChurches(500))
      .filter((c) => c.live_url)
      .map((c) => ({ name: c.name, language: c.language || 'en', city: c.city,
        live_url: c.live_url, upcoming_url: c.live_url, platform: 'church', registered: true }));
    let live = [...registered, ...LIVE_CHURCHES];
    if (CHURCH_LANGUAGES.includes(language)) {
      live = live.filter((c) => c.language === language);
    }
    const searches = Object.entries(LIVE_SEARCH)
      .filter(([lang]) => !language || lang === language)
      .map(([lang, q]) => ({ language: lang, query: q,
        url: `https://www.youtube.com/results?search_query=${encodeURIComponent(q)}&sp=EgJAAQ%253D%253D` }));
    res.json({ live, searches,
      note: 'Live pages open the current or next service on the church channel schedule.' });
  }));
  app.get('/api/churches', wrap(async (req, res) => {
    let churches = await db.listChurches(500);
    const language = cleanText(req.query.language).toLowerCase();
    const city = cleanText(req.query.city).toLowerCase();
    if (CHURCH_LANGUAGES.includes(language)) {
      churches = churches.filter((c) => (c.language || 'en') === language);
    }
    if (city) {
      churches = churches.filter((c) =>
        `${c.city || ''} ${c.province || ''} ${c.country || ''}`.toLowerCase().includes(city));
    }
    const near = cleanText(req.query.near).split(',').map(Number);
    if (near.length === 2 && near.every(Number.isFinite) &&
        Math.abs(near[0]) <= 90 && Math.abs(near[1]) <= 180) {
      churches = churches.map((c) => ({
        ...c,
        distance_km: c.latitude != null && c.longitude != null
          ? churchDistanceKm(near[0], near[1], Number(c.latitude), Number(c.longitude))
          : null,
      })).sort((a, b) => (a.distance_km == null) - (b.distance_km == null) ||
        (a.distance_km || 0) - (b.distance_km || 0));
    }
    res.json({ churches });
  }));
  app.post('/api/churches/register-interest', churchLimit, honeypot('company'),
    wrap(async (req, res) => {
      const body = req.body || {};
      const churchName = optionalText(body.church_name, 160);
      const city = optionalText(body.city, 120);
      if (!churchName && !city) {
        return res.status(400).json({ error: 'Tell us a church name or your city.' });
      }
      const language = CHURCH_LANGUAGES.includes(cleanText(body.language).toLowerCase())
        ? cleanText(body.language).toLowerCase() : 'en';
      const contactEmail = optionalText(body.contact_email, 120);
      if (contactEmail && !EMAIL_RE.test(contactEmail)) {
        return res.status(400).json({ error: 'Contact email does not look valid.' });
      }
      if (founderContentBlocked(churchName, city, body.interest)) {
        return res.status(422).json({ error: 'This does not fit the platform content rule.' });
      }
      const registration = await db.createChurchRegistration({
        user_id: req.user ? req.user.id : null,
        church_id: Number.isInteger(Number(body.church_id)) && Number(body.church_id) > 0
          ? Number(body.church_id) : null,
        church_name: churchName, city, language,
        interest: optionalText(body.interest, 500) || 'I want to join / visit this church.',
        name: optionalText(body.name, 120) || (req.user ? req.user.display_name : null),
        contact_email: contactEmail,
      });
      res.status(201).json({ ok: true, registration,
        saved_to_account: Boolean(req.user) });
    }));
  app.get('/api/churches/my-registrations', wrap(async (req, res) => {
    if (!req.user) return res.status(401).json({ error: 'Log in to see your church registrations.' });
    res.json({ registrations: await db.listChurchRegistrationsByUser(req.user.id) });
  }));
  app.get('/api/founder/church-registrations', wrap(async (req, res) => {
    if (!requireFounderSession(req, res)) return;
    res.json({ registrations: await db.listChurchRegistrations(200) });
  }));
  app.post('/api/churches', churchLimit, honeypot('company'),
    wrap(async (req, res) => {
      const body = req.body || {};
      const name = cleanText(body.name);
      const city = cleanText(body.city);
      if (name.length < 1 || name.length > 120) {
        return res.status(400).json({ error: 'Church name is required (max 120 characters).' });
      }
      if (city.length < 1 || city.length > 80) {
        return res.status(400).json({ error: 'City is required (max 80 characters).' });
      }
      const contactEmail = optionalText(body.contact_email, 120);
      if (contactEmail && !EMAIL_RE.test(contactEmail)) {
        return res.status(400).json({ error: 'Contact email does not look valid.' });
      }
      let website = optionalText(body.website, 300);
      if (website && !/^https?:\/\//i.test(website)) {
        return res.status(400).json({ error: 'Website must start with http:// or https://.' });
      }
      let liveUrl = optionalText(body.live_url, 500);
      if (liveUrl && !/^https?:\/\//i.test(liveUrl)) {
        return res.status(400).json({ error: 'Live link must start with http:// or https://.' });
      }
      const language = CHURCH_LANGUAGES.includes(cleanText(body.language).toLowerCase())
        ? cleanText(body.language).toLowerCase() : 'en';
      const latitude = body.latitude === '' || body.latitude == null ? null : Number(body.latitude);
      const longitude = body.longitude === '' || body.longitude == null ? null : Number(body.longitude);
      if ((latitude != null && (!Number.isFinite(latitude) || Math.abs(latitude) > 90)) ||
          (longitude != null && (!Number.isFinite(longitude) || Math.abs(longitude) > 180))) {
        return res.status(400).json({ error: 'Location coordinates are invalid.' });
      }
      if (founderContentBlocked(name, city, body.address)) {
        return res.status(422).json({ error: 'This does not fit the platform content rule.' });
      }
      const church = await db.createChurch({
        name, city,
        province: optionalText(body.province, 80),
        country: optionalText(body.country, 80),
        address: optionalText(body.address, 200),
        service_times: optionalText(body.service_times, 200),
        contact_email: contactEmail, website, language,
        live_url: liveUrl, latitude, longitude,
      });
      res.status(201).json({ church });
    }));

  // ---- Messages: groups, teams, DMs ----
  // Logged in, identity is the account (user id + forced display
  // name). Guests keep the original display-name identity, except a
  // guest can no longer use a registered display name. Groups/teams
  // are public to read; DMs are only readable/sendable by their two
  // participants and never appear in public lists. Account DMs
  // require a participant's login token — typing the display name
  // as a guest never opens them. Legacy guest DMs (created before
  // accounts) keep guest-name access for their guest participants.
  function requireDisplayName(req, res, field = 'display_name') {
    const displayName = optionalText(req.body && req.body[field], 60);
    if (!displayName) {
      res.status(400).json({ error: 'Your display name is required (max 60 characters).' });
      return null;
    }
    return displayName;
  }

  app.get(
    '/api/conversations',
    wrap(async (req, res) => {
      const kind = cleanText(req.query.kind).toLowerCase();
      if (kind && !['group', 'team'].includes(kind)) {
        return res.status(400).json({ error: 'kind must be group or team.' });
      }
      if (kind) {
        const rows = await db.listConversations(kind, 100);
        return res.json({ conversations: rows.map((r) => publicConversation(r)) });
      }
      const [groups, teams] = await Promise.all([
        db.listConversations('group', 100),
        db.listConversations('team', 100),
      ]);
      res.json({
        groups: groups.map((r) => publicConversation(r)),
        teams: teams.map((r) => publicConversation(r)),
      });
    })
  );

  app.post(
    '/api/conversations',
    createLimit,
    honeypot(),
    wrap(async (req, res) => {
      const kind = cleanText(req.body && req.body.kind).toLowerCase();
      if (!['group', 'team'].includes(kind)) {
        return res.status(400).json({ error: 'kind must be group or team.' });
      }
      const name = cleanText(req.body.name);
      if (name.length < 2 || name.length > 80) {
        return res.status(400).json({ error: 'Name is required (2-80 characters).' });
      }
      const displayName = req.user
        ? req.user.display_name
        : requireDisplayName(req, res);
      if (!displayName) return;
      if (await guestNameBlocked(req, res, displayName)) return;
      const conversation = await db.createConversation({
        kind,
        name,
        displayName,
        nameKey: nameKeyOf(displayName),
        userId: req.user ? req.user.id : null,
      });
      res.status(201).json({ conversation: publicConversation(conversation) });
    })
  );

  // Start (or reopen) a DM. Logged in: an account DM with another
  // registered account (other_name = their display name, or
  // other_user_id). As a guest: a guest DM between two display
  // names, neither of which may belong to a registered account.
  app.post(
    '/api/conversations/dm',
    dmLimit,
    honeypot(),
    wrap(async (req, res) => {
      const body = req.body || {};
      let conversation;
      if (req.user) {
        let other = null;
        if (body.other_user_id !== undefined && body.other_user_id !== null) {
          const otherId = parseId(body.other_user_id);
          other = otherId ? await db.getUserById(otherId) : null;
          if (!other) {
            return res
              .status(404)
              .json({ error: 'No account found for that user.', code: 'other_not_registered' });
          }
        } else {
          const otherName = optionalText(body.other_name, 60);
          if (!otherName) {
            return res.status(400).json({ error: 'other_name is required (max 60 characters).' });
          }
          other = await db.getUserByDisplayNameKey(nameKeyOf(otherName));
          if (!other) {
            return res.status(404).json({
              error:
                'No registered account with that display name. Ask them to create an account to message privately.',
              code: 'other_not_registered',
            });
          }
        }
        if (Number(other.id) === Number(req.user.id)) {
          return res.status(400).json({ error: 'You cannot DM yourself.' });
        }
        conversation = await db.findOrCreateDm(
          {
            displayName: req.user.display_name,
            nameKey: req.user.display_name_key,
            userId: req.user.id,
          },
          {
            displayName: other.display_name,
            nameKey: other.display_name_key,
            userId: other.id,
          }
        );
      } else {
        const displayName = requireDisplayName(req, res);
        if (!displayName) return;
        const otherName = optionalText(body.other_name, 60);
        if (!otherName) {
          return res.status(400).json({ error: 'other_name is required (max 60 characters).' });
        }
        if (nameKeyOf(displayName) === nameKeyOf(otherName)) {
          return res.status(400).json({ error: 'You cannot DM yourself.' });
        }
        if (await guestNameBlocked(req, res, displayName)) return;
        if (await db.getUserByDisplayNameKey(nameKeyOf(otherName))) {
          return res.status(403).json({
            error:
              'That person has a registered account. Please log in or create an account to message them.',
            code: 'recipient_requires_login',
          });
        }
        conversation = await db.findOrCreateDm(
          { displayName, nameKey: nameKeyOf(displayName), userId: null },
          { displayName: otherName, nameKey: nameKeyOf(otherName), userId: null }
        );
      }
      const participantDetails = await db.listParticipants(conversation.id);
      res
        .status(201)
        .json({ conversation: publicConversation(conversation, participantDetails) });
    })
  );

  // My DMs. Logged in: account DMs (plus legacy guest DMs under my
  // display name). As a guest: only legacy guest DMs for ?name= —
  // account DMs are never listed by typing a display name.
  app.get(
    '/api/conversations/dm',
    wrap(async (req, res) => {
      if (req.user) {
        const rows = await db.listDmsForUser(req.user, 100);
        return res.json({
          conversations: rows.map((r) =>
            publicConversation(r, r.participant_details)
          ),
        });
      }
      const name = optionalText(req.query.name, 60);
      if (!name) return res.status(400).json({ error: 'name query parameter is required.' });
      const rows = await db.listDmsFor(nameKeyOf(name), 100);
      res.json({
        conversations: rows.map((r) =>
          publicConversation(r, r.participant_details)
        ),
      });
    })
  );

  // DM access: a participant's account token, or — for legacy guest
  // DMs only — the guest participant's display name. An account
  // participant row (user_id set) never matches a typed name.
  async function dmAccessAllowed(req, conversationId, guestName) {
    const participants = await db.listParticipantRows(conversationId);
    if (req.user) {
      return participants.some(
        (p) =>
          Number(p.user_id) === Number(req.user.id) ||
          (!p.user_id && p.name_key === req.user.display_name_key)
      );
    }
    if (!guestName) return false;
    const key = nameKeyOf(guestName);
    return participants.some((p) => !p.user_id && p.name_key === key);
  }

  app.post(
    '/api/conversations/:id/join',
    dmLimit,
    honeypot(),
    wrap(async (req, res) => {
      const id = parseId(req.params.id);
      if (!id) return res.status(400).json({ error: 'Invalid conversation id.' });
      const conversation = await db.getConversation(id);
      if (!conversation) return res.status(404).json({ error: 'Conversation not found.' });
      if (conversation.kind === 'dm') {
        return res.status(403).json({ error: 'Direct messages are private.' });
      }
      const displayName = req.user
        ? req.user.display_name
        : requireDisplayName(req, res);
      if (!displayName) return;
      if (await guestNameBlocked(req, res, displayName)) return;
      const joined = await db.joinConversation(id, {
        displayName,
        nameKey: nameKeyOf(displayName),
        userId: req.user ? req.user.id : null,
      });
      res.json({ conversation: publicConversation(joined) });
    })
  );

  app.get(
    '/api/conversations/:id/messages',
    wrap(async (req, res) => {
      const id = parseId(req.params.id);
      if (!id) return res.status(400).json({ error: 'Invalid conversation id.' });
      const conversation = await db.getConversation(id);
      if (!conversation) return res.status(404).json({ error: 'Conversation not found.' });
      if (conversation.kind === 'dm') {
        const name = optionalText(req.query.name, 60);
        if (!(await dmAccessAllowed(req, id, name))) {
          return res.status(403).json({ error: 'Direct messages are private.' });
        }
      }
      const participantDetails = await db.listParticipants(id);
      res.json({
        conversation: publicConversation(conversation, participantDetails),
        messages: await db.listMessages(id, 200),
      });
    })
  );

  app.post(
    '/api/conversations/:id/messages',
    messageLimit,
    honeypot(),
    wrap(async (req, res) => {
      const id = parseId(req.params.id);
      if (!id) return res.status(400).json({ error: 'Invalid conversation id.' });
      const conversation = await db.getConversation(id);
      if (!conversation) return res.status(404).json({ error: 'Conversation not found.' });
      const displayName = req.user
        ? req.user.display_name
        : optionalText(req.body && (req.body.display_name || req.body.sender_name), 60);
      if (!displayName) {
        return res.status(400).json({ error: 'Your display name is required (max 60 characters).' });
      }
      const text = cleanText(req.body.text || req.body.message);
      if (text.length < 1 || text.length > 2000) {
        return res.status(400).json({ error: 'Message is required (1-2000 characters).' });
      }
      if (conversation.kind === 'dm') {
        if (!(await dmAccessAllowed(req, id, displayName))) {
          return res.status(403).json({ error: 'Direct messages are private.' });
        }
      } else {
        if (await guestNameBlocked(req, res, displayName)) return;
        // Sending to a group/team joins it.
        await db.joinConversation(id, {
          displayName,
          nameKey: nameKeyOf(displayName),
          userId: req.user ? req.user.id : null,
        });
      }
      const message = await db.createMessage(
        id,
        displayName,
        text,
        req.user ? req.user.id : null
      );
      res.status(201).json({ message });
    })
  );

  // ---- Publishing: posts with words, picture, reel/video link ----
  app.get(
    '/api/posts',
    wrap(async (req, res) => {
      const mediaOnly = ['1', 'true'].includes(cleanText(req.query.media).toLowerCase());
      const category = cleanText(req.query.category).toLowerCase() || null;
      // Library sections: canonical categories plus aliases
      // (music, videos, books, singular forms) — see
      // discovery.resolveCategoryFilter for the mapping.
      const filter = category ? discovery.resolveCategoryFilter(category) : null;
      if (category && !filter) {
        return res.status(400).json({
          error: `category must be one of: ${discovery.LIBRARY_CATEGORIES.join(', ')}.`,
        });
      }
      const destination = ['feed','community','media'].includes(cleanText(req.query.destination).toLowerCase())
        ? cleanText(req.query.destination).toLowerCase() : null;
      res.json({
        posts: await db.listPosts(100, mediaOnly, filter, destination),
        category,
        categories: discovery.LIBRARY_CATEGORIES,
      });
    })
  );

  // Curated Christian books: Endel's book first, then public-domain
  // classics whose featured order rotates every 10 minutes.
  app.get(
    '/api/books',
    wrap(async (req, res) => {
      const category = cleanText(req.query.category).toLowerCase() || null;
      const filter = category ? discovery.resolveCategoryFilter(category) : null;
      if (category && !filter) {
        return res.status(400).json({
          error: `category must be one of: ${discovery.LIBRARY_CATEGORIES.join(', ')}.`,
        });
      }
      // ?category=books is the whole shelf; aliases filter by their
      // stored categories (music -> worship books, videos -> all
      // canonical-category books).
      const bookCategories =
        !filter || filter.name === 'books' || filter.name === 'book'
          ? null
          : filter.categories;
      res.json({
        books: books.listBooks({ categories: bookCategories }),
        categories: discovery.LIBRARY_CATEGORIES,
        rotation_minutes: books.rotationMinutes(),
        rotation_hours: books.rotationMinutes() / 60,
        rotation_bucket: books.rotationBucket(),
      });
    })
  );

  // ---- Search + guided assistant (Endel, 2026-12-16; broadened
  // 2026-12-19): search encounters anything like Google — platform
  // content plus lawful public web sources (Wikipedia, DuckDuckGo
  // Instant Answers, Open Library, Bible API, trusted YouTube RSS,
  // Spotify seeds, books catalog). ONLY sexual/explicit, political
  // and violent content is blocked. Blog posts and daily verses are
  // frontend static content; the frontend searches those locally
  // and merges them with these groups.
  app.get(
    '/api/search/suggest',
    searchLimit,
    wrap(async (req, res) => {
      const q = cleanText(req.query.q);
      if (q.length < 2 || q.length > 120) return res.json({ suggestions: [] });
      const suggestions = await assistant.searchSuggestions(q, options.fetchImpl || fetch);
      res.json({ query: q, suggestions });
    })
  );

  app.get(
    '/api/search',
    searchLimit,
    wrap(async (req, res) => {
      const q = cleanText(req.query.q);
      if (q.length < 2 || q.length > 120) {
        return res
          .status(400)
          .json({ error: 'q is required (2-120 characters).' });
      }
      let limit = Number.parseInt(req.query.limit, 10);
      if (!Number.isInteger(limit) || limit < 1) limit = 20;
      limit = Math.min(limit, 50);
      let language = cleanText(req.query.language).toLowerCase().slice(0, 2);
      if (!assistant.LANGUAGES.includes(language)) language = assistant.detectLanguage(q);
      const empty = {
        web: [], videos: [], music: [], books: [], verses: [],
        posts: [], portfolios: [], churches: [], prayers: [], community: [],
      };
      if (assistant.isSearchBlockedText(q)) {
        return res.json({
          blocked: true,
          query: q,
          total: 0,
          message: assistant.SEARCH_REFUSAL[language],
          instant: null,
          results: empty,
          suggestions: assistant.suggestions(language),
        });
      }
      const { results, total, instant, suggestions } = await assistant.searchEverything(db, q, {
        language, limit, fetchImpl: options.fetchImpl || fetch,
      });
      res.json({
        blocked: false,
        query: q,
        language,
        total,
        instant,
        results,
        suggestions,
        note: 'Blog posts and daily verses are frontend static content; search those locally and merge with these groups.',
      });
    })
  );

  // Honest guided assistant (intent + curated KJV verses + lawful
  // finding from trusted YouTube RSS, books, discovery posts and
  // Spotify seeds). Not ChatGPT; structured for a future AI key
  // (ASSISTANT_AI_API_KEY) in assistant.js. No honeypot: nothing is
  // stored, and the rate limit above guards abuse.
  app.post(
    '/api/assistant',
    assistantLimit,
    wrap(async (req, res) => {
      const body = req.body || {};
      const question = cleanText(body.question);
      if (question.length < 2 || question.length > 500) {
        return res
          .status(400)
          .json({ error: 'question is required (2-500 characters).' });
      }
      let language = null;
      if (body.language !== undefined && body.language !== null && body.language !== '') {
        language = cleanText(body.language).toLowerCase().slice(0, 2);
        if (!assistant.LANGUAGES.includes(language)) {
          return res
            .status(400)
            .json({ error: 'language must be one of: en, fr, es, pt.' });
        }
      }
      // Faith Chat conversation context: [{ role, text }], used
      // lightly for follow-ups ("tell me more"). Stateless unless a
      // name is given, in which case the exchange is stored
      // privately (faith_chat_messages, never listed/mirrored).
      let history = [];
      if (body.history !== undefined && body.history !== null) {
        if (!Array.isArray(body.history) || body.history.length > 20) {
          return res
            .status(400)
            .json({ error: 'history must be an array of up to 20 { role, text } messages.' });
        }
        for (const entry of body.history) {
          const role = cleanText(entry && entry.role).toLowerCase();
          const text = cleanText(entry && entry.text);
          if (!['user', 'assistant'].includes(role) || text.length < 1 || text.length > 1000) {
            return res
              .status(400)
              .json({ error: 'history entries must be { role: user|assistant, text: 1-1000 characters }.' });
          }
          history.push({ role, text });
        }
      }
      // Logged in, Faith Chat history is stored under the account.
      // A guest typing a registered display name gets an answer but
      // nothing is stored under that account's name.
      let name = req.user ? req.user.display_name : optionalText(body.name, 60);
      if (
        !req.user &&
        name &&
        (await db.getUserByDisplayNameKey(nameKeyOf(name)))
      ) {
        name = null;
      }
      const answer = await assistant.answerQuestion(db, {
        question,
        language,
        history,
        name,
        user_id: req.user ? req.user.id : null,
        fetchImpl: options.fetchImpl || fetch,
      });
      res.json(answer);
    })
  );

  app.post(
    '/api/posts',
    publishLimit,
    honeypot(),
    wrap(async (req, res) => {
      const body = req.body || {};
      const text = optionalText(body.text || body.message, 2000);
      const imageUrl = cleanUrl(body.image_url);
      if (imageUrl === undefined) {
        return res.status(400).json({ error: 'image_url must be a valid http(s) URL.' });
      }
      const imageData = cleanImageData(body.image_data);
      if (imageData === undefined) {
        return res.status(400).json({
          error: 'image_data must be a jpeg/png/webp/gif data URI under about 400 KB. Prefer image_url for larger pictures.',
        });
      }
      const mediaUrl = cleanUrl(body.media_url || body.video_url);
      if (mediaUrl === undefined) {
        return res.status(400).json({ error: 'media_url must be a valid http(s) URL.' });
      }
      if (!text && !imageUrl && !imageData && !mediaUrl) {
        return res.status(400).json({
          error: 'Share at least one of: text, image_url/image_data, media_url (reel/video link).',
        });
      }
      const requestedCategory = discovery.normalizeStoredCategory(body.category);
      if (requestedCategory === undefined) {
        return res.status(400).json({
          error: `category must be one of: ${discovery.LIBRARY_CATEGORIES.join(', ')}.`,
        });
      }
      // Standing content rule (Endel, 2026-12-16): shared media must
      // not carry violence/political or sexual/explicit content.
      // Text-only testimony wording is not filtered here.
      if ((mediaUrl || imageUrl) && discovery.isBlockedContent({ title: `${text || ''} ${mediaUrl || ''} ${imageUrl || ''}` })) {
        return res.status(422).json({
          error: 'This media does not fit the platform: no violence, political, sexual or explicit content; Jesus exalted, hope, faith and love of God.',
        });
      }
      const mediaPlatform = detectMediaPlatform(mediaUrl);
      const authorName = req.user
        ? req.user.display_name
        : optionalText(body.author_name || body.name, 60);
      if (await guestNameBlocked(req, res, authorName)) return;
      const post = await db.createPost({
        author_name: authorName,
        user_id: req.user ? req.user.id : null,
        text,
        image_url: imageUrl,
        image_data: imageData,
        media_url: mediaUrl,
        media_platform: mediaPlatform,
        category:
          requestedCategory ||
          discovery.classifyCategory({ title: text, platform: mediaPlatform }),
      });
      res.status(201).json({ post });
    })
  );

  app.get(
    '/api/posts/:id/image',
    wrap(async (req, res) => {
      const id = parseId(req.params.id);
      if (!id) return res.status(400).json({ error: 'Invalid post id.' });
      const data = await db.getPostImage(id);
      if (!data) return res.status(404).json({ error: 'No uploaded image for this post.' });
      const match = /^data:(image\/(?:jpeg|png|webp|gif));base64,(.+)$/.exec(data);
      if (!match) return res.status(404).json({ error: 'No uploaded image for this post.' });
      res.set({
        'Content-Type': match[1],
        'Cache-Control': 'public, max-age=86400',
      });
      res.send(Buffer.from(match[2], 'base64'));
    })
  );

  // ---- Member Christian portfolios ----
  // Honeypot is "company": "website" is the member's real site URL here.
  app.get(
    '/api/portfolios',
    wrap(async (req, res) => {
      res.json({ portfolios: await db.listPortfolios(200) });
    })
  );

  app.post(
    '/api/portfolios',
    publishLimit,
    honeypot('company'),
    wrap(async (req, res) => {
      const body = req.body || {};
      const name = req.user ? req.user.display_name : cleanText(body.name);
      if (name.length < 1 || name.length > 80) {
        return res.status(400).json({ error: 'Name is required (max 80 characters).' });
      }
      if (await guestNameBlocked(req, res, name)) return;
      const pictureUrl = cleanUrl(body.picture_url);
      if (pictureUrl === undefined) {
        return res.status(400).json({ error: 'picture_url must be a valid http(s) URL.' });
      }
      const pictureData = cleanImageData(body.picture_data);
      if (pictureData === undefined) {
        return res.status(400).json({
          error: 'picture_data must be a jpeg/png/webp/gif data URI under about 400 KB. Prefer picture_url.',
        });
      }
      const socials = {
        instagram: cleanSocial(body.instagram, 'https://www.instagram.com/'),
        facebook: cleanSocial(body.facebook, 'https://www.facebook.com/'),
        tiktok: cleanSocial(body.tiktok, 'https://www.tiktok.com/@'),
        youtube: cleanSocial(body.youtube, 'https://www.youtube.com/@'),
      };
      for (const [field, value] of Object.entries(socials)) {
        if (value === undefined) {
          return res.status(400).json({ error: `${field} must be a valid URL or handle.` });
        }
      }
      const website = cleanUrl(body.website);
      if (website === undefined) {
        return res.status(400).json({ error: 'website must be a valid http(s) URL.' });
      }
      const blog = cleanUrl(body.blog);
      if (blog === undefined) {
        return res.status(400).json({ error: 'blog must be a valid http(s) URL.' });
      }
      let featured = [];
      if (body.featured_links !== undefined) {
        if (!Array.isArray(body.featured_links) || body.featured_links.length > 3) {
          return res.status(400).json({ error: 'featured_links must be an array of up to 3 URLs.' });
        }
        for (const link of body.featured_links) {
          const cleaned = cleanUrl(link);
          if (!cleaned) {
            return res.status(400).json({ error: 'featured_links must be valid http(s) URLs.' });
          }
          featured.push({ url: cleaned, platform: detectMediaPlatform(cleaned) });
        }
      }
      const portfolio = await db.createPortfolio({
        name,
        user_id: req.user ? req.user.id : null,
        bio: optionalText(body.bio, 1000),
        picture_url: pictureUrl,
        picture_data: pictureData,
        ...socials,
        website,
        blog,
        featured_links: featured,
      });
      res.status(201).json({ portfolio });
    })
  );

  app.get(
    '/api/portfolios/:id/picture',
    wrap(async (req, res) => {
      const id = parseId(req.params.id);
      if (!id) return res.status(400).json({ error: 'Invalid portfolio id.' });
      const data = await db.getPortfolioPicture(id);
      const match = data && /^data:(image\/(?:jpeg|png|webp|gif));base64,(.+)$/.exec(data);
      if (!match) return res.status(404).json({ error: 'No uploaded picture for this portfolio.' });
      res.set({
        'Content-Type': match[1],
        'Cache-Control': 'public, max-age=86400',
      });
      res.send(Buffer.from(match[2], 'base64'));
    })
  );

  // ---- Reactions (Like / Amen / Save) and comments, keyed by post_key ----
  // post_key examples: "verse-2026-12-16", "blog-5", "post-12".
  app.get(
    '/api/reactions',
    wrap(async (req, res) => {
      const keys = cleanText(req.query.keys)
        .split(',')
        .map((k) => k.trim())
        .filter(Boolean)
        .slice(0, 100);
      if (!keys.length || keys.some((k) => !POST_KEY_RE.test(k))) {
        return res.status(400).json({ error: 'keys must be a comma-separated list of post keys.' });
      }
      const reactions = await db.getReactions(keys);
      if (req.user) {
        const mine = await db.getUserReactionsForKeys(req.user.id, keys);
        for (const key of keys) reactions[key].mine = mine[key];
      }
      res.json({ reactions });
    })
  );

  app.post(
    '/api/reactions',
    tapLimit,
    wrap(async (req, res) => {
      const body = req.body || {};
      const postKey = cleanText(body.post_key);
      const kind = cleanText(body.kind).toLowerCase();
      const action = cleanText(body.action || 'add').toLowerCase();
      if (!POST_KEY_RE.test(postKey)) {
        return res.status(400).json({ error: 'Invalid post_key.' });
      }
      if (!['like', 'amen', 'save'].includes(kind)) {
        return res.status(400).json({ error: 'kind must be like, amen or save.' });
      }
      if (!['add', 'remove'].includes(action)) {
        return res.status(400).json({ error: 'action must be add or remove.' });
      }
      const count = await db.adjustReaction(
        postKey,
        kind,
        action === 'add' ? 1 : -1,
        req.user ? req.user.id : null
      );
      res.json({
        post_key: postKey,
        kind,
        count,
        ...(req.user ? { user_reacted: action === 'add' } : {}),
      });
    })
  );

  app.get(
    '/api/comments',
    wrap(async (req, res) => {
      const postKey = cleanText(req.query.post_key);
      if (!POST_KEY_RE.test(postKey)) {
        return res.status(400).json({ error: 'Invalid post_key.' });
      }
      res.json({ comments: await db.listComments(postKey, 200) });
    })
  );

  app.post(
    '/api/comments',
    publishLimit,
    honeypot(),
    wrap(async (req, res) => {
      const body = req.body || {};
      const postKey = cleanText(body.post_key);
      if (!POST_KEY_RE.test(postKey)) {
        return res.status(400).json({ error: 'Invalid post_key.' });
      }
      const text = cleanText(body.text || body.message);
      if (text.length < 1 || text.length > 1000) {
        return res.status(400).json({ error: 'Comment is required (1-1000 characters).' });
      }
      const authorName = req.user
        ? req.user.display_name
        : optionalText(body.author_name || body.name, 60);
      if (await guestNameBlocked(req, res, authorName)) return;
      const comment = await db.createComment({
        post_key: postKey,
        author_name: authorName,
        user_id: req.user ? req.user.id : null,
        text,
      });
      res.status(201).json({ comment });
    })
  );

  // ---- Donations (Stripe Checkout, hosted) ----
  app.post(
    '/api/donations/checkout',
    checkoutLimit,
    honeypot(),
    wrap(async (req, res) => {
      const stripeClient = getStripe();
      if (!stripeClient) {
        return res.status(503).json({ error: 'Donations are not configured yet.' });
      }
      const body = req.body || {};
      const tier = cleanText(body.tier).toLowerCase();
      const email =
        optionalText(body.email, 120) || (req.user ? req.user.email : null);
      if (email && !EMAIL_RE.test(email)) {
        return res.status(400).json({ error: 'Email does not look valid.' });
      }

      let mode;
      let lineItem;
      if (tier === 'onetime') {
        const amount = Number(body.amount);
        if (!Number.isFinite(amount) || amount < 1 || amount > 100000) {
          return res
            .status(400)
            .json({ error: 'One-time amount must be between $1 and $100,000.' });
        }
        mode = 'payment';
        lineItem = {
          quantity: 1,
          price_data: {
            currency: 'usd',
            unit_amount: Math.round(amount * 100),
            product_data: { name: 'JESUS Ministry — One-Time Gift' },
          },
        };
      } else if (TIERS[tier]) {
        mode = 'subscription';
        lineItem = {
          quantity: 1,
          price_data: {
            currency: 'usd',
            unit_amount: TIERS[tier].amountCents,
            recurring: { interval: 'month' },
            product_data: { name: `JESUS Ministry — ${TIERS[tier].label} Monthly Partner` },
          },
        };
      } else {
        return res.status(400).json({
          error: 'Tier must be one of: bronze, gold, platinum, diamond, premium, onetime.',
        });
      }

      const session = await stripeClient.checkout.sessions.create({
        mode,
        line_items: [lineItem],
        success_url: `${siteUrl}/#give`,
        cancel_url: `${siteUrl}/#give`,
        metadata: { tier, ...(req.user ? { user_id: String(req.user.id) } : {}) },
        ...(mode === 'subscription'
          ? { subscription_data: { metadata: { tier } } }
          : {}),
        ...(email ? { customer_email: email } : {}),
      });
      res.json({ url: session.url });
    })
  );


  // ---- Support requests (Give and Receive; private) ----
  app.post(
    '/api/support-requests',
    createLimit,
    honeypot(),
    wrap(async (req, res) => {
      const body = req.body || {};
      const name = req.user ? req.user.display_name : cleanText(body.name);
      const contact =
        cleanText(body.contact) || (req.user ? req.user.email : '');
      if (name.length < 1 || name.length > 80) {
        return res.status(400).json({ error: 'Name is required (max 80 characters).' });
      }
      if (contact.length < 3 || contact.length > 160) {
        return res.status(400).json({ error: 'Contact is required so we can reach you.' });
      }
      const need = optionalText(body.need, 200);
      const message = optionalText(body.message, 2000);
      const created = await db.createSupportRequest({
        name,
        contact,
        need,
        message,
        user_id: req.user ? req.user.id : null,
      });
      res.status(201).json({ ok: true, id: created.id, created_at: created.created_at });
    })
  );


  // ---- Discovery engine (Christian content from trusted sources) ----
  // Seed the sources registry (idempotent) whenever the app boots.
  db.seedDiscoverySources(discovery.SEED_SOURCES).catch(() => {});

  // Admin power, two ways (Endel, 2026-12-16):
  //  1. Logged in as the founder account (role founder, the
  //     FOUNDER_EMAIL account) — Bearer session, no key entry.
  //  2. The private x-admin-key matching ADMIN_KEY (backup).
  // A logged-in non-founder gets 403; a wrong key gets 401; with
  // neither founder session nor ADMIN_KEY configured, 503.
  function requireAdmin(req, res) {
    if (auth.isFounderUser(req.user)) return true;
    const adminKey = process.env.ADMIN_KEY;
    const provided = req.headers['x-admin-key'];
    if (provided && adminKey && timingSafeEqual(provided, adminKey)) {
      return true;
    }
    if (req.user) {
      res.status(403).json({
        error: 'Founder access required.',
        code: 'founder_required',
      });
      return false;
    }
    if (provided) {
      res.status(401).json({ error: 'Unauthorized.' });
      return false;
    }
    if (!adminKey) {
      res.status(503).json({
        error: 'Admin access is not configured. Log in as the founder account, or set ADMIN_KEY in Railway; the automatic discovery interval still runs.',
      });
      return false;
    }
    res.status(401).json({ error: 'Unauthorized.' });
    return false;
  }

  app.get(
    '/api/discovery/sources',
    wrap(async (req, res) => {
      const schedule = discovery.discoverySchedule();
      res.json({
        sources: await db.listDiscoverySources(),
        schedule: {
          feed_hours: schedule.feedHours,
          media_minutes: schedule.mediaMinutes,
          media_hours: Math.round(schedule.mediaHours * 10000) / 10000,
          feed_cap_total: discovery.RUN_MODES.feed.capTotal,
          media_cap_total: discovery.RUN_MODES.media.capTotal,
          media_cap_per_source: discovery.RUN_MODES.media.capPerSource,
          media_source_window: discovery.MEDIA_SOURCE_WINDOW,
          spotify_per_media_run: discovery.RUN_MODES.media.spotifyPerRun,
          spotify_per_feed_run: discovery.RUN_MODES.feed.spotifyPerRun,
        },
        spotify_pool: discovery.SPOTIFY_POOL.map((item) => ({
          type: item.type, id: item.id, title: item.title,
          author_name: item.author_name, category: item.category,
          url: discovery.spotifyPoolUrl(item),
          embed_url: discovery.spotifyEmbedUrl(item),
        })),
        categories: discovery.LIBRARY_CATEGORIES,
      });
    })
  );

  app.post(
    '/api/discovery/sources',
    wrap(async (req, res) => {
      if (!requireAdmin(req, res)) return;
      const body = req.body || {};
      const platform = cleanText(body.platform).toLowerCase();
      const handle = cleanText(body.handle);
      if (!['youtube', 'instagram', 'facebook', 'tiktok', 'spotify', 'amazon-music'].includes(platform) || !handle || handle.length > 80) {
        return res.status(400).json({ error: 'platform (youtube|instagram|facebook|tiktok|spotify|amazon-music) and handle are required.' });
      }
      const sourceCategory = discovery.normalizeStoredCategory(body.category);
      if (sourceCategory === undefined) {
        return res.status(400).json({
          error: `category must be one of: ${discovery.LIBRARY_CATEGORIES.join(', ')}.`,
        });
      }
      const url = body.url ? cleanUrl(body.url) : null;
      if (url === undefined) return res.status(400).json({ error: 'url must be a valid http(s) URL.' });
      const trust = ['owner', 'trusted', 'curated'].includes(cleanText(body.trust).toLowerCase())
        ? cleanText(body.trust).toLowerCase() : 'curated';
      const source = await db.upsertDiscoverySource({
        platform,
        handle,
        name: optionalText(body.name, 80),
        external_id: optionalText(body.external_id, 80),
        url,
        trust,
        category: sourceCategory,
        enabled: body.enabled !== false,
      });
      res.status(201).json({ source });
    })
  );

  let discoveryRunning = false;
  app.post(
    '/api/discovery/run',
    wrap(async (req, res) => {
      if (!requireAdmin(req, res)) return;
      if (discoveryRunning) {
        return res.status(409).json({ error: 'A discovery run is already in progress.' });
      }
      const mode = cleanText((req.body || {}).mode).toLowerCase() || 'media';
      if (!discovery.RUN_MODES[mode]) {
        return res.status(400).json({ error: 'mode must be feed or media.' });
      }
      discoveryRunning = true;
      try {
        const summary = await discovery.runDiscovery(db, { mode });
        if (summary.already_running) {
          return res.status(409).json({ error: 'A discovery run is already in progress.' });
        }
        res.json({ ok: true, ...summary });
      } finally {
        discoveryRunning = false;
      }
    })
  );

  // Curated intake: add an approved Instagram/Facebook/TikTok/YouTube link.
  // Validated via official oEmbed where available, deduped, then shared as
  // a platform post with its video/image displayed by the frontend embeds.
  app.post(
    '/api/discovery/queue',
    wrap(async (req, res) => {
      if (!requireAdmin(req, res)) return;
      const body = req.body || {};
      const link = discovery.detectSocialLink(cleanText(body.url));
      if (!link) {
        return res.status(400).json({
          error: 'url must be an Instagram, Facebook, TikTok, YouTube, Spotify or Amazon Music link.',
        });
      }
      const requestedCategory = discovery.normalizeStoredCategory(body.category);
      if (requestedCategory === undefined) {
        return res.status(400).json({
          error: `category must be one of: ${discovery.LIBRARY_CATEGORIES.join(', ')}.`,
        });
      }
      if (await db.findDiscoveryItem(link.platform, link.external_id)) {
        return res.status(409).json({ error: 'This content is already shared on the platform.' });
      }
      const validated = await discovery.validateSocialLink(link);
      if (!validated.ok) {
        return res.status(422).json({ error: validated.error || 'The platform could not validate this link.' });
      }
      const title = optionalText(body.text, 500) || validated.title || null;
      const authorName = optionalText(body.author_name, 60) || validated.author_name || null;
      // Standing content rule (Endel, 2026-12-16): no violence or
      // political content, even via the curated queue; content must
      // carry a positive Christian signal when a title is known.
      if (discovery.isBlockedContent({ title, author_name: authorName })) {
        return res.status(422).json({
          error: 'This content does not fit the platform: no violence or political content; Jesus exalted, hope, faith and love of God.',
        });
      }
      const category =
        requestedCategory ||
        discovery.classifyCategory({
          title,
          author_name: authorName,
          platform: link.platform,
          // Spotify shows/episodes are podcasts; other Spotify audio
          // defaults to worship unless keywords say otherwise.
          defaultCategory:
            link.platform === 'spotify' &&
            (link.spotify_type === 'show' || link.spotify_type === 'episode')
              ? 'podcast'
              : null,
        });
      const post = await db.createDiscoveryPost({
        platform: link.platform,
        external_id: link.external_id,
        url: link.url,
        title,
        author_name: authorName,
        image_url: validated.thumbnail || null,
        source_id: null,
        category,
      });
      res.status(201).json({
        post,
        validation: validated.validation,
        category,
        embed_url: link.embed_url || validated.embed_url || null,
      });
    })
  );


  // ---- Founder Studio builder power (Endel, 2026-12-19) ----
  // Founder LOGIN session only (no founder button, no key unlock):
  // publish anything good to Feed/Community/Media, blog/verse/
  // announcement, pin/featured, page texts, churches/portfolios.
  function requireFounderSession(req, res) {
    if (auth.isFounderUser(req.user)) return true;
    if (req.user) {
      res.status(403).json({ error: 'Founder access required.', code: 'founder_required' });
    } else {
      res.status(401).json({ error: 'Log in as the founder account.', code: 'founder_login_required' });
    }
    return false;
  }
  const FOUNDER_KINDS = ['post', 'blog', 'verse', 'announcement'];
  const FOUNDER_DESTINATIONS = ['feed', 'community', 'media'];
  function cleanDestinations(value, fallback) {
    if (value === undefined) return fallback;
    if (!Array.isArray(value)) return undefined;
    const out = [...new Set(value.map((v) => cleanText(v).toLowerCase())
      .filter((v) => FOUNDER_DESTINATIONS.includes(v)))];
    return out.length ? out : undefined;
  }
  function founderContentBlocked(...parts) {
    return discovery.isBlockedContent({ title: parts.filter(Boolean).join(' ') });
  }
  const SETTING_KEYS = {
    welcome: 300, about_mission: 2000, announcement: 500,
    section_titles: 4000, design: 1000, algorithm: 6000,
    custom_pages: 12000, custom_media_categories: 2000,
  };
  app.get('/api/settings', wrap(async (req, res) => {
    res.json({ settings: await db.getSettings() });
  }));
  app.put('/api/founder/settings', wrap(async (req, res) => {
    if (!requireFounderSession(req, res)) return;
    const body = req.body || {};
    const entries = Object.entries(body).filter(([k]) => k in SETTING_KEYS);
    if (!entries.length) return res.status(400).json({ error: 'No editable settings provided.' });
    for (const [key, raw] of entries) {
      let value;
      if (key === 'design' || key === 'algorithm') {
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
          return res.status(400).json({ error: `${key} must be an object.` });
        }
        const current = (await db.getSettings())[key] || {};
        value = { ...current };
        if (key === 'design') {
          if ('accent' in raw) {
            if (!['red', 'blue', 'purple', 'green'].includes(raw.accent)) return res.status(400).json({ error: 'accent must be red, blue, purple or green.' });
            value.accent = raw.accent;
          }
          if ('default_theme' in raw) {
            if (!['light', 'dark'].includes(raw.default_theme)) return res.status(400).json({ error: 'default_theme must be light or dark.' });
            value.default_theme = raw.default_theme;
          }
          if ('icon_size' in raw) {
            if (!['small', 'normal', 'large'].includes(raw.icon_size)) return res.status(400).json({ error: 'icon_size must be small, normal or large.' });
            value.icon_size = raw.icon_size;
          }
          if ('feed_density' in raw) {
            if (!['compact', 'comfortable'].includes(raw.feed_density)) return res.status(400).json({ error: 'feed_density must be compact or comfortable.' });
            value.feed_density = raw.feed_density;
          }
          if ('font_scale' in raw) {
            if (!['small', 'normal', 'large'].includes(raw.font_scale)) return res.status(400).json({ error: 'font_scale must be small, normal or large.' });
            value.font_scale = raw.font_scale;
          }
          if ('corner_style' in raw) {
            if (!['rounded', 'square'].includes(raw.corner_style)) return res.status(400).json({ error: 'corner_style must be rounded or square.' });
            value.corner_style = raw.corner_style;
          }
        } else {
          for (const field of ['feed_minutes', 'media_minutes']) {
            if (field in raw) {
              const n = Number(raw[field]);
              if (!Number.isFinite(n) || n < 2 || n > 1440) return res.status(400).json({ error: `${field} must be 2..1440.` });
              value[field] = Math.round(n);
            }
          }
          if ('spotify_enabled' in raw) {
            if (typeof raw.spotify_enabled !== 'boolean') return res.status(400).json({ error: 'spotify_enabled must be true or false.' });
            value.spotify_enabled = raw.spotify_enabled;
          }
          if ('disabled_categories' in raw) {
            if (!Array.isArray(raw.disabled_categories)) return res.status(400).json({ error: 'disabled_categories must be an array.' });
            value.disabled_categories = raw.disabled_categories
              .map((c) => discovery.normalizeStoredCategory(c)).filter(Boolean);
          }
          if ('taste' in raw) {
            if (!raw.taste || typeof raw.taste !== 'object' || Array.isArray(raw.taste)) {
              return res.status(400).json({ error: 'algorithm.taste must be an object.' });
            }
            value.taste = discovery.normalizeTasteSettings({
              ...(value.taste || {}), ...raw.taste,
            });
          }
          if (JSON.stringify(value).length > SETTING_KEYS.algorithm) {
            return res.status(400).json({ error: 'algorithm settings are too long.' });
          }
        }
      } else if (key === 'custom_pages' || key === 'custom_media_categories') {
        if (!Array.isArray(raw)) return res.status(400).json({ error: `${key} must be an array.` });
        value = raw.slice(0, 40);
        if (JSON.stringify(value).length > SETTING_KEYS[key]) {
          return res.status(400).json({ error: `${key} is too long.` });
        }
      } else if (key === 'section_titles') {
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
          return res.status(400).json({ error: 'section_titles must be an object.' });
        }
        value = {};
        for (const [section, title] of Object.entries(raw).slice(0, 30)) {
          const cleanSection = cleanText(section).toLowerCase().replace(/[^a-z0-9-]/g, '').slice(0, 40);
          const cleanTitle = optionalText(title, 80);
          if (cleanSection && cleanTitle) value[cleanSection] = cleanTitle;
        }
        if (JSON.stringify(value).length > SETTING_KEYS[key]) {
          return res.status(400).json({ error: 'section_titles is too long.' });
        }
      } else {
        value = optionalText(raw, SETTING_KEYS[key]);
        if (raw && !value) return res.status(400).json({ error: `${key} is invalid.` });
      }
      if (founderContentBlocked(JSON.stringify(value))) {
        return res.status(422).json({ error: 'This text does not fit the platform content rule.' });
      }
      await db.setSetting(key, value);
    }
    res.json({ ok: true, settings: await db.getSettings() });
  }));
  app.get('/api/founder/overview', wrap(async (req, res) => {
    if (!requireFounderSession(req, res)) return;
    const [posts, churches, portfolios, settings] = await Promise.all([
      db.listPosts(100), db.listChurches(200), db.listPortfolios(200), db.getSettings(),
    ]);
    res.json({
      ok: true, founder: true,
      counts: { posts: posts.length, churches: churches.length, portfolios: portfolios.length,
        pending_media_submissions: await db.countPendingMediaSubmissions() },
      posts, churches, portfolios, settings,
      categories: discovery.LIBRARY_CATEGORIES,
    });
  }));

  // ---- Bible smart: highlights, notes, verse posts (2026-12-19) ----
  const BIBLE_COLORS = ['yellow','green','blue','pink','purple','orange',null];
  function cleanBibleNote(body) {
    const book = optionalText(body.book, 60);
    const chapter = Number(body.chapter);
    const verse = body.verse == null || body.verse === '' ? null : Number(body.verse);
    if (!book || !Number.isInteger(chapter) || chapter < 1 || chapter > 200) return null;
    if (verse != null && (!Number.isInteger(verse) || verse < 1 || verse > 300)) return null;
    const color = body.color ? cleanText(body.color).toLowerCase() : null;
    if (!BIBLE_COLORS.includes(color)) return null;
    return { book, chapter, verse, version: optionalText(body.version, 30) || 'kjv',
      verse_text: optionalText(body.verse_text || body.text, 4000), color,
      note: optionalText(body.note, 4000) };
  }
  app.get('/api/bible/notes', wrap(async (req, res) => {
    if (!requireAuth(req, res)) return;
    res.json({ ok: true, notes: await db.listBibleNotes(req.user.id) });
  }));
  app.post('/api/bible/notes', wrap(async (req, res) => {
    if (!requireAuth(req, res)) return;
    const n = cleanBibleNote(req.body || {});
    if (!n) return res.status(400).json({ error: 'book, chapter, valid verse/color required.' });
    if (founderContentBlocked(n.note)) return res.status(422).json({ error: 'This note does not fit the platform content rule.' });
    const note = await db.upsertBibleNote({ ...n, user_id: req.user.id });
    res.status(201).json({ ok: true, note });
  }));
  app.delete('/api/bible/notes/:id', wrap(async (req, res) => {
    if (!requireAuth(req, res)) return;
    const ok = await db.deleteBibleNote(req.user.id, parseId(req.params.id));
    if (!ok) return res.status(404).json({ error: 'Not found.' });
    res.json({ ok: true });
  }));
  app.post('/api/bible/verse-post', wrap(async (req, res) => {
    if (!requireAuth(req, res)) return;
    const body = req.body || {};
    const n = cleanBibleNote(body);
    if (!n || !n.verse_text) return res.status(400).json({ error: 'book, chapter and verse_text required.' });
    const ref = `${n.book} ${n.chapter}${n.verse ? ':' + n.verse : ''}`;
    const destinations = cleanDestinations(body.destinations, ['feed','community']);
    if (!destinations) return res.status(400).json({ error: 'destinations must include feed, community and/or media.' });
    const post = await db.createPost({
      author_name: req.user.display_name, user_id: req.user.id,
      title: ref, kind: 'verse', text: `"${n.verse_text}" — ${ref} (${String(n.version).toUpperCase()})`,
      image_url: null, image_data: null, media_url: null, media_platform: null,
      source: 'bible-verse', source_id: null, category: 'faith',
      pinned: false, featured: body.featured === true, destinations,
    });
    res.status(201).json({ ok: true, post });
  }));

  // ---- Notifications + Contacts/Friends/Followers ----
  // Privacy: member emails are never exposed unless the member
  // explicitly marks a public email public. Device contacts are
  // handled only in the browser; no address book is uploaded.
  function publicMember(user, relationship = {}) {
    return {
      id: user.id, display_name: user.display_name,
      role: auth.isFounderUser(user) ? 'founder' : 'user',
      founder: auth.isFounderUser(user), bio: user.bio || null,
      public_email: Number(user.email_public) ? (user.public_email || null) : null,
      instagram: user.instagram || null, facebook: user.facebook || null,
      tiktok: user.tiktok || null, youtube: user.youtube || null,
      spotify: user.spotify || null, amazon_music: user.amazon_music || null,
      website: user.website || null, created_at: user.created_at,
      ...relationship,
    };
  }
  async function socialState(userId) {
    const [users, follows, friendships] = await Promise.all([
      db.listUsers(1000), db.listFollows(), db.listFriendshipsForUser(userId)]);
    const byId = new Map(users.map((u) => [Number(u.id), u]));
    const followingIds = new Set(follows.filter((f) => Number(f.follower_id) === Number(userId))
      .map((f) => Number(f.followed_id)));
    const followerIds = new Set(follows.filter((f) => Number(f.followed_id) === Number(userId))
      .map((f) => Number(f.follower_id)));
    const rel = (id) => {
      const fr = friendships.find((x) =>
        Number(x.requester_id) === Number(id) || Number(x.addressee_id) === Number(id));
      return {
        following: followingIds.has(Number(id)), follows_you: followerIds.has(Number(id)),
        friendship_status: fr ? fr.status : null,
        friendship_direction: fr
          ? (Number(fr.requester_id) === Number(userId) ? 'outgoing' : 'incoming') : null,
        followers_count: follows.filter((f) => Number(f.followed_id) === Number(id)).length,
        following_count: follows.filter((f) => Number(f.follower_id) === Number(id)).length,
      };
    };
    const member = (id) => byId.has(Number(id)) ? publicMember(byId.get(Number(id)), rel(id)) : null;
    const friends = friendships.filter((x) => x.status === 'accepted')
      .map((x) => member(Number(x.requester_id) === Number(userId) ? x.addressee_id : x.requester_id))
      .filter(Boolean);
    const incoming = friendships.filter((x) => x.status === 'pending' &&
      Number(x.addressee_id) === Number(userId)).map((x) => member(x.requester_id)).filter(Boolean);
    const outgoing = friendships.filter((x) => x.status === 'pending' &&
      Number(x.requester_id) === Number(userId)).map((x) => member(x.addressee_id)).filter(Boolean);
    return {
      users, byId, rel, member, friends, incoming, outgoing,
      followers: [...followerIds].map(member).filter(Boolean),
      following: [...followingIds].map(member).filter(Boolean),
      counts: { friends: friends.length, followers: followerIds.size,
        following: followingIds.size, incoming_requests: incoming.length },
    };
  }
  app.get('/api/notifications', wrap(async (req, res) => {
    if (!requireAuth(req, res)) return;
    res.json({ ok: true,
      notifications: await db.listNotifications(req.user.id, 100),
      unread_count: await db.countUnreadNotifications(req.user.id) });
  }));
  app.post('/api/notifications/read', wrap(async (req, res) => {
    if (!requireAuth(req, res)) return;
    const id = req.body && req.body.id ? parseId(req.body.id) : null;
    await db.markNotificationRead(req.user.id, id);
    res.json({ ok: true, unread_count: await db.countUnreadNotifications(req.user.id) });
  }));
  app.get('/api/members', wrap(async (req, res) => {
    const q = cleanText(req.query.q).toLowerCase();
    const state = req.user ? await socialState(req.user.id) : null;
    const users = state ? state.users : await db.listUsers(1000);
    const members = users
      .filter((u) => !q || u.display_name.toLowerCase().includes(q) ||
        String(u.bio || '').toLowerCase().includes(q))
      .slice(0, 200)
      .map((u) => publicMember(u, state ? state.rel(u.id) : {}));
    res.json({ ok: true, members });
  }));
  app.get('/api/social/me', wrap(async (req, res) => {
    if (!requireAuth(req, res)) return;
    const state = await socialState(req.user.id);
    const known = new Set([Number(req.user.id),
      ...state.friends.map((x) => x.id), ...state.following.map((x) => x.id),
      ...state.incoming.map((x) => x.id), ...state.outgoing.map((x) => x.id)]);
    res.json({ ok: true, counts: state.counts, friends: state.friends,
      incoming_requests: state.incoming, outgoing_requests: state.outgoing,
      followers: state.followers, following: state.following,
      suggestions: state.users.filter((u) => !known.has(Number(u.id)))
        .slice(0, 50).map((u) => publicMember(u, state.rel(u.id))),
      unread_notifications: await db.countUnreadNotifications(req.user.id) });
  }));
  app.post('/api/social/follow/:id', wrap(async (req, res) => {
    if (!requireAuth(req, res)) return;
    const id = parseId(req.params.id);
    if (!id || id === Number(req.user.id)) return res.status(400).json({ error: 'Choose another member to follow.' });
    const target = await db.getUserById(id);
    if (!target) return res.status(404).json({ error: 'Member not found.' });
    const result = await db.followUser(req.user.id, id);
    if (result.created) await notifyUser(id, {
      actor_user_id: req.user.id, type: 'follow', title: '✦ New follower',
      body: `${req.user.display_name} is now following you on JESUS.`,
      link: '#messages', related_type: 'user', related_id: req.user.id });
    res.json({ ok: true, following: true, member: publicMember(target) });
  }));
  app.delete('/api/social/follow/:id', wrap(async (req, res) => {
    if (!requireAuth(req, res)) return;
    const id = parseId(req.params.id);
    if (!id) return res.status(400).json({ error: 'Invalid member id.' });
    await db.unfollowUser(req.user.id, id);
    res.json({ ok: true, following: false });
  }));
  app.post('/api/social/friends/:id', wrap(async (req, res) => {
    if (!requireAuth(req, res)) return;
    const id = parseId(req.params.id);
    if (!id || id === Number(req.user.id)) return res.status(400).json({ error: 'Choose another member.' });
    const target = await db.getUserById(id);
    if (!target) return res.status(404).json({ error: 'Member not found.' });
    const existing = await db.getFriendship(req.user.id, id);
    if (existing) {
      if (existing.status === 'accepted') return res.json({ ok: true, status: 'accepted' });
      if (existing.status === 'pending' && Number(existing.addressee_id) === Number(req.user.id)) {
        const updated = await db.updateFriendship(existing.id, 'accepted');
        await notifyUser(id, { actor_user_id: req.user.id, type: 'friend_accepted',
          title: '🤝 Friend request accepted',
          body: `${req.user.display_name} accepted your friend request.`,
          link: '#messages', related_type: 'user', related_id: req.user.id });
        return res.json({ ok: true, status: updated.status });
      }
      if (existing.status === 'pending') return res.json({ ok: true, status: 'pending' });
      await db.deleteFriendshipBetween(req.user.id, id);
    }
    const request = await db.createFriendRequest(req.user.id, id);
    await notifyUser(id, { actor_user_id: req.user.id, type: 'friend_request',
      title: '🤝 New friend request',
      body: `${req.user.display_name} wants to connect with you on JESUS.`,
      link: '#messages', related_type: 'user', related_id: req.user.id });
    res.status(201).json({ ok: true, status: request.status });
  }));
  app.post('/api/social/friends/:id/:action', wrap(async (req, res) => {
    if (!requireAuth(req, res)) return;
    const id = parseId(req.params.id);
    const action = cleanText(req.params.action).toLowerCase();
    if (!id || !['accept','decline'].includes(action)) {
      return res.status(400).json({ error: 'action must be accept or decline.' });
    }
    const existing = await db.getFriendship(req.user.id, id);
    if (!existing || existing.status !== 'pending' ||
        Number(existing.addressee_id) !== Number(req.user.id)) {
      return res.status(404).json({ error: 'No pending request from this member.' });
    }
    const updated = await db.updateFriendship(existing.id,
      action === 'accept' ? 'accepted' : 'declined');
    if (action === 'accept') await notifyUser(id, {
      actor_user_id: req.user.id, type: 'friend_accepted',
      title: '🤝 Friend request accepted',
      body: `${req.user.display_name} accepted your friend request.`,
      link: '#messages', related_type: 'user', related_id: req.user.id });
    res.json({ ok: true, status: updated.status });
  }));
  app.delete('/api/social/friends/:id', wrap(async (req, res) => {
    if (!requireAuth(req, res)) return;
    const id = parseId(req.params.id);
    if (!id) return res.status(400).json({ error: 'Invalid member id.' });
    await db.deleteFriendshipBetween(req.user.id, id);
    res.json({ ok: true, status: null });
  }));

  // ---- User Media submissions + auto-approval / moderation ----
  // Endel, 2026-12-19: users help build the Christian Media
  // library. Clear Christian media auto-publishes; anything
  // difficult/uncertain waits for Endel in Founder Studio /
  // ChristMind. Clearly blocked content is refused by the
  // standing content rule and never enters the queue as pending.
  const MEDIA_SUBMIT_CATEGORIES = [
    'faith','encouragement','prophetic','worship','music','videos',
    'movies','documentaries','podcast','books'];
  const TRUSTED_MEDIA_HOSTS = [
    'gutenberg.org','ccel.org','archive.org','openlibrary.org',
    'bible.com','youversion.com','biblegateway.com','blueletterbible.org'];
  function mediaHost(url) {
    try { return new URL(url).hostname.toLowerCase().replace(/^www\./, ''); }
    catch { return ''; }
  }
  function categoryFitsPlatform(category, platform, host) {
    if (platform === 'spotify' || platform === 'amazon-music') {
      return ['music','worship','podcast','faith','encouragement'].includes(category);
    }
    if (['youtube','instagram','facebook','tiktok','vimeo'].includes(platform)) {
      return category !== 'books';
    }
    if (category === 'books') return TRUSTED_MEDIA_HOSTS.some((h) => host === h || host.endsWith('.' + h));
    return false;
  }
  async function publishMediaSubmission(submission) {
    if (submission.post_id) {
      const existing = await db.getResource('posts', submission.post_id);
      if (existing) return existing;
    }
    const duplicate = await db.findPostByMediaUrl(submission.media_url);
    if (duplicate) return duplicate;
    return db.createPost({
      author_name: submission.author_name,
      user_id: submission.user_id || null,
      title: submission.title || null,
      kind: 'post',
      text: submission.text || submission.title || null,
      image_url: submission.image_url || null,
      image_data: null,
      media_url: submission.media_url,
      media_platform: submission.media_platform,
      source: 'user-media',
      source_id: submission.id || null,
      category: discovery.normalizeStoredCategory(submission.category) ||
        discovery.classifyCategory({
          title: `${submission.title || ''} ${submission.text || ''}`,
          platform: submission.media_platform }),
      pinned: false, featured: false,
      destinations: ['feed','community','media'],
    });
  }
  async function checkMediaSubmission(input) {
    const checks = [];
    const reasons = [];
    let score = 0;
    const titleText = `${input.title || ''} ${input.text || ''}`.trim();
    const blocked = discovery.isBlockedContent({
      title: `${titleText} ${input.media_url || ''} ${input.image_url || ''}`,
      author_name: input.author_name,
    });
    checks.push({ key: 'content_rule', ok: !blocked,
      label: blocked ? 'Blocked by content rule' : 'Content rule clear' });
    if (blocked) {
      return { status: 'rejected', decision: 'auto', score: -100, checks,
        reason: 'Blocked by the content rule: no violent, political, sexual or explicit content.' };
    }
    const duplicatePost = await db.findPostByMediaUrl(input.media_url);
    const duplicateSubmission = duplicatePost ? null :
      await db.findMediaSubmissionByUrl(input.media_url);
    const duplicate = duplicatePost || duplicateSubmission;
    checks.push({ key: 'dedupe', ok: !duplicate,
      label: duplicate ? 'Already on JESUS / already submitted' : 'Not a duplicate' });
    if (duplicate) {
      return { status: 'rejected', decision: 'auto', score: -50, checks,
        duplicate_post_id: duplicatePost ? duplicatePost.id : duplicateSubmission.post_id,
        duplicate_submission_id: duplicateSubmission ? duplicateSubmission.id : null,
        reason: 'This media is already on JESUS or already submitted.' };
    }
    const link = discovery.detectSocialLink(input.media_url);
    const host = mediaHost(input.media_url);
    const trustedHost = TRUSTED_MEDIA_HOSTS.some((h) => host === h || host.endsWith('.' + h));
    let platform = input.media_platform;
    let validation = null;
    let enrichedTitle = null;
    let enrichedAuthor = null;
    let thumbnail = null;
    if (link) {
      platform = link.platform;
      validation = await discovery.validateSocialLink(link, {
        fetchImpl: options.fetchImpl || fetch });
      enrichedTitle = validation.title || null;
      enrichedAuthor = validation.author_name || null;
      thumbnail = validation.thumbnail || null;
      if (validation.ok) { score += validation.validation === 'oembed' ? 35 : 25; }
      else reasons.push('The platform could not validate this link yet.');
      checks.push({ key: 'valid_media', ok: Boolean(validation.ok),
        label: validation.ok
          ? `Valid ${platform} media (${validation.validation})`
          : `Could not validate ${platform} link` });
    } else if (trustedHost || platform === 'vimeo') {
      score += 25;
      checks.push({ key: 'valid_media', ok: true,
        label: trustedHost ? 'Trusted media/book source' : 'Valid video link' });
    } else {
      reasons.push('This is not a recognized media platform link.');
      checks.push({ key: 'valid_media', ok: false, label: 'Unrecognized media link' });
    }
    const signalText = `${titleText} ${enrichedTitle || ''}`;
    const christian = discovery.hasPositiveChristianSignal({
      title: signalText, author_name: enrichedAuthor || '' });
    checks.push({ key: 'christian_signal', ok: christian,
      label: christian ? 'Christian signal found' : 'Christian signal not clear' });
    if (christian) score += 40;
    else reasons.push('The Christian signal is not clear from the title/text.');
    const fits = categoryFitsPlatform(input.category, platform, host);
    checks.push({ key: 'category_fit', ok: fits,
      label: fits ? 'Category fits the media' : 'Category may not fit this link' });
    if (fits) score += 15;
    else reasons.push('The chosen category may not fit this link.');
    if (input.title && input.title.trim().length >= 8) score += 5;
    else reasons.push('The title is very short.');
    const approvedBefore = input.user_id
      ? await db.countApprovedMediaSubmissions(input.user_id) : 0;
    const trustedUser = Boolean(input.founder) || approvedBefore >= 2;
    checks.push({ key: 'trusted_user', ok: trustedUser,
      label: input.founder ? 'Founder submission'
        : trustedUser ? `Trusted member (${approvedBefore} approved before)`
        : 'New contributor' });
    if (trustedUser) score += 20;
    const clear = christian && fits && score >= 70 &&
      checks.find((c) => c.key === 'valid_media').ok;
    const trustedClear = trustedUser && (input.founder || christian) && fits && score >= 55 &&
      checks.find((c) => c.key === 'valid_media').ok;
    if (clear || trustedClear) {
      return { status: 'auto_approved', decision: 'auto', score, checks,
        platform, enrichedTitle, enrichedAuthor, thumbnail,
        reason: 'Auto-approved: valid media, Christian signal and category are clear.' };
    }
    return { status: 'pending', decision: 'founder_review', score, checks,
      platform, enrichedTitle, enrichedAuthor, thumbnail,
      reason: reasons.join(' ') || 'Needs founder review.' };
  }
  function publicMediaSubmission(submission) {
    if (!submission) return null;
    return { ...submission };
  }
  app.post('/api/media/submissions', mediaSubmitLimit, honeypot(), wrap(async (req, res) => {
    const body = req.body || {};
    const categoryRaw = cleanText(body.category).toLowerCase();
    if (!MEDIA_SUBMIT_CATEGORIES.includes(categoryRaw)) {
      return res.status(400).json({
        error: `category must be one of: ${MEDIA_SUBMIT_CATEGORIES.join(', ')}.` });
    }
    const title = optionalText(body.title, 200);
    const text = optionalText(body.text || body.description, 2000);
    if (!title && !text) {
      return res.status(400).json({ error: 'Add a title or a short description.' });
    }
    const mediaUrl = cleanUrl(body.media_url || body.url || body.link);
    if (!mediaUrl) {
      return res.status(400).json({ error: 'media_url must be a valid http(s) media link.' });
    }
    const imageUrl = cleanUrl(body.image_url);
    if (imageUrl === undefined) {
      return res.status(400).json({ error: 'image_url must be a valid http(s) URL.' });
    }
    const authorName = req.user
      ? req.user.display_name
      : optionalText(body.author_name || body.name, 60);
    if (!authorName) {
      return res.status(400).json({ error: 'Log in, or add your name, to submit media.' });
    }
    if (await guestNameBlocked(req, res, authorName)) return;
    const input = {
      user_id: req.user ? req.user.id : null,
      author_name: authorName,
      title, text, category: categoryRaw,
      media_url: mediaUrl,
      media_platform: mediaHost(mediaUrl).includes('vimeo.com')
        ? 'vimeo' : detectMediaPlatform(mediaUrl),
      image_url: imageUrl,
      founder: auth.isFounderUser(req.user),
    };
    const check = await checkMediaSubmission(input);
    if (check.enrichedTitle && !input.title) input.title = optionalText(check.enrichedTitle, 200);
    if (!input.image_url && check.thumbnail) input.image_url = cleanUrl(check.thumbnail) || null;
    if (check.platform) input.media_platform = check.platform;
    let submission = await db.createMediaSubmission({
      ...input, status: check.status, decision: check.decision,
      reason: check.reason, checks: check.checks, score: check.score,
      post_id: check.duplicate_post_id || null,
      reviewed_by: check.status === 'pending' ? null : (req.user ? req.user.id : null),
      reviewed_at: check.status === 'pending' ? null : new Date().toISOString(),
    });
    let post = null;
    if (check.status === 'auto_approved') {
      post = await publishMediaSubmission(submission);
      submission = await db.updateMediaSubmission(submission.id, { post_id: post.id });
    }
    const pendingCount = check.status === 'pending'
      ? await db.countPendingMediaSubmissions() : null;
    await notifyMediaDecision(submission, req.user ? req.user.id : null);
    if (check.status === 'pending' && !auth.isFounderUser(req.user)) {
      await notifyFounder({
        actor_user_id: req.user ? req.user.id : null,
        type: 'media_moderation',
        title: '⚖ Media waiting for your review',
        body: `"${submission.title || submission.media_url}" by ${submission.author_name} was forwarded to you. ${submission.reason || ''}`.trim(),
        link: '#founder-studio', related_type: 'media_submission',
        related_id: submission.id,
      });
    }
    res.status(check.status === 'rejected' ? 422 : 201).json({
      ok: check.status !== 'rejected',
      status: check.status,
      auto_approved: check.status === 'auto_approved',
      needs_founder_review: check.status === 'pending',
      message: check.status === 'auto_approved'
        ? 'Auto-approved and published in Christian Media. Thank you for building the library!'
        : check.status === 'pending'
          ? 'Sent to Endel for review. If approved, it will appear in Christian Media.'
          : check.reason,
      submission: publicMediaSubmission(submission),
      post, pending_count: pendingCount,
    });
  }));
  app.get('/api/media/submissions/mine', wrap(async (req, res) => {
    if (!requireAuth(req, res)) return;
    res.json({ ok: true,
      submissions: await db.listMediaSubmissions({ userId: req.user.id, limit: 100 }) });
  }));
  app.get('/api/founder/moderation', wrap(async (req, res) => {
    if (!requireFounderSession(req, res)) return;
    const statusRaw = cleanText(req.query.status || 'pending').toLowerCase();
    const status = statusRaw === 'all' ? null : statusRaw;
    if (status && !['pending','approved','auto_approved','rejected'].includes(status)) {
      return res.status(400).json({ error: 'status must be pending, approved, auto_approved, rejected or all.' });
    }
    const submissions = await db.listMediaSubmissions({ status, limit: 200 });
    res.json({ ok: true, submissions,
      pending_count: await db.countPendingMediaSubmissions() });
  }));
  async function reviewMediaSubmission(req, res, action) {
    if (!requireFounderSession(req, res)) return;
    const id = parseId(req.params.id);
    if (!id) return res.status(400).json({ error: 'Invalid submission id.' });
    const current = await db.getMediaSubmission(id);
    if (!current) return res.status(404).json({ error: 'Submission not found.' });
    const body = req.body || {};
    const fields = {};
    if ('title' in body) fields.title = optionalText(body.title, 200);
    if ('text' in body || 'description' in body) {
      fields.text = optionalText(body.text || body.description, 2000);
    }
    if ('category' in body) {
      const category = cleanText(body.category).toLowerCase();
      if (!MEDIA_SUBMIT_CATEGORIES.includes(category)) {
        return res.status(400).json({ error: 'Invalid category.' });
      }
      fields.category = category;
    }
    if ('media_url' in body || 'url' in body) {
      const mediaUrl = cleanUrl(body.media_url || body.url);
      if (!mediaUrl) return res.status(400).json({ error: 'media_url must be a valid http(s) URL.' });
      fields.media_url = mediaUrl;
      fields.media_platform = mediaHost(mediaUrl).includes('vimeo.com')
        ? 'vimeo' : detectMediaPlatform(mediaUrl);
    }
    if ('image_url' in body) {
      const imageUrl = cleanUrl(body.image_url);
      if (imageUrl === undefined) return res.status(400).json({ error: 'image_url must be a valid http(s) URL.' });
      fields.image_url = imageUrl;
    }
    const nextAction = action || cleanText(body.action || body.status).toLowerCase();
    if (nextAction && !['approve','approved','reject','rejected','pending','edit'].includes(nextAction)) {
      return res.status(400).json({ error: 'action must be approve, reject, pending or edit.' });
    }
    const merged = { ...current, ...fields };
    if (founderContentBlocked(merged.title, merged.text, merged.media_url, merged.image_url)) {
      return res.status(422).json({
        error: 'This content does not fit the platform content rule and cannot be approved.' });
    }
    if (nextAction === 'approve' || nextAction === 'approved') {
      let submission = await db.updateMediaSubmission(id, {
        ...fields, status: 'approved', decision: 'founder',
        reason: optionalText(body.reason, 500) || 'Approved by Endel.',
        reviewed_by: req.user.id, reviewed_at: new Date().toISOString(),
      });
      const post = await publishMediaSubmission(submission);
      submission = await db.updateMediaSubmission(id, { post_id: post.id });
      await notifyMediaDecision(submission, req.user.id);
      return res.json({ ok: true, submission: publicMediaSubmission(submission), post,
        pending_count: await db.countPendingMediaSubmissions() });
    }
    if (nextAction === 'reject' || nextAction === 'rejected') {
      const submission = await db.updateMediaSubmission(id, {
        ...fields, status: 'rejected', decision: 'founder',
        reason: optionalText(body.reason, 500) || 'Not approved by Endel.',
        reviewed_by: req.user.id, reviewed_at: new Date().toISOString(),
      });
      await notifyMediaDecision(submission, req.user.id);
      return res.json({ ok: true, submission: publicMediaSubmission(submission),
        pending_count: await db.countPendingMediaSubmissions() });
    }
    const submission = await db.updateMediaSubmission(id, {
      ...fields,
      ...(nextAction === 'pending'
        ? { status: 'pending', decision: 'founder_review', reviewed_by: null, reviewed_at: null }
        : {}),
    });
    // If an already-published submission was edited, keep its post in sync.
    if (submission.post_id && Object.keys(fields).length) {
      const postFields = {};
      if ('title' in fields) postFields.title = fields.title;
      if ('text' in fields) postFields.text = fields.text;
      if ('category' in fields) {
        postFields.category = discovery.normalizeStoredCategory(fields.category) || fields.category;
      }
      if ('media_url' in fields) {
        postFields.media_url = fields.media_url;
        postFields.media_platform = fields.media_platform;
      }
      if ('image_url' in fields) postFields.image_url = fields.image_url;
      if (Object.keys(postFields).length) {
        await db.updateResource('posts', submission.post_id, postFields).catch(() => {});
      }
    }
    return res.json({ ok: true, submission: publicMediaSubmission(submission),
      pending_count: await db.countPendingMediaSubmissions() });
  }
  app.patch('/api/founder/moderation/:id', wrap((req, res) => reviewMediaSubmission(req, res, null)));
  app.post('/api/founder/moderation/:id/approve', wrap((req, res) => reviewMediaSubmission(req, res, 'approve')));
  app.post('/api/founder/moderation/:id/reject', wrap((req, res) => reviewMediaSubmission(req, res, 'reject')));

  // ---- Founder taste learning + linked socials (2026-12-19) ----
  async function founderTasteProfile() {
    const settings = await db.getSettings();
    const signals = await db.founderTasteSignals(auth.founderEmail());
    const profile = discovery.buildFounderTaste(signals, (settings.algorithm || {}).taste || {});
    return { settings, profile };
  }
  function publicTaste(profile) {
    return {
      enabled: profile.enabled, strength: profile.strength,
      settings: profile.settings, totals: profile.totals,
      top_categories: profile.top_categories,
      top_sources: profile.top_sources,
      top_platforms: profile.top_platforms,
      top_keywords: profile.top_keywords,
      top_languages: profile.top_languages,
      updated_at: profile.updated_at,
    };
  }
  async function saveTasteSettings(patch) {
    const settings = await db.getSettings();
    const algorithm = { ...(settings.algorithm || {}) };
    algorithm.taste = discovery.normalizeTasteSettings({
      ...(algorithm.taste || {}), ...patch,
    });
    await db.setSetting('algorithm', algorithm);
    return algorithm.taste;
  }
  const SOCIAL_HOSTS = {
    youtube: ['youtube.com', 'www.youtube.com', 'm.youtube.com', 'youtu.be'],
    instagram: ['instagram.com', 'www.instagram.com'],
    tiktok: ['tiktok.com', 'www.tiktok.com', 'vm.tiktok.com'],
    facebook: ['facebook.com', 'www.facebook.com', 'm.facebook.com', 'fb.watch'],
    spotify: ['open.spotify.com', 'spotify.com', 'www.spotify.com'],
    'amazon-music': null, // music.amazon.* checked by pattern
  };
  function decorateSocialAccount(account) {
    const capability = discovery.socialCapabilities(account);
    return { ...account, capability, sync_mode: capability.mode };
  }
  async function seededSocialAccounts() {
    await db.seedFounderSocialAccounts(discovery.FOUNDER_SOCIAL_SEEDS);
    return (await db.listFounderSocialAccounts()).map(decorateSocialAccount);
  }
  function deriveSocialExternalId(platform, profileUrl, supplied) {
    const clean = optionalText(supplied, 160);
    if (clean) return clean;
    if (!profileUrl) return null;
    let url;
    try { url = new URL(profileUrl); } catch { return null; }
    const parts = url.pathname.split('/').filter(Boolean);
    if (platform === 'youtube' && parts[0] === 'channel' && /^UC[\w-]{20,}$/.test(parts[1] || '')) return parts[1];
    if (platform === 'spotify' && ['artist', 'playlist', 'album', 'track', 'show', 'episode', 'user'].includes(parts[0]) && parts[1]) {
      return `${parts[0]}:${parts[1]}`;
    }
    if (platform === 'amazon-music') {
      const asin = parts.find((part) => /^[A-Z0-9]{10}$/.test(part));
      return asin || null;
    }
    return null;
  }
  function normalizeSocialAccount(platform, current, body = {}) {
    if (!discovery.FOUNDER_SOCIAL_PLATFORMS.includes(platform)) return { error: 'Unknown social platform.' };
    const next = { ...current, platform };
    if ('handle' in body) next.handle = optionalText(body.handle, 120);
    if ('display_name' in body) next.display_name = optionalText(body.display_name, 120);
    if ('account_kind' in body) next.account_kind = optionalText(body.account_kind, 60);
    if ('profile_url' in body) {
      const url = cleanUrl(body.profile_url);
      if (url === undefined) return { error: 'profile_url must be a valid http(s) URL.' };
      if (url) {
        const host = new URL(url).hostname.toLowerCase();
        const hosts = SOCIAL_HOSTS[platform];
        const ok = platform === 'amazon-music'
          ? /^music\.amazon\.[a-z.]+$/.test(host)
          : hosts.includes(host);
        if (!ok) return { error: `profile_url must be a ${platform} URL.` };
      }
      next.profile_url = url;
    }
    if ('external_id' in body || 'profile_url' in body) {
      next.external_id = deriveSocialExternalId(platform, next.profile_url, body.external_id);
      if (platform === 'youtube' && next.external_id && !/^UC[\w-]{20,}$/.test(next.external_id)) {
        return { error: 'YouTube external_id must be the UC channel ID.' };
      }
      if (next.external_id && !/^[A-Za-z0-9:._-]{1,160}$/.test(next.external_id)) {
        return { error: 'external_id has invalid characters.' };
      }
    }
    if ('auto_share' in body) {
      if (typeof body.auto_share !== 'boolean') return { error: 'auto_share must be true or false.' };
      next.auto_share = body.auto_share;
    }
    if ('category' in body) {
      const category = discovery.normalizeStoredCategory(body.category);
      if (category === undefined) return { error: 'Unknown category.' };
      next.category = category;
    }
    if ('destinations' in body) {
      const destinations = cleanDestinations(body.destinations, next.destinations);
      if (!destinations) return { error: 'destinations must include feed, community or media.' };
      next.destinations = destinations;
    }
    const capability = discovery.socialCapabilities(next);
    next.sync_mode = capability.mode;
    next.status = next.profile_url || next.handle || next.external_id
      ? 'linked'
      : (platform === 'facebook' ? 'needs_url' : 'needs_link');
    if ((platform === 'spotify' || platform === 'amazon-music') && !next.profile_url && !next.external_id) {
      next.status = 'needs_link';
    }
    if (platform === 'facebook' && !next.profile_url && !next.external_id) next.status = 'needs_url';
    return { account: next };
  }
  app.get('/api/founder/taste', wrap(async (req, res) => {
    if (!requireFounderSession(req, res)) return;
    const { profile } = await founderTasteProfile();
    res.json({ ok: true, taste: publicTaste(profile) });
  }));
  app.put('/api/founder/taste', wrap(async (req, res) => {
    if (!requireFounderSession(req, res)) return;
    const body = req.body || {};
    const allowed = ['enabled', 'strength', 'boost_categories', 'boost_sources',
      'boost_keywords', 'boost_languages', 'muted_categories',
      'muted_sources', 'muted_keywords'];
    const patch = {};
    for (const key of allowed) if (key in body) patch[key] = body[key];
    if (!Object.keys(patch).length) return res.status(400).json({ error: 'No taste settings provided.' });
    if (founderContentBlocked(JSON.stringify(patch))) {
      return res.status(422).json({ error: 'This does not fit the platform content rule.' });
    }
    await saveTasteSettings(patch);
    const { profile } = await founderTasteProfile();
    res.json({ ok: true, taste: publicTaste(profile) });
  }));
  app.post('/api/founder/taste/reset', wrap(async (req, res) => {
    if (!requireFounderSession(req, res)) return;
    const clearBoosts = Boolean(req.body && req.body.clear_boosts);
    await saveTasteSettings({
      reset_at: new Date().toISOString(),
      ...(clearBoosts ? {
        boost_categories: {}, boost_sources: {}, boost_keywords: {},
        boost_languages: {}, muted_categories: [], muted_sources: [],
        muted_keywords: [],
      } : {}),
    });
    const { profile } = await founderTasteProfile();
    res.json({ ok: true, taste: publicTaste(profile) });
  }));
  app.get('/api/founder/socials', wrap(async (req, res) => {
    if (!requireFounderSession(req, res)) return;
    res.json({ ok: true, accounts: await seededSocialAccounts() });
  }));
  app.put('/api/founder/socials/:platform', wrap(async (req, res) => {
    if (!requireFounderSession(req, res)) return;
    const platform = cleanText(req.params.platform).toLowerCase();
    await seededSocialAccounts();
    const current = await db.getFounderSocialAccount(platform);
    if (!current) return res.status(404).json({ error: 'Unknown social platform.' });
    const normalized = normalizeSocialAccount(platform, current, req.body || {});
    if (normalized.error) return res.status(400).json({ error: normalized.error });
    if (founderContentBlocked(JSON.stringify(normalized.account))) {
      return res.status(422).json({ error: 'This does not fit the platform content rule.' });
    }
    const account = await db.upsertFounderSocialAccount(normalized.account);
    res.json({ ok: true, account: decorateSocialAccount(account) });
  }));
  app.post('/api/founder/socials/sync-all', wrap(async (req, res) => {
    if (!requireFounderSession(req, res)) return;
    await seededSocialAccounts();
    const result = await discovery.syncFounderSocials(db, {
      autoOnly: req.body && req.body.auto_only !== false,
      limit: req.body && req.body.limit,
      userId: req.user.id,
    });
    res.json({ ok: true, ...result, accounts: await seededSocialAccounts() });
  }));
  app.post('/api/founder/socials/:platform/sync', wrap(async (req, res) => {
    if (!requireFounderSession(req, res)) return;
    const platform = cleanText(req.params.platform).toLowerCase();
    await seededSocialAccounts();
    const account = await db.getFounderSocialAccount(platform);
    if (!account) return res.status(404).json({ error: 'Unknown social platform.' });
    const body = req.body || {};
    const links = Array.isArray(body.links) ? body.links.map((x) => cleanText(x)).filter(Boolean).slice(0, 20)
      : body.url ? [cleanText(body.url)] : [];
    const result = await discovery.syncFounderSocialAccount(db, account, {
      links, limit: body.limit, userId: req.user.id,
      title: optionalText(body.title, 200), category: body.category,
    });
    const updated = await db.getFounderSocialAccount(platform);
    res.json({ ok: true, result, account: decorateSocialAccount(updated) });
  }));

  // Create & share directly from a linked social account (Endel, 2026-12-19):
  // he links Facebook/Spotify/Amazon Music/YT/IG/TikTok himself in Studio,
  // then creates content (title/text/link/image) shared to everyone.
  app.post('/api/founder/socials/:platform/share', wrap(async (req, res) => {
    if (!requireFounderSession(req, res)) return;
    const platform = cleanText(req.params.platform).toLowerCase();
    await seededSocialAccounts();
    const account = await db.getFounderSocialAccount(platform);
    if (!account) return res.status(404).json({ error: 'Unknown social platform.' });
    const body = req.body || {};
    const title = optionalText(body.title, 200);
    const text = optionalText(body.text || body.message, 8000);
    const mediaUrl = cleanUrl(body.media_url || body.url || body.link);
    if (mediaUrl === undefined) return res.status(400).json({ error: 'Content link must be a valid http(s) URL.' });
    const imageUrl = cleanUrl(body.image_url);
    if (imageUrl === undefined) return res.status(400).json({ error: 'image_url must be a valid http(s) URL.' });
    const imageData = cleanImageData(body.image_data);
    if (imageData === undefined) return res.status(400).json({ error: 'image_data must be a jpeg/png/webp/gif data URI under about 400 KB.' });
    if (!title && !text && !mediaUrl && !imageUrl && !imageData) {
      return res.status(400).json({ error: 'Add a title, text, picture or content link from your account.' });
    }
    if (mediaUrl) {
      const detected = detectMediaPlatform(mediaUrl);
      if (detected !== platform && detected !== 'link') {
        return res.status(400).json({ error: `That link is ${detected}, not ${platform}. Use the ${detected} card.` });
      }
    }
    const requestedCategory = discovery.normalizeStoredCategory(body.category || account.category);
    if (requestedCategory === undefined) return res.status(400).json({ error: 'Unknown category.' });
    const destinations = cleanDestinations(body.destinations, account.destinations || FOUNDER_DESTINATIONS);
    if (!destinations) return res.status(400).json({ error: 'destinations must include feed, community and/or media.' });
    if (founderContentBlocked(title, text, mediaUrl, imageUrl)) {
      return res.status(422).json({ error: 'This content does not fit the platform: no violence, political, sexual or explicit content; Jesus exalted, hope, faith and love of God.' });
    }
    if (mediaUrl) {
      const existing = (await db.listPosts(500)).find((x) => x.media_url === mediaUrl);
      if (existing) return res.json({ ok: true, added: 0, skipped: 1, post: existing, note: 'Already on JESUS.' });
    }
    const post = await db.createPost({
      author_name: req.user.display_name, user_id: req.user.id,
      title, kind: 'post', text,
      image_url: imageUrl, image_data: imageData,
      media_url: mediaUrl, media_platform: mediaUrl ? platform : null,
      source: 'founder-social', source_id: account.id,
      category: requestedCategory || 'faith',
      pinned: body.pinned === true, featured: body.featured === true,
      destinations,
    });
    await db.recordFounderSocialSync(platform, { added: 1, manual_share: true }).catch(() => {});
    res.status(201).json({ ok: true, added: 1, post, account: decorateSocialAccount(await db.getFounderSocialAccount(platform)) });
  }));

  app.post('/api/founder/publish', wrap(async (req, res) => {
    if (!requireFounderSession(req, res)) return;
    const body = req.body || {};
    const kind = cleanText(body.kind || 'post').toLowerCase();
    if (!FOUNDER_KINDS.includes(kind)) {
      return res.status(400).json({ error: `kind must be one of: ${FOUNDER_KINDS.join(', ')}.` });
    }
    const title = optionalText(body.title, 200);
    const text = optionalText(body.text || body.message, 8000);
    const imageUrl = cleanUrl(body.image_url);
    if (imageUrl === undefined) return res.status(400).json({ error: 'image_url must be a valid http(s) URL.' });
    const imageData = cleanImageData(body.image_data);
    if (imageData === undefined) return res.status(400).json({ error: 'image_data must be a jpeg/png/webp/gif data URI under about 400 KB.' });
    const mediaUrl = cleanUrl(body.media_url || body.video_url || body.url);
    if (mediaUrl === undefined) return res.status(400).json({ error: 'media_url must be a valid http(s) URL.' });
    if (!title && !text && !imageUrl && !imageData && !mediaUrl) {
      return res.status(400).json({ error: 'Add a title, text, picture or media link.' });
    }
    if ((kind === 'blog' || kind === 'verse') && !title && !text) {
      return res.status(400).json({ error: 'Blog and verse need a title or text.' });
    }
    const requestedCategory = discovery.normalizeStoredCategory(body.category);
    if (requestedCategory === undefined) {
      return res.status(400).json({ error: `category must be one of: ${discovery.LIBRARY_CATEGORIES.join(', ')}.` });
    }
    const destinations = cleanDestinations(body.destinations,
      kind === 'blog' ? ['feed', 'community'] : FOUNDER_DESTINATIONS);
    if (!destinations) return res.status(400).json({ error: 'destinations must include feed, community and/or media.' });
    if (founderContentBlocked(title, text, mediaUrl, imageUrl)) {
      return res.status(422).json({ error: 'This content does not fit the platform: no violence, political, sexual or explicit content; Jesus exalted, hope, faith and love of God.' });
    }
    const mediaPlatform = detectMediaPlatform(mediaUrl);
    const post = await db.createPost({
      author_name: req.user.display_name,
      user_id: req.user.id,
      title, kind, text,
      image_url: imageUrl, image_data: imageData,
      media_url: mediaUrl, media_platform: mediaPlatform,
      source: 'founder', source_id: null,
      category: requestedCategory ||
        discovery.classifyCategory({ title: `${title || ''} ${text || ''}`, platform: mediaPlatform }),
      pinned: body.pinned === true, featured: body.featured === true,
      destinations,
    });
    res.status(201).json({ ok: true, post });
  }));
  app.patch('/api/founder/posts/:id', wrap(async (req, res) => {
    if (!requireFounderSession(req, res)) return;
    const id = parseId(req.params.id);
    if (!id) return res.status(400).json({ error: 'Invalid id.' });
    const current = await db.getResource('posts', id);
    if (!current) return res.status(404).json({ error: 'Not found.' });
    const body = req.body || {};
    const fields = {};
    if ('title' in body) fields.title = optionalText(body.title, 200);
    if ('text' in body) fields.text = optionalText(body.text, 8000);
    if ('kind' in body) {
      const kind = cleanText(body.kind).toLowerCase();
      if (!FOUNDER_KINDS.includes(kind)) return res.status(400).json({ error: 'Invalid kind.' });
      fields.kind = kind;
    }
    if ('category' in body) {
      const category = discovery.normalizeStoredCategory(body.category);
      if (category === undefined) return res.status(400).json({ error: 'Invalid category.' });
      fields.category = category;
    }
    if ('media_url' in body) {
      const mediaUrl = cleanUrl(body.media_url);
      if (mediaUrl === undefined) return res.status(400).json({ error: 'media_url must be a valid http(s) URL.' });
      fields.media_url = mediaUrl;
      fields.media_platform = mediaUrl ? detectMediaPlatform(mediaUrl) : null;
    }
    if ('image_url' in body) {
      const imageUrl = cleanUrl(body.image_url);
      if (imageUrl === undefined) return res.status(400).json({ error: 'image_url must be a valid http(s) URL.' });
      fields.image_url = imageUrl;
    }
    if ('pinned' in body) {
      if (typeof body.pinned !== 'boolean') return res.status(400).json({ error: 'pinned must be true or false.' });
      fields.pinned = body.pinned ? 1 : 0;
    }
    if ('featured' in body) {
      if (typeof body.featured !== 'boolean') return res.status(400).json({ error: 'featured must be true or false.' });
      fields.featured = body.featured ? 1 : 0;
    }
    if ('destinations' in body) {
      const destinations = cleanDestinations(body.destinations, null);
      if (!destinations) return res.status(400).json({ error: 'Invalid destinations.' });
      fields.destinations = destinations.join(',');
    }
    if (!Object.keys(fields).length) return res.status(400).json({ error: 'No editable fields provided.' });
    if (founderContentBlocked(
      'title' in fields ? fields.title : current.title,
      'text' in fields ? fields.text : current.text,
      'media_url' in fields ? fields.media_url : current.media_url)) {
      return res.status(422).json({ error: 'This content does not fit the platform content rule.' });
    }
    const updated = await db.updateResource('posts', id, fields);
    res.json({ ok: true, item: sanitizeAdminRow(updated) });
  }));
  app.delete('/api/founder/posts/:id', wrap(async (req, res) => {
    if (!requireFounderSession(req, res)) return;
    const id = parseId(req.params.id);
    if (!id) return res.status(400).json({ error: 'Invalid id.' });
    if (!(await db.deleteResource('posts', id))) return res.status(404).json({ error: 'Not found.' });
    res.json({ ok: true });
  }));
  app.post('/api/founder/churches', wrap(async (req, res) => {
    if (!requireFounderSession(req, res)) return;
    const body = req.body || {};
    const name = cleanText(body.name); const city = cleanText(body.city);
    if (!name || name.length > 120 || !city || city.length > 120) {
      return res.status(400).json({ error: 'Church name and city are required.' });
    }
    const website = body.website ? cleanUrl(body.website) : null;
    if (website === undefined) return res.status(400).json({ error: 'website must be a valid http(s) URL.' });
    const contactEmail = optionalText(body.contact_email, 160);
    if (contactEmail && !EMAIL_RE.test(contactEmail)) return res.status(400).json({ error: 'contact_email must be a valid email.' });
    if (founderContentBlocked(name, body.address, body.service_times)) {
      return res.status(422).json({ error: 'This content does not fit the platform content rule.' });
    }
    const church = await db.createChurch({
      name, city,
      province: optionalText(body.province, 80), country: optionalText(body.country, 80),
      address: optionalText(body.address, 300), service_times: optionalText(body.service_times, 300),
      contact_email: contactEmail, website,
    });
    res.status(201).json({ ok: true, church });
  }));
  app.post('/api/founder/portfolios', wrap(async (req, res) => {
    if (!requireFounderSession(req, res)) return;
    const body = req.body || {};
    const name = cleanText(body.name);
    if (!name || name.length > 120) return res.status(400).json({ error: 'Portfolio name is required.' });
    const pictureUrl = body.picture_url ? cleanUrl(body.picture_url) : null;
    if (pictureUrl === undefined) return res.status(400).json({ error: 'picture_url must be a valid http(s) URL.' });
    const links = {};
    for (const field of ['website', 'blog']) {
      links[field] = body[field] ? cleanUrl(body[field]) : null;
      if (links[field] === undefined) return res.status(400).json({ error: `${field} must be a valid http(s) URL.` });
    }
    const socials = {
      instagram: cleanSocial(body.instagram, 'https://instagram.com/'),
      facebook: cleanSocial(body.facebook, 'https://facebook.com/'),
      tiktok: cleanSocial(body.tiktok, 'https://www.tiktok.com/@'),
      youtube: cleanSocial(body.youtube, 'https://youtube.com/@'),
    };
    if (Object.values(socials).includes(undefined)) return res.status(400).json({ error: 'Social links must be valid URLs or handles.' });
    if (founderContentBlocked(name, body.bio)) {
      return res.status(422).json({ error: 'This content does not fit the platform content rule.' });
    }
    const portfolio = await db.createPortfolio({
      name, user_id: null, bio: optionalText(body.bio, 2000),
      picture_url: pictureUrl, picture_data: null,
      ...socials, website: links.website, blog: links.blog, featured_links: [],
    });
    res.status(201).json({ ok: true, portfolio });
  }));

  // ---- Visitor analytics (Endel, 2026-12-19) ----
  // Privacy-friendly page views: the visitor id is a salted hash
  // of IP + user-agent; raw IP/UA are never stored, no cookies,
  // no private data. Path is a normalized section hash only
  // (query strings / tokens are stripped by the frontend and
  // re-validated here).
  app.post(
    '/api/analytics/pageview',
    pageViewLimit,
    wrap(async (req, res) => {
      const body = req.body || {};
      let path = cleanText(body.path).slice(0, 80);
      if (!/^#[a-z0-9][a-z0-9/_-]*$/i.test(path) && path !== '/') path = '#feed';
      let referrerHost = null;
      try {
        if (body.referrer) referrerHost = new URL(String(body.referrer)).hostname.slice(0, 120);
      } catch { referrerHost = null; }
      const salt = process.env.ANALYTICS_SALT || 'jesus-analytics-v1';
      const visitorHash = crypto.createHash('sha256')
        .update(`${salt}|${req.ip || ''}|${req.headers['user-agent'] || ''}`)
        .digest('hex').slice(0, 32);
      await db.recordPageView({ path, visitor_hash: visitorHash, referrer_host: referrerHost });
      res.json({ ok: true });
    })
  );
  // Founder Studio analytics: views/uniques today-7d-30d, daily
  // series, top pages, invite clicks/registrations, users/posts
  // growth, plus the full platform counts. Founder session only.
  app.get(
    '/api/founder/analytics',
    wrap(async (req, res) => {
      if (!requireFounderSession(req, res)) return;
      const analytics = await db.platformAnalytics();
      const settings = await db.getSettings();
      res.json({ ok: true, analytics, algorithm: settings.algorithm || null });
    })
  );

  // ---- JesusMind builder AI (Endel, 2026-12-19; renamed JesusMind 2026-12-20, ChristMind alias kept) ----
  // Guided builder AI (JesusMind) inside Founder Studio: natural commands in
  // English/French execute REAL founder actions (publish, pin,
  // design presets, algorithm setup, stats). Honest limit: no LLM
  // key is configured, so this is a command engine, not ChatGPT;
  // ASSISTANT_AI_API_KEY remains the future hook for a true model.
  const DESIGN_ACCENTS = { red: '#9E0A1F', blue: '#1D4ED8', purple: '#7C3AED', green: '#15803D' };
  async function mergeSetting(key, patch) {
    const settings = await db.getSettings();
    const next = { ...(settings[key] && typeof settings[key] === 'object' ? settings[key] : {}), ...patch };
    await db.setSetting(key, next);
    return next;
  }
  function cmNorm(s) {
    return String(s || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
  }
  async function christMindSingle(req, body) {
    const raw = cleanText(body.message).slice(0, 2000);
    const lang = cleanText(body.language).toLowerCase().startsWith('fr') ||
      /\b(bonjour|publie|ajoute|change|supprime|epingle|aide|merci|combien|membres|gens|cliquent|statistiques|activite|populaires|decouverte|plateforme)\b/.test(cmNorm(raw)) ? 'fr' : 'en';
    const fr = lang === 'fr';
    const t = cmNorm(raw);
    const say = (en, frText, action, data) => ({
      ok: true, reply: fr ? frText : en, action: action || 'chat',
      data: data || null, language: lang,
      suggestions: fr
        ? ['Les gens cliquent-ils sur la plateforme ?', 'Combien de membres ?', 'Publications populaires', 'Publie ce lien en documentaire: https://…']
        : ['Are people clicking the platform?', 'How many members?', 'Top posts', 'Publish this as a documentary: https://…'],
    });
    if (!raw) return say('Tell me what to build, Endel. Try "help".', 'Dis-moi quoi construire, Endel. Essaie « aide ».', 'help');
    if (founderContentBlocked(raw) && !/^(help|aide|stats|statistiques)/.test(t)) {
      // Publishing blocked content is refused; other commands pass.
      if (/(publish|publie|add|ajoute|share|partage|post)/.test(t)) {
        return say('I cannot publish that: no violent, political, or sexual/explicit content on JESUS. Jesus exalted, hope, faith and love.',
          'Je ne peux pas publier cela : aucun contenu violent, politique ou sexuel/explicite sur JESUS.', 'blocked');
      }
    }
    const urlMatch = raw.match(/https?:\/\/[^\s)]+/i);
    const url = urlMatch ? urlMatch[0].replace(/[.,;]+$/, '') : null;
    const afterColon = raw.includes(':') ? raw.slice(raw.indexOf(':') + 1).trim() : '';
    const quoted = (raw.match(/["«](.+?)["»]/) || [])[1] || null;

    // Help / explain platform
    if (/\b(help|aide|what can you do|que peux|explain|explique|commands|commandes|everything|anything|build anything|tout construire|jesusmind|christmind)\b/.test(t) &&
        !/(publish|publie|create|cree|build|construis|add|ajoute)\s+(a |an |the |une |un |le |la )?(page|section|post|reel|blog|verse|verset|church|eglise|portfolio)/.test(t)) {
      return say('I am JesusMind, your builder in Founder Studio, Endel. Tell me what to build and I execute it: create/edit/delete/hide your own pages and sections ("Create a page called Prayer Wall: text…", "List my pages"); publish post/reel/documentary/movie/podcast/music/blog/verse/announcement; pin/feature/edit title-text-category-destinations/delete content (delete asks confirmation); welcome/about/announcement/section titles; design accent, dark/light, icon size, feed density, font size, rounded/square corners; algorithm cadence/categories/Spotify/YouTube sources/run discovery; taste learning; linked socials sync/share/auto-share; moderation queue approve/reject; churches and portfolios add/edit/delete/list; users list/search, make moderator/admin/member (founder protected); media categories; real analytics answers. Multi-step works: "Create a page called Youth: … then pin latest then show stats". Honest limit: I am a guided builder executing supported commands, not a general LLM — if a request needs new code, I will say so clearly instead of faking it.',
        'Je suis JesusMind, ton constructeur dans le Studio du Fondateur, Endel. Dis-moi quoi construire et je l’exécute : créer/modifier/supprimer/cacher tes pages et sections (« Crée une page appelée Mur de prière : texte… ») ; publier post/reel/documentaire/film/podcast/musique/blog/verset/annonce ; épingler/mettre à la une/modifier/supprimer (confirmation avant suppression) ; bienvenue/à propos/annonce/titres ; design couleur, sombre/clair, icônes, densité, taille du texte, coins ronds/carrés ; algorithme, goût appris, réseaux liés, modération, églises, portfolios, utilisateurs, catégories média, statistiques réelles. Plusieurs étapes : « Crée une page… puis épingle le dernier puis montre les statistiques ». Limite honnête : je suis un constructeur guidé qui exécute les commandes prises en charge, pas un modèle général — si ça demande du nouveau code, je le dis clairement.', 'help');
    }
    // Greeting / thanks — direct, warm, then useful next steps.
    if (/^(hi|hello|hey|bonjour|salut|peace|shalom)\b/.test(t) && t.length < 40) {
      return say('Peace, Endel. I am JesusMind, your builder. Ask me directly: "Are people clicking the platform?", "How many members?", "Top posts", or tell me what to build.',
        'Paix, Endel. Je suis JesusMind, ton constructeur. Demande-moi directement : « Les gens cliquent-ils sur la plateforme ? », « Combien de membres ? », « Publications populaires », ou dis-moi quoi construire.', 'chat');
    }
    if (/\b(thank|thanks|merci)\b/.test(t) && t.length < 60) {
      return say('You are welcome, Endel. Thank God. What shall we build next?',
        'Avec plaisir, Endel. Merci à Dieu. Que construisons-nous ensuite ?', 'chat');
    }

    // Media moderation queue (Endel, 2026-12-19): uncertain user
    // submissions wait for him; JesusMind lists/approves/rejects.
    if (/(moderation|pending submissions|submissions to review|review queue|media queue|soumissions en attente|file de moderation|a approuver)/.test(t) ||
        /(approve|reject|approuve|rejette).*(submission|soumission|media)/.test(t)) {
      const pending = await db.listMediaSubmissions({ status: 'pending', limit: 50 });
      const idHit = t.match(/#(\d+)\b/) || t.match(/\bid\s*(\d+)\b/);
      const target = idHit
        ? await db.getMediaSubmission(Number(idHit[1]))
        : pending[0];
      if (/(approve|approuve)/.test(t)) {
        if (!target) return say('No media submission is waiting for your review.',
          'Aucune soumission média en attente de ta révision.', 'moderation_empty');
        if (founderContentBlocked(target.title, target.text, target.media_url, target.image_url)) {
          return say('I cannot approve that: it breaks the content rule (no violent, political, sexual or explicit content).',
            'Je ne peux pas approuver cela : cela brise la règle de contenu.', 'moderation_blocked');
        }
        let submission = await db.updateMediaSubmission(target.id, {
          status: 'approved', decision: 'founder', reason: 'Approved by Endel via JesusMind.',
          reviewed_by: req.user.id, reviewed_at: new Date().toISOString(),
        });
        const post = await publishMediaSubmission(submission);
        submission = await db.updateMediaSubmission(target.id, { post_id: post.id });
        await notifyMediaDecision(submission, req.user.id);
        const left = await db.countPendingMediaSubmissions();
        return say(`Approved and published in Christian Media: "${submission.title || submission.media_url}" by ${submission.author_name}. ${left} still waiting for your review.`,
          `Approuvé et publié dans les Médias chrétiens : « ${submission.title || submission.media_url} » par ${submission.author_name}. ${left} encore en attente.`,
          'moderation_approve', { submission, post, pending_count: left });
      }
      if (/(reject|rejette|refuse)/.test(t)) {
        if (!target) return say('No media submission is waiting for your review.',
          'Aucune soumission média en attente de ta révision.', 'moderation_empty');
        const submission = await db.updateMediaSubmission(target.id, {
          status: 'rejected', decision: 'founder', reason: 'Not approved by Endel via JesusMind.',
          reviewed_by: req.user.id, reviewed_at: new Date().toISOString(),
        });
        await notifyMediaDecision(submission, req.user.id);
        const left = await db.countPendingMediaSubmissions();
        return say(`Rejected: "${submission.title || submission.media_url}". It will not appear on JESUS. ${left} still waiting.`,
          `Rejeté : « ${submission.title || submission.media_url} ». ${left} encore en attente.`,
          'moderation_reject', { submission, pending_count: left });
      }
      if (!pending.length) {
        return say('Your moderation queue is empty. Clear Christian media is auto-approved; only difficult submissions come to you.',
          'Ta file de modération est vide. Les médias chrétiens clairs sont approuvés automatiquement ; seuls les cas difficiles viennent à toi.',
          'moderation', { pending_count: 0, submissions: [] });
      }
      const lines = pending.slice(0, 10).map((x) =>
        `#${x.id} "${x.title || x.media_url}" (${x.category}, ${x.media_platform || 'link'}) by ${x.author_name} — ${x.reason || 'needs review'} — ${x.media_url}`);
      return say(`${pending.length} media submission(s) waiting for your review, Endel:\n${lines.join('\n')}\nSay "approve submission #${pending[0].id}" or "reject submission #${pending[0].id}", or open Studio → Moderation to edit first.`,
        `${pending.length} soumission(s) média en attente de ta révision, Endel :\n${lines.join('\n')}\nDis « approuve la soumission #${pending[0].id} » ou ouvre Studio → Modération.`,
        'moderation', { pending_count: pending.length, submissions: pending });
    }

    // Founder taste + linked socials (Endel, 2026-12-19).
    const socialPlatformHit = [
      ['youtube', /\byoutube\b/], ['instagram', /\binstagram\b/],
      ['tiktok', /\btiktok\b/], ['facebook', /\bfacebook\b/],
      ['spotify', /\bspotify\b/], ['amazon-music', /amazon( music)?/],
    ].find(([, re]) => re.test(t));
    if (/(taste|learned|learning|learn more|gout|appris|apprentissage|apprends)/.test(t) ||
        /(what.*(like|comment)|mes j aime|mes likes|from my likes)/.test(t)) {
      if (/(reset|reinitialise|efface|clear)/.test(t)) {
        await saveTasteSettings({ reset_at: new Date().toISOString() });
        return say('Taste learning reset. Your Likes and comments stay, but the algorithm will learn again from new ones.',
          'Apprentissage du goût réinitialisé. Tes J’aime et commentaires restent, l’algorithme réapprendra des nouveaux.', 'taste_reset');
      }
      if (/(off|stop|desactive|arrete)/.test(t)) {
        await saveTasteSettings({ enabled: false });
        return say('Taste learning is off. Discovery returns to newest/category rotation.',
          'Apprentissage du goût arrêté.', 'taste_off');
      }
      if (/(on|active|enable)/.test(t) && !/(what|show|montre|learned|appris)/.test(t)) {
        await saveTasteSettings({ enabled: true });
        return say('Taste learning is on. Like, Amen, Save and comment — I will share more like those.',
          'Apprentissage du goût activé. Aime, Amen, enregistre et commente — je partagerai plus de ce genre.', 'taste_on');
      }
      const strengthHit = t.match(/strength\s*(\d+(?:\.\d+)?)|force\s*(\d+(?:\.\d+)?)/);
      if (strengthHit) {
        const strength = Math.max(0, Math.min(3, Number(strengthHit[1] || strengthHit[2])));
        await saveTasteSettings({ strength, enabled: strength > 0 });
        return say(`Taste strength is now ${strength}.`, `Force du goût : ${strength}.`, 'taste_strength');
      }
      const catWords2 = { faith: 'faith', foi: 'faith', encouragement: 'encouragement', prophetic: 'prophetic', prophetique: 'prophetic', worship: 'worship', louange: 'worship', podcast: 'podcast', movies: 'movies', films: 'movies', documentaries: 'documentaries', documentaires: 'documentaries' };
      const boostCat = Object.keys(catWords2).find((w) => new RegExp(`\\b${w}\\b`).test(t));
      if (/(more|plus|boost|learn|apprends)/.test(t) && (boostCat || quoted)) {
        const { profile } = await founderTasteProfile();
        if (boostCat) {
          const boosts = { ...(profile.settings.boost_categories || {}) };
          boosts[catWords2[boostCat]] = Math.min(3, Number(boosts[catWords2[boostCat]] || 0) + 1);
          await saveTasteSettings({ boost_categories: boosts, enabled: true });
          return say(`I will share more ${catWords2[boostCat]} content.`, `Je partagerai plus de contenu ${catWords2[boostCat]}.`, 'taste_boost');
        }
        const boosts = { ...(profile.settings.boost_keywords || {}) };
        boosts[quoted.toLowerCase()] = Math.min(3, Number(boosts[quoted.toLowerCase()] || 0) + 1);
        await saveTasteSettings({ boost_keywords: boosts, enabled: true });
        return say(`I will share more content about “${quoted}”.`, `Je partagerai plus de contenu sur « ${quoted} ».`, 'taste_boost');
      }
      const { profile } = await founderTasteProfile();
      const names = (list) => list.length ? list.map((x) => x.name).join(', ') : 'not learned yet';
      return say(
        `What I learned from you: ${profile.totals.likes} Likes, ${profile.totals.amens} Amens, ${profile.totals.saves} Saves and ${profile.totals.comments} comments on ${profile.totals.posts} posts. Taste learning is ${profile.enabled ? 'on' : 'off'}, strength ${profile.strength}. Top categories: ${names(profile.top_categories.slice(0, 4))}. Top sources: ${names(profile.top_sources.slice(0, 4))}. Keywords: ${names(profile.top_keywords.slice(0, 8))}. Languages: ${names(profile.top_languages)}. I boost similar discovery, while the content rule and caps still win. Say “learn more worship”, “reset my taste”, or open Studio → Taste.`,
        `Ce que j’ai appris de toi : ${profile.totals.likes} J’aime, ${profile.totals.amens} Amens, ${profile.totals.saves} enregistrements et ${profile.totals.comments} commentaires sur ${profile.totals.posts} publications. Apprentissage ${profile.enabled ? 'activé' : 'arrêté'}, force ${profile.strength}. Catégories : ${names(profile.top_categories.slice(0, 4))}. Sources : ${names(profile.top_sources.slice(0, 4))}. Mots-clés : ${names(profile.top_keywords.slice(0, 8))}. Langues : ${names(profile.top_languages)}.`,
        'taste', { taste: publicTaste(profile) });
    }
    if (/(social|reseaux|accounts|comptes|youtube|instagram|tiktok|facebook|spotify|amazon)/.test(t) &&
        /(show|list|sync|synchronise|share|partage|auto|connect|link|montre|mes|my)/.test(t)) {
      const accounts = await seededSocialAccounts();
      if (url && socialPlatformHit && /(share|partage|sync|synchronise|publish|publie)/.test(t)) {
        const account = await db.getFounderSocialAccount(socialPlatformHit[0]);
        const result = await discovery.syncFounderSocialAccount(db, account, {
          links: [url], userId: req.user.id,
        });
        return say(result.added
          ? `Shared your ${socialPlatformHit[0]} content on JESUS.`
          : `I did not share it: ${result.error || 'it is already on JESUS (dedupe).'}`,
          result.added ? `Ton contenu ${socialPlatformHit[0]} est partagé sur JESUS.` : `Non partagé : ${result.error || 'déjà sur JESUS.'}`,
          'social_share', { result });
      }
      if (socialPlatformHit && /auto/.test(t) && /(on|off|active|desactive|arrete)/.test(t)) {
        const account = await db.getFounderSocialAccount(socialPlatformHit[0]);
        const auto = !/(off|desactive|arrete)/.test(t);
        const normalized = normalizeSocialAccount(socialPlatformHit[0], account, { auto_share: auto });
        const updated = await db.upsertFounderSocialAccount(normalized.account);
        const decorated = decorateSocialAccount(updated);
        return say(`${socialPlatformHit[0]} auto-share is ${auto ? 'on' : 'off'}. ${decorated.capability.note}`,
          `Partage automatique ${socialPlatformHit[0]} ${auto ? 'activé' : 'arrêté'}.`, 'social_auto', { account: decorated });
      }
      if (/(sync|synchronise)/.test(t)) {
        if (socialPlatformHit) {
          const account = await db.getFounderSocialAccount(socialPlatformHit[0]);
          const result = await discovery.syncFounderSocialAccount(db, account, { userId: req.user.id });
          return say(result.needs_setup
            ? `${socialPlatformHit[0]} is linked, but auto-sync needs setup: ${result.note} You can paste your own content link in Studio → Socials and Share now.`
            : `${socialPlatformHit[0]} sync done: ${result.added} new shared, ${result.skipped} skipped/deduped${result.error ? `, error: ${result.error}` : ''}.`,
            result.needs_setup ? `${socialPlatformHit[0]} est lié, mais la synchronisation automatique demande une configuration : ${result.note}` : `Synchronisation ${socialPlatformHit[0]} terminée : ${result.added} nouveaux partagés.`,
            'social_sync', { result });
        }
        const result = await discovery.syncFounderSocials(db, { autoOnly: true, userId: req.user.id });
        return say(`Social auto-sync done: ${result.added} new shared, ${result.skipped} skipped/deduped. Manual platforms still need a pasted content link or official API setup.`,
          `Synchronisation sociale terminée : ${result.added} nouveaux partagés.`, 'social_sync', result);
      }
      const lines = accounts.map((a) =>
        `• ${a.platform}: ${a.handle || a.display_name || 'not linked yet'} — auto-share ${a.auto_share ? 'on' : 'off'}, ${a.capability.auto_sync ? 'auto-sync ready' : 'manual share'}, shared ${a.shared_count}${a.last_synced_at ? `, last sync ${a.last_synced_at}` : ''}`);
      return say(`Your linked socials:\n${lines.join('\n')}\nOpen Studio → Socials to connect handles/URLs, turn auto-share on/off, sync now, or paste your own content link and Share now.`,
        `Tes réseaux liés :\n${lines.join('\n')}\nOuvre Studio → Réseaux pour connecter, synchroniser ou partager un lien.`,
        'socials', { accounts });
    }
    // Analytics — real numbers, direct answers (Endel, 2026-12-19).
    // Questions about people/clicks/members/activity/top/recent/
    // discovery status are answered from db.platformAnalytics();
    // private contents are never read. Action commands (publish,
    // delete, design, algorithm changes with values) fall through.
    const isQuestion = /\?/.test(raw) ||
      /^(are|is|how|what|who|when|show|tell|give|combien|est-ce|quels?|quelles?|montre|dis)/.test(t);
    const analyticsTopic =
      /(click|clique|visitor|visiteur|traffic|trafic|people|gens|audience|member|membre|user|utilisateur|account|compte|how many|combien|activit|top post|popular|populaire|most liked|recent|dernier|latest|nouveau|discovery status|algorithm status|etat de l algorithme|messages|reactions|likes|comments|commentaires|stats|statistics|statistiques|overview|how is|comment va|doing|invite|invitation|growth|croissance|views|vues)/.test(t);
    const isActionCommand = Boolean(url) ||
      /^(publish|publie|delete|supprime|pin|epingle|feature|edit|modifie|change|set|add|ajoute|run|lance|remove|retire)\b/.test(t);
    if (analyticsTopic && !isActionCommand && (isQuestion || /\b(stats|statistics|statistiques|overview|top|recent|activity|activite)\b/.test(t))) {
      const a = await db.platformAnalytics();
      const settings = await db.getSettings();
      const algo = settings.algorithm || {};
      const topList = a.top_posts.filter((p) => p.title)
        .map((p, i) => `${i + 1}. "${p.title}" — ${p.reactions} reactions, ${p.comments} comments`).join('\n');
      const recentList = a.recent_posts.filter((p) => p.title)
        .map((p) => `• "${p.title}"${p.category ? ` (${p.category})` : ''}`).join('\n');
      const memberList = a.recent_members.map((m) => m.display_name).join(', ');
      const followUps = fr
        ? ['Combien de membres ?', 'Publications populaires', 'Activité récente', 'État de la découverte']
        : ['How many members?', 'Top posts', 'Recent activity', 'Discovery status'];
      const answer = (en, frText, action) => ({
        ...say(en, frText, action || 'analytics', { analytics: a, algorithm: algo }),
        suggestions: followUps,
      });
      if (/(click|clique|visitor|visiteur|traffic|trafic|people|gens|audience)/.test(t)) {
        return answer(
          `Direct answer: ${a.views.today_24h} page views in the last 24h from ${a.views.unique_24h} unique visitors; ${a.views.last_7d} views / ${a.views.unique_7d} uniques in 7 days; ${a.views.last_30d} views / ${a.views.unique_30d} uniques in 30 days. Invite links: ${a.invites.clicks} clicks, ${a.invites.registrations} joined. Members: ${a.users.total} (${a.users.new_7d} new in 7 days). Top page: ${a.views.top_pages[0] ? `${a.views.top_pages[0].path} (${a.views.top_pages[0].views} views)` : 'counting starts now'}.`,
          `Réponse directe : ${a.views.today_24h} vues de pages en 24 h par ${a.views.unique_24h} visiteurs uniques ; ${a.views.last_7d} vues / ${a.views.unique_7d} uniques en 7 jours ; ${a.views.last_30d} vues / ${a.views.unique_30d} uniques en 30 jours. Invitations : ${a.invites.clicks} clics, ${a.invites.registrations} inscriptions. Membres : ${a.users.total} (${a.users.new_7d} nouveaux en 7 jours). Page principale : ${a.views.top_pages[0] ? `${a.views.top_pages[0].path} (${a.views.top_pages[0].views} vues)` : 'comptage qui commence'}.`,
          'analytics_clicks');
      }
      if (/(member|membre|user|utilisateur|account|compte|joined|inscrit)/.test(t)) {
        return answer(
          `${a.users.total} member accounts. New: ${a.users.new_24h} in 24h, ${a.users.new_7d} in 7 days, ${a.users.new_30d} in 30 days. ${a.users.referred} joined through an invite. Latest members: ${memberList || 'none yet'}.`,
          `${a.users.total} comptes membres. Nouveaux : ${a.users.new_24h} en 24 h, ${a.users.new_7d} en 7 jours, ${a.users.new_30d} en 30 jours. ${a.users.referred} ont rejoint par invitation. Derniers membres : ${memberList || 'aucun'}.`,
          'analytics_users');
      }
      if (/(top|popular|populaire|most liked|best|meilleur)/.test(t)) {
        return answer(
          topList ? `Top posts by reactions:\n${topList}\nTotal engagement: ${a.reactions.likes} likes, ${a.reactions.amens} amens, ${a.reactions.saves} saves, ${a.comments.total} comments.`
            : `No reacted posts yet. Totals: ${a.reactions.total} reactions, ${a.comments.total} comments across ${a.posts.total} posts.`,
          topList ? `Publications populaires :\n${topList}\nTotal : ${a.reactions.likes} j’aime, ${a.reactions.amens} amens, ${a.reactions.saves} enregistrements, ${a.comments.total} commentaires.`
            : `Aucune publication avec réactions pour l’instant. Total : ${a.reactions.total} réactions, ${a.comments.total} commentaires, ${a.posts.total} publications.`,
          'analytics_top');
      }
      if (/(recent|dernier|latest|nouveau|activit)/.test(t)) {
        return answer(
          `Recent activity: ${a.posts.new_24h} new posts in 24h (${a.posts.new_7d} in 7 days), ${a.users.new_7d} new members in 7 days, ${a.messages.new_24h} messages in 24h, ${a.comments.new_7d} comments in 7 days.\nLatest posts:\n${recentList || '• none yet'}`,
          `Activité récente : ${a.posts.new_24h} nouvelles publications en 24 h (${a.posts.new_7d} en 7 jours), ${a.users.new_7d} nouveaux membres en 7 jours, ${a.messages.new_24h} messages en 24 h, ${a.comments.new_7d} commentaires en 7 jours.\nDernières publications :\n${recentList || '• aucune'}`,
          'analytics_recent');
      }
      if (/(discovery|decouverte|algorithm|algorithme)/.test(t)) {
        return answer(
          `Algorithm status: Feed every ${algo.feed_minutes || 60} min, Media every ${algo.media_minutes || 10} min, Spotify ${algo.spotify_enabled === false ? 'off' : 'on'}. ${a.discovery.enabled_sources}/${a.discovery.sources} sources enabled, ${a.posts.discovery} discovery posts shared, last source run ${a.discovery.last_run_at || 'not recorded yet'}, ${a.discovery.sources_with_errors} sources with errors. Say "run discovery now" to feed Media immediately.`,
          `État de l’algorithme : Fil chaque ${algo.feed_minutes || 60} min, Médias chaque ${algo.media_minutes || 10} min, Spotify ${algo.spotify_enabled === false ? 'arrêté' : 'actif'}. ${a.discovery.enabled_sources}/${a.discovery.sources} sources actives, ${a.posts.discovery} publications découvertes partagées, dernière exécution ${a.discovery.last_run_at || 'non enregistrée'}, ${a.discovery.sources_with_errors} sources en erreur. Dis « lance la découverte » pour nourrir les Médias maintenant.`,
          'analytics_discovery');
      }
      if (/(message)/.test(t)) {
        return answer(
          `${a.messages.total} messages total (${a.messages.new_24h} in 24h, ${a.messages.new_7d} in 7 days) across ${a.conversations.groups} groups, ${a.conversations.teams} teams and ${a.conversations.dms} private DMs. I count them only — I never read private contents.`,
          `${a.messages.total} messages au total (${a.messages.new_24h} en 24 h, ${a.messages.new_7d} en 7 jours) dans ${a.conversations.groups} groupes, ${a.conversations.teams} équipes et ${a.conversations.dms} messages privés. Je les compte seulement — je ne lis jamais les contenus privés.`,
          'analytics_messages');
      }
      if (/(invite|invitation|inviter)/.test(t)) {
        const inviters = a.top_inviters.filter((i) => i.inviter_name)
          .map((i) => `${i.inviter_name}: ${i.clicks} clicks, ${i.registrations} joined`).join('\n');
        return answer(
          `Invites: ${a.invites.clicks} clicks, ${a.invites.registrations} joined, ${a.invites.codes} invite codes.${inviters ? `\nTop inviters:\n${inviters}` : ''}\nYour invite tools: https://jesuschristcanada.com/#invite`,
          `Invitations : ${a.invites.clicks} clics, ${a.invites.registrations} inscriptions, ${a.invites.codes} codes.${inviters ? `\nMeilleurs inviteurs :\n${inviters}` : ''}\nTes outils d’invitation : https://jesuschristcanada.com/#invite`,
          'analytics_invites');
      }
      // Overview / stats / how is the platform doing
      return answer(
        `JESUS platform now, with real numbers:\n• Members: ${a.users.total} (${a.users.new_7d} new in 7 days)\n• Visitors: ${a.views.today_24h} views/${a.views.unique_24h} uniques in 24h, ${a.views.last_7d}/${a.views.unique_7d} in 7 days\n• Invite clicks: ${a.invites.clicks}, joined by invite: ${a.invites.registrations}\n• Posts: ${a.posts.total} (${a.posts.media} media, ${a.posts.discovery} discovery, ${a.posts.new_24h} new in 24h)\n• Engagement: ${a.reactions.likes} likes, ${a.reactions.amens} amens, ${a.reactions.saves} saves, ${a.comments.total} comments\n• Messages: ${a.messages.total} (${a.messages.new_24h} in 24h) — counts only, never contents\n• Churches: ${a.churches}, portfolios: ${a.portfolios}, prayer requests: ${a.prayer_requests.total}\n• Discovery: ${a.discovery.enabled_sources}/${a.discovery.sources} sources on, last run ${a.discovery.last_run_at || 'not recorded'}\nAsk me "top posts", "recent activity" or "are people clicking?" for detail.`,
        `Plateforme JESUS maintenant, avec de vrais chiffres :\n• Membres : ${a.users.total} (${a.users.new_7d} nouveaux en 7 jours)\n• Visiteurs : ${a.views.today_24h} vues/${a.views.unique_24h} uniques en 24 h, ${a.views.last_7d}/${a.views.unique_7d} en 7 jours\n• Clics d’invitation : ${a.invites.clicks}, inscriptions par invitation : ${a.invites.registrations}\n• Publications : ${a.posts.total} (${a.posts.media} médias, ${a.posts.discovery} découvertes, ${a.posts.new_24h} nouvelles en 24 h)\n• Engagement : ${a.reactions.likes} j’aime, ${a.reactions.amens} amens, ${a.reactions.saves} enregistrements, ${a.comments.total} commentaires\n• Messages : ${a.messages.total} (${a.messages.new_24h} en 24 h) — comptes seulement, jamais les contenus\n• Églises : ${a.churches}, portfolios : ${a.portfolios}, demandes de prière : ${a.prayer_requests.total}\n• Découverte : ${a.discovery.enabled_sources}/${a.discovery.sources} sources actives, dernière exécution ${a.discovery.last_run_at || 'non enregistrée'}`,
        'analytics');
    }
    // What should I do next — recommendation from the numbers.
    if (/(what should|next step|recommend|suggest|que faire|prochaine etape|conseil)/.test(t)) {
      const a = await db.platformAnalytics();
      const tips = [];
      if (a.invites.clicks < 10) tips.push('share your invite link/QR on WhatsApp and Facebook — invite clicks are still low');
      if (a.users.new_7d === 0) tips.push('invite your church and first members this week');
      if (a.posts.new_24h === 0) tips.push('publish a reel or documentary today, or say "run discovery now"');
      if (a.churches < 3) tips.push('add churches with "Add church: Name in City"');
      if (!tips.length) tips.push('keep feeding Media, pin the best post, and invite more churches');
      return say(`Next best steps: ${tips.join('; ')}. (${a.users.total} members, ${a.invites.clicks} invite clicks, ${a.posts.total} posts.)`,
        `Prochaines étapes : ${tips.join(' ; ')}. (${a.users.total} membres, ${a.invites.clicks} clics d’invitation, ${a.posts.total} publications.)`, 'recommend');
    }
    // Run discovery now
    if (/(run|launch|lance|demarre).*(discovery|decouverte|algorithm|algorithme)/.test(t) || /\bdiscovery now\b/.test(t)) {
      const mode = /\b(feed|fil)\b/.test(t) ? 'feed' : 'media';
      const summary = await discovery.runDiscovery(db, { mode });
      return say(`Discovery ${mode} run done: ${summary.added} new shared, ${summary.skipped} skipped, ${summary.purged || 0} blocked removed.`,
        `Découverte ${mode} terminée : ${summary.added} nouveaux partagés, ${summary.skipped} ignorés.`, 'discovery_run', summary);
    }
    // Algorithm cadence / spotify / categories / source
    if (/(algorithm|algorithme|discovery|decouverte|spotify|cadence|every|chaque|category|categorie|source|youtube)/.test(t) &&
        /(minute|hour|heure|spotify|category|categorie|source|channel|chaine|youtube|every|chaque|on|off|active|desactive)/.test(t)) {
      const patch = {};
      const mins = t.match(/(\d+)\s*(min|minute)/);
      const hours = t.match(/(\d+)\s*(h|hour|heure)/);
      const value = mins ? Number(mins[1]) : hours ? Number(hours[1]) * 60 : null;
      if (value) {
        if (/\b(feed|fil)\b/.test(t)) patch.feed_minutes = Math.min(1440, Math.max(5, value));
        else patch.media_minutes = Math.min(1440, Math.max(2, value));
      }
      if (/spotify/.test(t)) patch.spotify_enabled = !/(off|stop|desactive|arrete|sans)/.test(t);
      const catWords = { faith: 'faith', foi: 'faith', encouragement: 'encouragement', prophetic: 'prophetic', prophetique: 'prophetic', worship: 'worship', louange: 'worship', podcast: 'podcast', podcasts: 'podcast', movies: 'movies', films: 'movies', documentaries: 'documentaries', documentaires: 'documentaries' };
      const catHit = Object.keys(catWords).find((w) => new RegExp(`\\b${w}\\b`).test(t));
      if (catHit && /(off|disable|desactive|stop|on|enable|active)/.test(t) && !value) {
        const settings = await db.getSettings();
        const disabled = new Set((settings.algorithm || {}).disabled_categories || []);
        if (/(off|disable|desactive|stop)/.test(t)) disabled.add(catWords[catHit]);
        else disabled.delete(catWords[catHit]);
        patch.disabled_categories = [...disabled];
      }
      const handle = (raw.match(/@[\w.]{2,60}/) || [])[0];
      const channelId = (raw.match(/\bUC[\w-]{20,}\b/) || [])[0];
      if ((handle || channelId) && /(source|channel|chaine|youtube|add|ajoute)/.test(t)) {
        const source = await db.upsertDiscoverySource({
          platform: 'youtube', handle: handle || channelId,
          name: handle || channelId, external_id: channelId || null,
          url: handle ? `https://www.youtube.com/${handle}` : null,
          trust: 'trusted', category: catHit ? catWords[catHit] : 'faith',
          enabled: Boolean(channelId),
        });
        return say(channelId
          ? `Trusted YouTube source added and enabled: ${handle || channelId}. Discovery will share its good Christian content.`
          : `Source ${handle} saved. To activate it I need its channel ID (starts with UC…), because discovery reads the channel feed. Send: "Add YouTube source ${handle} UC…"`,
          channelId ? `Source YouTube ajoutée et activée : ${handle || channelId}.`
            : `Source ${handle} enregistrée. Il me faut son ID de chaîne (UC…) pour l’activer.`, 'algorithm_source', { source });
      }
      if (Object.keys(patch).length) {
        const algorithm = await mergeSetting('algorithm', patch);
        return say(`Algorithm updated: Feed every ${algorithm.feed_minutes || 60} min, Media every ${algorithm.media_minutes || 10} min, Spotify ${algorithm.spotify_enabled === false ? 'off' : 'on'}${algorithm.disabled_categories && algorithm.disabled_categories.length ? `, categories off: ${algorithm.disabled_categories.join(', ')}` : ''}. It applies without redeploy.`,
          `Algorithme mis à jour : Fil chaque ${algorithm.feed_minutes || 60} min, Médias chaque ${algorithm.media_minutes || 10} min, Spotify ${algorithm.spotify_enabled === false ? 'arrêté' : 'actif'}.`, 'algorithm', { algorithm });
      }
    }
    // Design presets
    const accentHit = Object.keys(DESIGN_ACCENTS).find((c) =>
      new RegExp(`\\b(${c}|${{ red: 'rouge', blue: 'bleu', purple: 'violet', green: 'vert' }[c]})\\b`).test(t));
    if (accentHit && /(accent|color|couleur|design|theme|rouge|bleu|violet|vert|red|blue|purple|green)/.test(t)) {
      const design = await mergeSetting('design', { accent: accentHit });
      return say(`Design updated: accent is now ${accentHit}. Everyone sees it on refresh.`,
        `Design mis à jour : couleur ${accentHit}.`, 'design', { design });
    }
    if (/(dark|sombre|light|clair)/.test(t) && /(default|defaut|mode|theme|design)/.test(t)) {
      const theme = /(dark|sombre)/.test(t) ? 'dark' : 'light';
      const design = await mergeSetting('design', { default_theme: theme });
      return say(`Design updated: ${theme} is the default for new visitors (their own toggle still wins).`,
        `Design mis à jour : mode ${theme === 'dark' ? 'sombre' : 'clair'} par défaut.`, 'design', { design });
    }
    if (/(icon|icone)/.test(t) && /(big|large|grand|small|petit|size|taille)/.test(t)) {
      const size = /(small|petit)/.test(t) ? 'small' : 'large';
      const design = await mergeSetting('design', { icon_size: size });
      return say(`Design updated: icons are ${size}.`, `Design mis à jour : icônes ${size === 'small' ? 'petites' : 'grandes'}.`, 'design', { design });
    }
    if (/(density|densite|compact|spacious|feed|fil)/.test(t) && /(compact|dense|spacious|large|density|densite)/.test(t)) {
      const density = /compact|dense/.test(t) ? 'compact' : 'comfortable';
      const design = await mergeSetting('design', { feed_density: density });
      return say(`Design updated: Feed density ${density}.`, `Design mis à jour : densité du Fil ${density}.`, 'design', { design });
    }
    // Page texts
    const textValue = quoted || (afterColon && !url ? afterColon : null);
    if (textValue && /(welcome|bienvenue)/.test(t)) {
      await db.setSetting('welcome', optionalText(textValue, 300));
      return say(`Welcome message updated: "${textValue}"`, `Message de bienvenue mis à jour : « ${textValue} »`, 'settings');
    }
    if (textValue && /(announcement|annonce|banner|banniere)/.test(t) && !/(publish|publie)/.test(t)) {
      await db.setSetting('announcement', optionalText(textValue, 500));
      return say(`Announcement banner updated: "${textValue}"`, `Bannière mise à jour : « ${textValue} »`, 'settings');
    }
    if (textValue && /(about|mission|a propos)/.test(t)) {
      await db.setSetting('about_mission', optionalText(textValue, 2000));
      return say('About / mission updated for everyone.', 'À propos / mission mis à jour pour tout le monde.', 'settings');
    }
    if (textValue && /(title|titre|rename|renomme)/.test(t)) {
      const section = ['feed', 'bible', 'media', 'messages', 'blog', 'community', 'churches']
        .find((k) => new RegExp(`\\b${k}\\b`).test(t)) || 'media';
      const settings = await db.getSettings();
      const titles = { ...(settings.section_titles || {}), [section]: optionalText(textValue, 80) };
      await db.setSetting('section_titles', titles);
      return say(`Section title updated: ${section} is now "${textValue}".`, `Titre mis à jour : ${section} = « ${textValue} »`, 'settings');
    }
    // Add church
    if (/(add|ajoute).*(church|eglise)/.test(t) && textValue) {
      const parts = textValue.split(/\s+(?:in|a|à)\s+/i);
      const name = optionalText(parts[0], 120);
      const city = optionalText(parts[1] || 'Joliette', 120);
      if (name) {
        const church = await db.createChurch({ name, city, province: null, country: null, address: null, service_times: null, contact_email: null, website: null });
        return say(`Church added: ${name}, ${city}. Visible in Churches.`, `Église ajoutée : ${name}, ${city}.`, 'church', { church });
      }
    }

    // ---- JesusMind expanded builder (Endel, 2026-12-20) ----
    const slugify = (v) => cmNorm(v).replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 48);
    const confirmNeeded = (en, frText, action, data) => ({
      ...say(en, frText, action, data), needs_confirmation: true, confirm_message: raw,
    });
    // Custom pages / sections he creates himself
    if (/(page|section)/.test(t) && /(create|build|add|make|cree|construis|ajoute|nouvelle|new)/.test(t) &&
        !/(delete|supprime|remove|retire|edit|modifie|list|show|montre|hide|cache)/.test(t)) {
      const named = raw.match(/(?:called|named|appel[ée]e?|nomm[ée]e?|intitul[ée]e?)\s+["«]?([^":»]+)["»]?\s*(?::|$)/i);
      const title = optionalText(quoted || (named && named[1]) || (afterColon && !url ? '' : ''), 80) ||
        optionalText((raw.match(/(?:page|section)\s+["«](.+?)["»]/i) || [])[1], 80);
      if (!title) return say('Name the page: "Create a page called Prayer Wall: Share your prayer requests here."',
        'Nomme la page : « Crée une page appelée Mur de prière : Partage tes demandes ici. »', 'page_help');
      const pageText = optionalText(afterColon && cmNorm(afterColon) !== cmNorm(title) ? afterColon : '', 4000) ||
        'Welcome to this page of the House of JESUS. Jesus is Lord.';
      if (founderContentBlocked(title, pageText)) return say('I cannot create that page: content rule.', 'Je ne peux pas créer cette page : règle de contenu.', 'blocked');
      const settings = await db.getSettings();
      const pages = Array.isArray(settings.custom_pages) ? settings.custom_pages : [];
      const slug = slugify(title) || 'page';
      const existing = pages.findIndex((x) => x.slug === slug);
      const page = { slug, title, text: pageText, visible: true, updated_at: new Date().toISOString() };
      if (existing >= 0) pages[existing] = { ...pages[existing], ...page }; else pages.push(page);
      await db.setSetting('custom_pages', pages.slice(0, 40));
      return say(`Page built, Endel: "${title}" is now in the JESUS menu for everyone at #page/${slug}. Say "edit page ${slug}: new text" to change it.`,
        `Page construite, Endel : « ${title} » est dans le menu JESUS pour tout le monde à #page/${slug}.`, 'page_create', { page, custom_pages: pages });
    }
    if (/(list|show|montre|mes|my).*(pages|sections)|(pages|sections).*(list|show)/.test(t)) {
      const settings = await db.getSettings();
      const pages = Array.isArray(settings.custom_pages) ? settings.custom_pages : [];
      return say(pages.length ? `Your pages:\n${pages.map((x) => `• ${x.title} (#page/${x.slug})${x.visible === false ? ' — hidden' : ''}`).join('\n')}`
        : 'No custom page yet. Say: "Create a page called Prayer Wall: Share your prayer requests here."',
        pages.length ? `Tes pages :\n${pages.map((x) => `• ${x.title} (#page/${x.slug})`).join('\n')}` : 'Aucune page personnalisée. Dis : « Crée une page appelée Mur de prière : … »',
        'page_list', { custom_pages: pages });
    }
    if (/(page|section)/.test(t) && /(edit|modifie|change|update|hide|cache|show|montre|delete|supprime|remove|retire)/.test(t)) {
      const settings = await db.getSettings();
      const pages = Array.isArray(settings.custom_pages) ? settings.custom_pages : [];
      const page = pages.find((x) => t.includes(x.slug) || t.includes(cmNorm(x.title))) || pages[pages.length - 1];
      if (!page) return say('No custom page found. Say "list my pages".', 'Aucune page trouvée. Dis « montre mes pages ».', 'page_none');
      if (/(delete|supprime|remove|retire)/.test(t)) {
        if (body.confirm !== true) return confirmNeeded(`Delete page "${page.title}" for everyone? Tap Confirm.`,
          `Supprimer la page « ${page.title} » pour tout le monde ? Touche Confirmer.`, 'confirm_delete', { slug: page.slug });
        const next = pages.filter((x) => x.slug !== page.slug);
        await db.setSetting('custom_pages', next);
        return say(`Page "${page.title}" deleted.`, `Page « ${page.title} » supprimée.`, 'page_delete', { custom_pages: next });
      }
      if (/(hide|cache)/.test(t) || (/(show|montre)/.test(t) && page.visible === false)) {
        page.visible = /(hide|cache)/.test(t) ? false : true;
        await db.setSetting('custom_pages', pages);
        return say(`Page "${page.title}" is now ${page.visible ? 'visible in the menu' : 'hidden from the menu'}.`,
          `Page « ${page.title} » ${page.visible ? 'visible' : 'cachée'}.`, 'page_visibility', { page });
      }
      if (textValue) {
        if (founderContentBlocked(textValue)) return say('I cannot use that text: content rule.', 'Texte refusé : règle de contenu.', 'blocked');
        page.text = optionalText(textValue, 4000); page.updated_at = new Date().toISOString();
        await db.setSetting('custom_pages', pages);
        return say(`Page "${page.title}" updated for everyone.`, `Page « ${page.title} » mise à jour.`, 'page_edit', { page });
      }
      return say(`Send the new text: "Edit page ${page.slug}: new text…"`, `Envoie le nouveau texte : « Modifie la page ${page.slug} : … »`, 'page_help');
    }
    // Design: font size + corners; clear texts
    if (/(font|text size|taille du texte|texte plus|bigger text|smaller text|text bigger|text smaller)/.test(t) && /(big|large|grand|small|petit|size|taille|plus|moins)/.test(t)) {
      const size = /(small|petit|moins)/.test(t) ? 'small' : 'large';
      const design = await mergeSetting('design', { font_scale: size });
      return say(`Design updated: text is ${size} site-wide.`, `Design mis à jour : texte ${size === 'small' ? 'petit' : 'grand'}.`, 'design', { design });
    }
    if (/(corner|coins|rounded|rond|square|carre)/.test(t) && /(design|corner|coins|rounded|rond|square|carre|make|change)/.test(t)) {
      const style = /(square|carre)/.test(t) ? 'square' : 'rounded';
      const design = await mergeSetting('design', { corner_style: style });
      return say(`Design updated: ${style} corners site-wide.`, `Design mis à jour : coins ${style === 'square' ? 'carrés' : 'ronds'}.`, 'design', { design });
    }
    if (/(clear|remove|retire|efface|supprime).*(announcement|annonce|banner|banniere|welcome|bienvenue)/.test(t)) {
      const key = /(welcome|bienvenue)/.test(t) ? 'welcome' : 'announcement';
      await db.setSetting(key, '');
      return say(`${key === 'welcome' ? 'Welcome message' : 'Announcement banner'} cleared.`,
        `${key === 'welcome' ? 'Message de bienvenue' : 'Bannière'} effacé.`, 'settings');
    }
    // Media categories he creates
    if (/(media categor|categorie media|category|categorie)/.test(t) && /(create|add|new|cree|ajoute|nouvelle)/.test(t)) {
      const name = optionalText(quoted || afterColon, 60);
      if (!name) return say('Name it: "Create media category: Testimonies"', 'Nomme-la : « Crée une catégorie média : Témoignages »', 'category_help');
      const settings = await db.getSettings();
      const cats = Array.isArray(settings.custom_media_categories) ? settings.custom_media_categories : [];
      if (!cats.some((c) => cmNorm(c.name) === cmNorm(name))) cats.push({ slug: slugify(name), name });
      await db.setSetting('custom_media_categories', cats.slice(0, 40));
      return say(`Media category built: "${name}". Publish into it from Studio or tell me "publish … in ${name}".`,
        `Catégorie média construite : « ${name} ».`, 'media_category', { custom_media_categories: cats });
    }
    // Users: list/search/roles/delete (founder protected)
    if (/(users|members|utilisateurs|membres)/.test(t) && /(list|show|search|find|montre|cherche|qui|who)/.test(t) &&
        !/(how many|combien)/.test(t)) {
      const users = await db.listUsers(500);
      const q = quoted ? cmNorm(quoted) : null;
      const shown = (q ? users.filter((u) => cmNorm(u.display_name).includes(q)) : users).slice(0, 25);
      return say(`${users.length} member account(s):\n${shown.map((u) => `• ${u.display_name} — ${u.role}`).join('\n') || '• none matching'}`,
        `${users.length} compte(s) membre :\n${shown.map((u) => `• ${u.display_name} — ${u.role}`).join('\n')}`,
        'users', { users: shown.map((u) => ({ id: u.id, display_name: u.display_name, role: u.role })) });
    }
    if (/(make|set|promote|demote|donne|retire).*(moderator|admin|member|moderateur|membre)/.test(t) || /(role)/.test(t)) {
      const role = /moderator|moderateur/.test(t) ? 'moderator' : /admin/.test(t) ? 'admin' : 'member';
      const users = await db.listUsers(500);
      const user = users.find((u) => t.includes(cmNorm(u.display_name)) && u.role !== 'founder');
      if (!user) return say('Which member? Say: "Make <member name> moderator". Founder role is protected and cannot be given or removed here.',
        'Quel membre ? Dis : « Mets <nom> modérateur ». Le rôle fondateur est protégé.', 'user_help');
      await db.updateUser(user.id, { role });
      return say(`${user.display_name} is now ${role}.`, `${user.display_name} est maintenant ${role}.`, 'user_role', { user_id: user.id, role });
    }
    if (/(delete|supprime|remove|retire).*(user|member|utilisateur|membre)/.test(t)) {
      const users = await db.listUsers(500);
      const user = users.find((u) => t.includes(cmNorm(u.display_name)));
      if (!user) return say('Which member? Say "list users" first.', 'Quel membre ? Dis « montre les utilisateurs ».', 'user_help');
      if (user.role === 'founder') return say('The founder account is protected. I will not delete it.', 'Le compte fondateur est protégé.', 'user_protected');
      if (body.confirm !== true) return confirmNeeded(`Delete member "${user.display_name}" and their account? Tap Confirm.`,
        `Supprimer le membre « ${user.display_name} » ? Touche Confirmer.`, 'confirm_delete', { user_id: user.id });
      await db.deleteResource('users', user.id);
      return say(`Member "${user.display_name}" deleted.`, `Membre « ${user.display_name} » supprimé.`, 'user_delete', { user_id: user.id });
    }
    // Portfolios + churches manage
    if (/(portfolio)/.test(t) && /(list|show|montre)/.test(t)) {
      const portfolios = await db.listPortfolios(200);
      return say(`${portfolios.length} portfolio(s):\n${portfolios.slice(0, 20).map((x) => `• #${x.id} ${x.name}`).join('\n')}`,
        `${portfolios.length} portfolio(s) :\n${portfolios.slice(0, 20).map((x) => `• #${x.id} ${x.name}`).join('\n')}`,
        'portfolios', { portfolios: portfolios.slice(0, 20) });
    }
    if (/(add|create|ajoute|cree).*(portfolio)/.test(t)) {
      const segments = afterColon ? afterColon.split(':').map((x) => x.trim()).filter(Boolean) : [];
      const name = optionalText(quoted || segments[0] || '', 120);
      if (!name) return say('Name it: "Add portfolio: Marie Grace: Singer for Jesus"', 'Nomme-le : « Ajoute un portfolio : Marie Grace : Chantre pour Jésus »', 'portfolio_help');
      const bio = optionalText(segments.slice(1).join(': ') || '', 1000);
      if (founderContentBlocked(name, bio)) return say('I cannot add that portfolio: content rule.', 'Portfolio refusé : règle de contenu.', 'blocked');
      const portfolio = await db.createPortfolio({ name, bio: bio || null, picture_url: null, picture_data: null, instagram: null, facebook: null, tiktok: null, youtube: null, website: null, blog: null, featured_links: [] });
      return say(`Portfolio built: ${name} (#${portfolio.id}), visible in Community/About.`,
        `Portfolio construit : ${name} (#${portfolio.id}).`, 'portfolio', { portfolio });
    }
    if (/(portfolio|church|eglise)/.test(t) && /(delete|supprime|remove|retire|edit|modifie)/.test(t)) {
      const isChurch = /(church|eglise)/.test(t);
      const items = isChurch ? await db.listChurches(500) : await db.listPortfolios(500);
      const idHit = t.match(/#(\d+)\b/) || t.match(/\bid\s*(\d+)\b/);
      const item = (idHit && items.find((x) => String(x.id) === idHit[1])) ||
        items.find((x) => t.includes(cmNorm(x.name)));
      if (!item) return say(`Which ${isChurch ? 'church' : 'portfolio'}? Say "list ${isChurch ? 'churches' : 'portfolios'}".`,
        `Lequel ? Dis « montre les ${isChurch ? 'églises' : 'portfolios'} ».`, 'manage_help');
      if (/(delete|supprime|remove|retire)/.test(t)) {
        if (body.confirm !== true) return confirmNeeded(`Delete ${isChurch ? 'church' : 'portfolio'} "${item.name}" for everyone? Tap Confirm.`,
          `Supprimer « ${item.name} » pour tout le monde ? Touche Confirmer.`, 'confirm_delete', { id: item.id });
        await db.deleteResource(isChurch ? 'churches' : 'portfolios', item.id);
        return say(`"${item.name}" deleted.`, `« ${item.name} » supprimé.`, isChurch ? 'church_delete' : 'portfolio_delete', { id: item.id });
      }
      if (textValue) {
        const field = isChurch && /(city|ville)/.test(t) ? 'city' : isChurch ? 'name' : 'bio';
        await db.updateResource(isChurch ? 'churches' : 'portfolios', item.id, { [field]: optionalText(textValue, 1000) });
        return say(`"${item.name}" updated (${field}).`, `« ${item.name} » mis à jour.`, 'manage_edit', { id: item.id, field });
      }
      return say(`Send the new text after a colon: "Edit ${isChurch ? 'church' : 'portfolio'} #${item.id}: …"`,
        `Envoie le nouveau texte après les deux-points.`, 'manage_help');
    }
    if (/(list|show|montre).*(churches|eglises)/.test(t)) {
      const churches = await db.listChurches(500);
      return say(`${churches.length} church(es):\n${churches.slice(0, 25).map((c) => `• #${c.id} ${c.name}, ${c.city || ''}`).join('\n') || '• none yet — "Add church: Name in City"'}`,
        `${churches.length} église(s) :\n${churches.slice(0, 25).map((c) => `• #${c.id} ${c.name}, ${c.city || ''}`).join('\n')}`,
        'churches', { churches: churches.slice(0, 25) });
    }

    // Pin / feature / delete / edit a post (by id, title words, or latest)
    const posts = await db.listPosts(100);
    const idMatch = t.match(/#(\d+)\b/) || t.match(/\bid\s*(\d+)\b/);
    let target = idMatch ? posts.find((p) => String(p.id) === idMatch[1]) : null;
    if (!target && /(latest|last|dernier|recent)/.test(t)) target = posts[0];
    if (!target && /(pin|epingle|feature|delete|supprime|edit|modifie)/.test(t)) {
      const words = t.replace(/[^a-z0-9 ]/g, ' ').split(/\s+/)
        .filter((w) => w.length > 3 && !['pin', 'feature', 'delete', 'edit', 'post', 'the', 'this', 'that', 'supprime', 'epingle', 'modifie'].includes(w));
      target = posts.find((p) => words.some((w) => cmNorm(`${p.title || ''} ${p.text || ''}`).includes(w)));
    }
    if (/(delete|supprime|remove|retire)/.test(t) && target) {
      if (body.confirm !== true) {
        return { ...say(`Delete "${target.title || target.text || ('#' + target.id)}" for everyone? Tap Confirm delete.`,
          `Supprimer « ${target.title || target.text || ('#' + target.id)} » pour tout le monde ? Touche Confirmer.`, 'confirm_delete', { post_id: target.id }),
          needs_confirmation: true, confirm_message: raw };
      }
      await db.deleteResource('posts', target.id);
      return say('Deleted. It is gone for everyone.', 'Supprimé pour tout le monde.', 'delete', { post_id: target.id });
    }
    if (target && /(pin|epingle|unpin)/.test(t)) {
      const pinned = !/(unpin|desepingle)/.test(t);
      await db.updateResource('posts', target.id, { pinned: pinned ? 1 : 0 });
      return say(pinned ? 'Pinned at the top.' : 'Unpinned.', pinned ? 'Épinglé en haut.' : 'Désépinglé.', 'pin', { post_id: target.id, pinned });
    }
    if (target && /(feature|featured|une|highlight)/.test(t)) {
      await db.updateResource('posts', target.id, { featured: 1 });
      return say('Featured with a ★ badge.', 'Mis à la une avec ★.', 'feature', { post_id: target.id });
    }
    if (target && /(category|categorie|move|deplace|only in|seulement|destinations?)/.test(t)) {
      const catMap2 = [[/documentar|documentaire/, 'documentaries'], [/movie|film/, 'movies'],
        [/podcast/, 'podcast'], [/music|musique|song|chanson/, 'music'],
        [/worship|louange/, 'worship'], [/prophetic|prophetique/, 'prophetic'],
        [/encouragement/, 'encouragement'], [/book|livre/, 'books'],
        [/reel|video/, 'videos'], [/faith|foi/, 'faith']];
      const cat = (catMap2.find(([re]) => re.test(t)) || [])[1];
      const dests = ['feed', 'community', 'media'].filter((d) => new RegExp(`\\b${d}\\b`).test(t));
      const patch = {};
      if (cat) patch.category = cat;
      if (dests.length && /(only|seulement|move|deplace|destination)/.test(t)) patch.destinations = dests.join(',');
      if (Object.keys(patch).length) {
        await db.updateResource('posts', target.id, patch);
        return say(`Post updated${cat ? ` in ${cat}` : ''}${patch.destinations ? `, shown in ${dests.join(', ')}` : ''}.`,
          `Publication mise à jour${cat ? ` dans ${cat}` : ''}.`, 'edit', { post_id: target.id, ...patch });
      }
    }
    if (target && /(rename|title|titre)/.test(t) && textValue) {
      await db.updateResource('posts', target.id, { title: optionalText(textValue, 200) });
      return say(`Post title updated: "${textValue}"`, `Titre mis à jour : « ${textValue} »`, 'edit', { post_id: target.id });
    }
    if (target && /(unfeature|remove feature|retire la une)/.test(t)) {
      await db.updateResource('posts', target.id, { featured: 0 });
      return say('Removed from featured.', 'Retiré de la une.', 'feature', { post_id: target.id, featured: false });
    }
    if (target && /(edit|modifie|change)/.test(t) && textValue) {
      await db.updateResource('posts', target.id, { text: optionalText(textValue, 8000) });
      return say('Post text updated for everyone.', 'Texte mis à jour pour tout le monde.', 'edit', { post_id: target.id });
    }
    // Publish link or text
    if (url || /(publish|publie|post|share|partage|add|ajoute)/.test(t)) {
      const kind = /(blog)/.test(t) ? 'blog'
        : /(verse|verset)/.test(t) ? 'verse'
        : /(announcement|annonce)/.test(t) ? 'announcement' : 'post';
      const catMap = [
        [/documentar|documentaire/, 'documentaries'], [/movie|film/, 'movies'],
        [/podcast/, 'podcast'], [/music|musique|song|chanson|spotify/, 'music'],
        [/worship|louange/, 'worship'], [/prophetic|prophetique/, 'prophetic'],
        [/encouragement/, 'encouragement'], [/book|livre/, 'books'],
        [/reel|video/, 'videos'], [/faith|foi/, 'faith'],
      ];
      const category = (catMap.find(([re]) => re.test(t)) || [])[1] || null;
      const cleanTitle = quoted || (afterColon && !url ? afterColon : null);
      const text = url ? (cleanTitle || '') : (textValue || raw.replace(/^(publish|publie|post|share|partage|add|ajoute)\b[:\s]*/i, ''));
      if (!url && !text) {
        return say('Send me the link or the text to publish. Example: "Publish this documentary: https://…"',
          'Envoie-moi le lien ou le texte à publier.', 'publish_help');
      }
      const mediaPlatform = detectMediaPlatform(url);
      const post = await db.createPost({
        author_name: req.user.display_name, user_id: req.user.id,
        title: url ? cleanTitle : null, kind, text: text || null,
        image_url: null, image_data: null,
        media_url: url, media_platform: mediaPlatform,
        source: 'founder', source_id: null,
        category: discovery.normalizeStoredCategory(category) ||
          discovery.classifyCategory({ title: `${cleanTitle || ''} ${text || ''}`, platform: mediaPlatform }),
        pinned: /(pin|epingle)/.test(t), featured: /(feature|une)/.test(t),
        destinations: ['feed', 'community', 'media'],
      });
      return say(`Published for everyone${post.category ? ` in ${post.category}` : ''}. It stays on the platform. Say "pin latest" to pin it.`,
        `Publié pour tout le monde${post.category ? ` dans ${post.category}` : ''}. Dis « épingle le dernier » pour l’épingler.`, 'publish', { post });
    }
    return say('I am JesusMind, your guided builder. I can build that with a clear command — try "help" for everything I execute, or give it step by step with "then". Try "help", or: "Publish this reel: https://…", "Change accent to purple", "Media algorithm every 5 minutes", "Show stats".',
      'Je suis JesusMind, ton constructeur guidé. Je peux le construire avec une commande claire — essaie « aide », ou donne les étapes avec « puis ». Essaie « aide », ou : « Publie ce reel : https://… », « Change la couleur en violet », « Statistiques ».', 'chat');
  }
  // JesusMind multi-step: "Create a page … then pin latest then
  // show stats" executes each step in order and reports all.
  async function christMind(req, body) {
    const raw = cleanText(body.message);
    const parts = raw.split(/\s+(?:and then|then|ensuite|puis)\s+|;\s*/i)
      .map((x) => x.trim()).filter(Boolean);
    if (parts.length < 2 || body.confirm === true) return christMindSingle(req, body);
    const results = [];
    for (const part of parts.slice(0, 6)) {
      const r = await christMindSingle(req, { ...body, message: part });
      results.push(r);
      if (r.needs_confirmation) {
        return { ...r, reply: `${results.slice(0, -1).map((x) => x.reply).join('\n')}${results.length > 1 ? '\n' : ''}${r.reply}`,
          confirm_message: part, data: { steps: results } };
      }
    }
    const last = results[results.length - 1];
    return { ...last, action: 'multi_step',
      reply: results.map((r, i) => `${i + 1}. ${r.reply}`).join('\n'),
      data: { steps: results } };
  }
  const jesusMindHandler = wrap(async (req, res) => {
    if (!requireFounderSession(req, res)) return;
    const body = req.body || {};
    if (!cleanText(body.message)) return res.status(400).json({ error: 'message is required.' });
    res.json(await christMind(req, body));
  });
  app.post('/api/founder/jesusmind', jesusMindHandler);
  app.post('/api/founder/christmind', jesusMindHandler); // alias kept

  // ---- Admin moderation (founder edit + delete) ----
  // Endel as founder edits/deletes platform content himself. Every
  // admin route requires EITHER his founder account session
  // (endelchristian7@gmail.com, role founder) OR the x-admin-key
  // header matching ADMIN_KEY (backup, set by Endel in Railway,
  // never in code/chat). Edit/delete buttons appear when he is
  // logged in as founder, or after key unlock.
  const ADMIN_RESOURCES = [
    'community', 'prayers', 'churches', 'posts', 'portfolios',
    'comments', 'conversations', 'messages', 'support-requests',
    'discovery-sources', 'users',
  ];
  const ADMIN_FIELD_RULES = {
    author_name: { max: 80 }, name: { max: 120 }, sender_name: { max: 80 },
    text: { max: 4000 }, message: { max: 4000 }, request: { max: 2000 },
    bio: { max: 2000 }, need: { max: 500 }, contact: { max: 200 },
    city: { max: 120 }, province: { max: 80 }, country: { max: 80 },
    address: { max: 300 }, service_times: { max: 300 },
    contact_email: { max: 160, email: true },
    website: { url: true }, blog: { url: true }, picture_url: { url: true },
    image_url: { url: true }, media_url: { url: true }, url: { url: true },
    instagram: { max: 300 }, facebook: { max: 300 },
    tiktok: { max: 300 }, youtube: { max: 300 },
    category: { category: true }, trust: { trust: true },
    enabled: { boolean: true },
  };
  const ADMIN_REQUIRED_FIELDS = {
    community: ['message'], prayers: ['request'],
    churches: ['name', 'city'], portfolios: ['name'],
    comments: ['text'], messages: ['sender_name', 'text'],
    'support-requests': ['name', 'contact'],
  };
  function sanitizeAdminRow(row) {
    if (!row) return null;
    const out = { ...row };
    delete out.image_data;
    delete out.picture_data;
    delete out.password_hash;
    delete out.token_hash;
    if (out.enabled !== undefined) out.enabled = Boolean(Number(out.enabled));
    return out;
  }

  // Founder account tools: list accounts (never password hashes),
  // reset a member's password (the honest route until email sending
  // exists), and delete an account via DELETE /api/admin/users/:id.
  // Founder session or admin key (requireAdmin).
  app.get(
    '/api/admin/users',
    wrap(async (req, res) => {
      if (!requireAdmin(req, res)) return;
      res.json({ users: await db.listUsers(500) });
    })
  );

  app.post(
    '/api/admin/users/:id/reset-password',
    wrap(async (req, res) => {
      if (!requireAdmin(req, res)) return;
      const id = parseId(req.params.id);
      if (!id) return res.status(400).json({ error: 'Invalid id.' });
      const newPassword = (req.body || {}).new_password || (req.body || {}).password;
      if (!validPassword(newPassword)) {
        return res
          .status(400)
          .json({ error: 'New password must be at least 8 characters.' });
      }
      const user = await db.getUserById(id);
      if (!user) return res.status(404).json({ error: 'Account not found.' });
      await db.updateUser(id, {
        password_hash: await auth.hashPassword(newPassword),
      });
      await db.deleteUserPasswordResets(id);
      await db.deleteUserSessions(id);
      res.json({ ok: true, user: publicUser(user) });
    })
  );

  // Founder check: 200 for the founder account session or the
  // correct admin key.
  app.get(
    '/api/admin/me',
    wrap(async (req, res) => {
      if (!requireAdmin(req, res)) return;
      res.json({
        ok: true,
        founder: true,
        via: auth.isFounderUser(req.user) ? 'account' : 'key',
        user: req.user ? publicUser(req.user) : null,
      });
    })
  );

  async function adminEdit(req, res) {
    if (!requireAdmin(req, res)) return;
    const { resource } = req.params;
    if (!ADMIN_RESOURCES.includes(resource)) {
      return res.status(400).json({ error: 'Unknown resource.' });
    }
    const id = parseId(req.params.id);
    if (!id) return res.status(400).json({ error: 'Invalid id.' });
    const body = req.body || {};
    const fields = {};
    const { EDITABLE_FIELDS } = require('./db');
    const editable = EDITABLE_FIELDS[resource] || [];
    for (const [field, rule] of Object.entries(ADMIN_FIELD_RULES)) {
      if (!(field in body) || !editable.includes(field)) continue;
      const value = body[field];
      if (rule.boolean) {
        if (typeof value !== 'boolean') {
          return res.status(400).json({ error: `${field} must be true or false.` });
        }
        fields[field] = value ? 1 : 0;
      } else if (rule.category) {
        const category = discovery.normalizeStoredCategory(value);
        if (category === undefined) {
          return res.status(400).json({
            error: `category must be one of: ${discovery.LIBRARY_CATEGORIES.join(', ')}.`,
          });
        }
        fields[field] = category;
      } else if (rule.trust) {
        const trust = cleanText(value).toLowerCase();
        if (!['owner', 'trusted', 'curated'].includes(trust)) {
          return res.status(400).json({ error: 'trust must be owner, trusted or curated.' });
        }
        fields[field] = trust;
      } else if (rule.url) {
        const url = cleanUrl(value);
        if (url === undefined) {
          return res.status(400).json({ error: `${field} must be a valid http(s) URL.` });
        }
        fields[field] = url;
      } else {
        const text = optionalText(value, rule.max || 500);
        if (rule.email && text && !EMAIL_RE.test(text)) {
          return res.status(400).json({ error: `${field} must be a valid email.` });
        }
        fields[field] = text;
      }
    }
    // media_platform is derived, never set directly by the client.
    if (resource === 'posts' && 'media_url' in fields) {
      fields.media_platform = fields.media_url
        ? detectMediaPlatform(fields.media_url)
        : null;
    }
    if (!Object.keys(fields).length) {
      return res.status(400).json({ error: 'No editable fields provided.' });
    }
    for (const required of ADMIN_REQUIRED_FIELDS[resource] || []) {
      if (required in fields && !fields[required]) {
        return res.status(400).json({ error: `${required} cannot be empty.` });
      }
    }
    // Standing content rule also guards founder edits of shared media.
    if (resource === 'posts' && ('text' in fields || 'media_url' in fields)) {
      const current = await db.getResource(resource, id);
      if (!current) return res.status(404).json({ error: 'Not found.' });
      const nextText = 'text' in fields ? fields.text : current.text;
      const nextMedia = 'media_url' in fields ? fields.media_url : current.media_url;
      if (nextMedia && discovery.isBlockedContent({
        title: `${nextText || ''} ${nextMedia}`,
      })) {
        return res.status(422).json({
          error: 'This content does not meet the platform content rule.',
        });
      }
    }
    const updated = await db.updateResource(resource, id, fields);
    if (!updated) return res.status(404).json({ error: 'Not found.' });
    res.json({ ok: true, item: sanitizeAdminRow(updated) });
  }
  app.patch('/api/admin/:resource/:id', wrap(adminEdit));
  app.put('/api/admin/:resource/:id', wrap(adminEdit));

  app.delete(
    '/api/admin/:resource/:id',
    wrap(async (req, res) => {
      if (!requireAdmin(req, res)) return;
      const { resource } = req.params;
      if (!ADMIN_RESOURCES.includes(resource)) {
        return res.status(400).json({ error: 'Unknown resource.' });
      }
      const id = parseId(req.params.id);
      if (!id) return res.status(400).json({ error: 'Invalid id.' });
      const deleted = await db.deleteResource(resource, id);
      if (!deleted) return res.status(404).json({ error: 'Not found.' });
      res.json({ ok: true });
    })
  );

  // ---- 404 + error handling ----
  app.use((req, res) => res.status(404).json({ error: 'Not found.' }));

  // eslint-disable-next-line no-unused-vars
  app.use((err, req, res, next) => {
    if (err.type === 'entity.too.large') {
      return res.status(413).json({ error: 'Request body too large.' });
    }
    if (err.type === 'entity.parse.failed' || err instanceof SyntaxError) {
      return res.status(400).json({ error: 'Invalid JSON body.' });
    }
    console.error(err);
    res.status(500).json({ error: 'Something went wrong. Please try again.' });
  });

  return app;
}

module.exports = { createApp, TIERS };
