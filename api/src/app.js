'use strict';

const crypto = require('crypto');
const express = require('express');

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

function createApp(db) {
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
        'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
        'Access-Control-Allow-Headers': 'Content-Type, x-admin-key',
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
        });
      }
      res.json({ received: true });
    })
  );

  app.use(express.json({ limit: '32kb' }));

  const createLimit = rateLimit({
    windowMs: 10 * 60 * 1000,
    max: 10,
    message: 'Too many submissions. Please wait a few minutes and try again.',
  });
  const tapLimit = rateLimit({ windowMs: 60 * 1000, max: 60 });
  const checkoutLimit = rateLimit({ windowMs: 10 * 60 * 1000, max: 20 });

  // Honeypot: real visitors never fill the hidden field. Default field is
  // "website"; the church form uses "company" because "website" there is the
  // church's real site URL.
  const honeypot = (field = 'website') => (req, res, next) => {
    if (req.body && typeof req.body[field] === 'string' && req.body[field].trim() !== '') {
      return res.status(400).json({ error: 'Invalid submission.' });
    }
    next();
  };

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
      const name = optionalText(req.body.name, 60);
      const post = await db.createCommunity({ name, message });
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
      const name = optionalText(req.body.name, 60);
      const prayer = await db.createPrayer({ name, request });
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

  // ---- Church directory ----
  app.get(
    '/api/churches',
    wrap(async (req, res) => {
      res.json({ churches: await db.listChurches(500) });
    })
  );

  app.post(
    '/api/churches',
    createLimit,
    honeypot('company'),
    wrap(async (req, res) => {
      const body = req.body || {};
      const name = cleanText(body.name);
      const city = cleanText(body.city);
      if (name.length < 1 || name.length > 120) {
        return res
          .status(400)
          .json({ error: 'Church name is required (max 120 characters).' });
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
        return res
          .status(400)
          .json({ error: 'Website must start with http:// or https://.' });
      }
      const church = await db.createChurch({
        name,
        city,
        province: optionalText(body.province, 80),
        country: optionalText(body.country, 80),
        address: optionalText(body.address, 200),
        service_times: optionalText(body.service_times, 200),
        contact_email: contactEmail,
        website,
      });
      res.status(201).json({ church });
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
      const email = optionalText(body.email, 120);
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
        metadata: { tier },
        ...(mode === 'subscription'
          ? { subscription_data: { metadata: { tier } } }
          : {}),
        ...(email ? { customer_email: email } : {}),
      });
      res.json({ url: session.url });
    })
  );

  // ---- Admin moderation ----
  app.delete(
    '/api/admin/:resource/:id',
    wrap(async (req, res) => {
      const adminKey = process.env.ADMIN_KEY;
      if (!adminKey) {
        return res.status(503).json({ error: 'Admin access is not configured.' });
      }
      const provided = req.headers['x-admin-key'];
      if (!provided || !timingSafeEqual(provided, adminKey)) {
        return res.status(401).json({ error: 'Unauthorized.' });
      }
      const { resource } = req.params;
      if (!['community', 'prayers', 'churches'].includes(resource)) {
        return res.status(400).json({ error: 'Unknown resource.' });
      }
      const id = Number.parseInt(req.params.id, 10);
      if (!Number.isInteger(id) || id < 1) {
        return res.status(400).json({ error: 'Invalid id.' });
      }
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
