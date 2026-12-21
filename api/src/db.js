'use strict';

/**
 * Database adapter.
 *
 * - If DATABASE_URL is set (Railway Postgres in production), uses `pg`.
 * - Otherwise falls back to Node's built-in SQLite (node:sqlite, Node 22+)
 *   with a local file, so the API runs and tests locally with zero setup.
 *   Set SQLITE_PATH to override the file location (":memory:" works too).
 *
 * Both backends expose the same async interface. SQL is written with `?`
 * placeholders and translated to `$1, $2, ...` for Postgres.
 */

const TABLES = {
  community: 'community_posts',
  prayers: 'prayer_requests',
  churches: 'churches',
  posts: 'posts',
  portfolios: 'portfolios',
  comments: 'post_comments',
  conversations: 'conversations',
  messages: 'messages',
  'support-requests': 'support_requests',
  'discovery-sources': 'discovery_sources',
  users: 'users',
};

// Founder-editable fields per admin resource (Endel, 2026-12-16).
// Anything not listed here can never be changed through the admin
// edit endpoint (ids, timestamps, counts, seeds, dedupe keys...).
const EDITABLE_FIELDS = {
  posts: ['author_name', 'title', 'kind', 'text', 'category', 'image_url', 'media_url', 'media_platform', 'pinned', 'featured', 'destinations'],
  community: ['name', 'message'],
  prayers: ['name', 'request'],
  churches: ['name', 'city', 'province', 'country', 'address', 'service_times', 'contact_email', 'website', 'language', 'live_url', 'latitude', 'longitude'],
  portfolios: ['name', 'bio', 'picture_url', 'instagram', 'facebook', 'tiktok', 'youtube', 'website', 'blog'],
  comments: ['author_name', 'text'],
  conversations: ['name'],
  messages: ['sender_name', 'text'],
  'support-requests': ['name', 'contact', 'need', 'message'],
  'discovery-sources': ['name', 'url', 'trust', 'category', 'enabled'],
  // Users are never edited through the generic admin edit endpoint
  // (passwords go through the dedicated reset route; delete only).
  users: [],
};

function nowIso() {
  return new Date().toISOString();
}

function createDb() {
  const databaseUrl = process.env.DATABASE_URL;

  if (databaseUrl) {
    const { Pool } = require('pg');
    const pool = new Pool({
      connectionString: databaseUrl,
      // Railway's internal Postgres connection does not need SSL; external
      // connections do. Enable SSL only when the URL asks for it.
      ssl: /sslmode=require/.test(databaseUrl)
        ? { rejectUnauthorized: false }
        : undefined,
    });

    const query = async (sql, params = []) => {
      let i = 0;
      const text = sql.replace(/\?/g, () => `$${++i}`);
      const result = await pool.query(text, params);
      return result.rows;
    };

    return buildAdapter('postgres', query, async (ddl) => {
      for (const stmt of ddl.postgres) await pool.query(stmt);
    });
  }

  // Local fallback: built-in SQLite.
  let DatabaseSync;
  try {
    ({ DatabaseSync } = require('node:sqlite'));
  } catch {
    throw new Error(
      'DATABASE_URL is not set and node:sqlite is unavailable. ' +
        'Use Node 22+ for local development, or set DATABASE_URL to a Postgres URL.'
    );
  }
  const sqlitePath = process.env.SQLITE_PATH || 'data.db';
  const sqlite = new DatabaseSync(sqlitePath);

  const query = async (sql, params = []) => {
    const stmt = sqlite.prepare(sql);
    if (/^\s*(insert|update|delete)/i.test(sql) && !/returning/i.test(sql)) {
      const info = stmt.run(...params);
      return [{ changes: Number(info.changes) }];
    }
    return stmt.all(...params);
  };

  return buildAdapter('sqlite', query, async (ddl) => {
    for (const stmt of ddl.sqlite) sqlite.exec(stmt);
  });
}

const DDL = {
  postgres: [
    `CREATE TABLE IF NOT EXISTS community_posts (
       id SERIAL PRIMARY KEY,
       name TEXT,
       message TEXT NOT NULL,
       amen_count INTEGER NOT NULL DEFAULT 0,
       created_at TEXT NOT NULL
     )`,
    `CREATE TABLE IF NOT EXISTS prayer_requests (
       id SERIAL PRIMARY KEY,
       name TEXT,
       request TEXT NOT NULL,
       praying_count INTEGER NOT NULL DEFAULT 0,
       created_at TEXT NOT NULL
     )`,
    `CREATE TABLE IF NOT EXISTS churches (
       id SERIAL PRIMARY KEY,
       name TEXT NOT NULL,
       city TEXT NOT NULL,
       province TEXT,
       country TEXT,
       address TEXT,
       service_times TEXT,
       contact_email TEXT,
       website TEXT,
       language TEXT,
       live_url TEXT,
       latitude DOUBLE PRECISION,
       longitude DOUBLE PRECISION,
       created_at TEXT NOT NULL
     )`,
    `CREATE TABLE IF NOT EXISTS church_registrations (
       id SERIAL PRIMARY KEY,
       user_id INTEGER,
       church_id INTEGER,
       church_name TEXT,
       city TEXT,
       language TEXT,
       interest TEXT,
       name TEXT,
       contact_email TEXT,
       created_at TEXT NOT NULL
     )`,
    `CREATE TABLE IF NOT EXISTS donations (
       id SERIAL PRIMARY KEY,
       tier TEXT,
       amount DOUBLE PRECISION,
       currency TEXT,
       email TEXT,
       stripe_session_id TEXT UNIQUE,
       mode TEXT,
       created_at TEXT NOT NULL
     )`,
    `CREATE TABLE IF NOT EXISTS conversations (
       id SERIAL PRIMARY KEY,
       kind TEXT NOT NULL,
       name TEXT,
       is_seed INTEGER NOT NULL DEFAULT 0,
       created_at TEXT NOT NULL,
       last_message_at TEXT
     )`,
    `CREATE TABLE IF NOT EXISTS conversation_participants (
       id SERIAL PRIMARY KEY,
       conversation_id INTEGER NOT NULL,
       display_name TEXT NOT NULL,
       name_key TEXT NOT NULL,
       joined_at TEXT NOT NULL,
       UNIQUE (conversation_id, name_key)
     )`,
    `CREATE TABLE IF NOT EXISTS messages (
       id SERIAL PRIMARY KEY,
       conversation_id INTEGER NOT NULL,
       sender_name TEXT NOT NULL,
       text TEXT NOT NULL,
       created_at TEXT NOT NULL
     )`,
    `CREATE TABLE IF NOT EXISTS posts (
       id SERIAL PRIMARY KEY,
       author_name TEXT,
       text TEXT,
       image_url TEXT,
       image_data TEXT,
       media_url TEXT,
       media_platform TEXT,
       created_at TEXT NOT NULL
     )`,
    `CREATE TABLE IF NOT EXISTS portfolios (
       id SERIAL PRIMARY KEY,
       name TEXT NOT NULL,
       bio TEXT,
       picture_url TEXT,
       picture_data TEXT,
       instagram TEXT,
       facebook TEXT,
       tiktok TEXT,
       youtube TEXT,
       website TEXT,
       blog TEXT,
       featured_links TEXT,
       created_at TEXT NOT NULL
     )`,
    `CREATE TABLE IF NOT EXISTS post_reactions (
       id SERIAL PRIMARY KEY,
       post_key TEXT NOT NULL,
       kind TEXT NOT NULL,
       count INTEGER NOT NULL DEFAULT 0,
       UNIQUE (post_key, kind)
     )`,
    `CREATE TABLE IF NOT EXISTS post_comments (
       id SERIAL PRIMARY KEY,
       post_key TEXT NOT NULL,
       author_name TEXT,
       text TEXT NOT NULL,
       created_at TEXT NOT NULL
     )`,
    `CREATE TABLE IF NOT EXISTS support_requests (
       id SERIAL PRIMARY KEY,
       name TEXT NOT NULL,
       contact TEXT NOT NULL,
       need TEXT,
       message TEXT,
       created_at TEXT NOT NULL
     )`,
    `CREATE TABLE IF NOT EXISTS discovery_sources (
       id SERIAL PRIMARY KEY,
       platform TEXT NOT NULL,
       handle TEXT NOT NULL,
       name TEXT,
       external_id TEXT,
       url TEXT,
       trust TEXT NOT NULL DEFAULT 'curated',
       enabled INTEGER NOT NULL DEFAULT 1,
       created_at TEXT NOT NULL,
       last_run_at TEXT,
       last_error TEXT,
       UNIQUE (platform, handle)
     )`,
    `CREATE TABLE IF NOT EXISTS discovery_items (
       id SERIAL PRIMARY KEY,
       platform TEXT NOT NULL,
       external_id TEXT NOT NULL,
       url TEXT NOT NULL,
       title TEXT,
       author_name TEXT,
       source_id INTEGER,
       post_id INTEGER,
       created_at TEXT NOT NULL,
       UNIQUE (platform, external_id)
     )`,
    `CREATE TABLE IF NOT EXISTS faith_chat_messages (
       id SERIAL PRIMARY KEY,
       name TEXT NOT NULL,
       name_key TEXT NOT NULL,
       role TEXT NOT NULL,
       text TEXT NOT NULL,
       language TEXT,
       topic TEXT,
       created_at TEXT NOT NULL
     )`,
    `CREATE TABLE IF NOT EXISTS users (
       id SERIAL PRIMARY KEY,
       email TEXT NOT NULL UNIQUE,
       display_name TEXT NOT NULL,
       display_name_key TEXT NOT NULL UNIQUE,
       password_hash TEXT NOT NULL,
       role TEXT NOT NULL DEFAULT 'user',
       school_progress TEXT,
       reading_state TEXT,
       referred_by TEXT,
       bio TEXT,
       public_email TEXT,
       email_public INTEGER NOT NULL DEFAULT 0,
       instagram TEXT, facebook TEXT, tiktok TEXT, youtube TEXT,
       spotify TEXT, amazon_music TEXT, website TEXT,
       created_at TEXT NOT NULL
     )`,
    // Invite / referral tracking (2026-12-17): one code per account
    // (inviter_user_id UNIQUE; NULL allowed for detached rows),
    // clicks + registrations counted on the code. No emails here.
    `CREATE TABLE IF NOT EXISTS invites (
       id SERIAL PRIMARY KEY,
       code TEXT NOT NULL UNIQUE,
       inviter_user_id INTEGER UNIQUE,
       inviter_name TEXT,
       clicks INTEGER NOT NULL DEFAULT 0,
       registrations INTEGER NOT NULL DEFAULT 0,
       created_at TEXT NOT NULL
     )`,
    `CREATE TABLE IF NOT EXISTS site_settings (
       key TEXT PRIMARY KEY,
       value TEXT NOT NULL,
       updated_at TEXT NOT NULL
     )`,
    // Privacy-friendly visitor analytics (2026-12-19): hashed
    // visitor id only, never raw IP/user-agent, no cookies.
    `CREATE TABLE IF NOT EXISTS page_views (
       id SERIAL PRIMARY KEY,
       path TEXT NOT NULL,
       visitor_hash TEXT NOT NULL,
       referrer_host TEXT,
       created_at TEXT NOT NULL
     )`,
    `CREATE TABLE IF NOT EXISTS sessions (
       id SERIAL PRIMARY KEY,
       token_hash TEXT NOT NULL UNIQUE,
       user_id INTEGER NOT NULL,
       expires_at TEXT NOT NULL,
       created_at TEXT NOT NULL
     )`,
    `CREATE TABLE IF NOT EXISTS password_resets (
       id SERIAL PRIMARY KEY,
       token_hash TEXT NOT NULL UNIQUE,
       user_id INTEGER NOT NULL,
       expires_at TEXT NOT NULL,
       used_at TEXT,
       created_at TEXT NOT NULL
     )`,
    `CREATE TABLE IF NOT EXISTS user_reactions (
       id SERIAL PRIMARY KEY,
       user_id INTEGER NOT NULL,
       post_key TEXT NOT NULL,
       kind TEXT NOT NULL,
       created_at TEXT NOT NULL,
       UNIQUE (user_id, post_key, kind)
     )`,
    // Founder social accounts (2026-12-19): Endel links his own
    // YouTube/Instagram/TikTok/Facebook/Spotify/Amazon Music.
    // No passwords/tokens are stored here; official API tokens, if
    // configured later, live only in Railway variables.
    `CREATE TABLE IF NOT EXISTS founder_social_accounts (
       id SERIAL PRIMARY KEY,
       platform TEXT NOT NULL UNIQUE,
       handle TEXT,
       display_name TEXT,
       profile_url TEXT,
       external_id TEXT,
       account_kind TEXT,
       sync_mode TEXT NOT NULL DEFAULT 'manual',
       auto_share INTEGER NOT NULL DEFAULT 0,
       category TEXT,
       destinations TEXT NOT NULL DEFAULT 'feed,community,media',
       status TEXT NOT NULL DEFAULT 'linked',
       last_synced_at TEXT,
       last_error TEXT,
       last_result TEXT,
       shared_count INTEGER NOT NULL DEFAULT 0,
       created_at TEXT NOT NULL,
       updated_at TEXT NOT NULL
     )`,
    `CREATE TABLE IF NOT EXISTS bible_notes (
       id SERIAL PRIMARY KEY, user_id INTEGER NOT NULL, book TEXT NOT NULL,
       chapter INTEGER NOT NULL, verse INTEGER, version TEXT, verse_text TEXT,
       color TEXT, note TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
       UNIQUE (user_id, book, chapter, verse, version))`,
    // User Media submissions + moderation (Endel, 2026-12-19):
    // auto-approved clear Christian media publishes immediately;
    // uncertain items wait here for founder approve/reject/edit.
    `CREATE TABLE IF NOT EXISTS media_submissions (
       id SERIAL PRIMARY KEY,
       user_id INTEGER, author_name TEXT, title TEXT, text TEXT,
       category TEXT, media_url TEXT, media_platform TEXT, image_url TEXT,
       status TEXT NOT NULL DEFAULT 'pending',
       decision TEXT, reason TEXT, checks TEXT, score INTEGER,
       post_id INTEGER, reviewed_by INTEGER, reviewed_at TEXT,
       created_at TEXT NOT NULL, updated_at TEXT NOT NULL
     )`,
    `CREATE TABLE IF NOT EXISTS notifications (
       id SERIAL PRIMARY KEY, user_id INTEGER NOT NULL, actor_user_id INTEGER,
       type TEXT NOT NULL, title TEXT NOT NULL, body TEXT, link TEXT,
       related_type TEXT, related_id INTEGER, read_at TEXT,
       created_at TEXT NOT NULL)`,
    `CREATE INDEX IF NOT EXISTS notifications_user_idx ON notifications (user_id, read_at, id)`,
    `CREATE TABLE IF NOT EXISTS follows (
       id SERIAL PRIMARY KEY, follower_id INTEGER NOT NULL, followed_id INTEGER NOT NULL,
       created_at TEXT NOT NULL, UNIQUE (follower_id, followed_id))`,
    `CREATE TABLE IF NOT EXISTS friendships (
       id SERIAL PRIMARY KEY, requester_id INTEGER NOT NULL, addressee_id INTEGER NOT NULL,
       status TEXT NOT NULL DEFAULT 'pending', created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
       UNIQUE (requester_id, addressee_id))`,
  ],
  sqlite: [
    `CREATE TABLE IF NOT EXISTS community_posts (
       id INTEGER PRIMARY KEY AUTOINCREMENT,
       name TEXT,
       message TEXT NOT NULL,
       amen_count INTEGER NOT NULL DEFAULT 0,
       created_at TEXT NOT NULL
     )`,
    `CREATE TABLE IF NOT EXISTS prayer_requests (
       id INTEGER PRIMARY KEY AUTOINCREMENT,
       name TEXT,
       request TEXT NOT NULL,
       praying_count INTEGER NOT NULL DEFAULT 0,
       created_at TEXT NOT NULL
     )`,
    `CREATE TABLE IF NOT EXISTS churches (
       id INTEGER PRIMARY KEY AUTOINCREMENT,
       name TEXT NOT NULL,
       city TEXT NOT NULL,
       province TEXT,
       country TEXT,
       address TEXT,
       service_times TEXT,
       contact_email TEXT,
       website TEXT,
       language TEXT,
       live_url TEXT,
       latitude REAL,
       longitude REAL,
       created_at TEXT NOT NULL
     )`,
    `CREATE TABLE IF NOT EXISTS church_registrations (
       id INTEGER PRIMARY KEY AUTOINCREMENT,
       user_id INTEGER,
       church_id INTEGER,
       church_name TEXT,
       city TEXT,
       language TEXT,
       interest TEXT,
       name TEXT,
       contact_email TEXT,
       created_at TEXT NOT NULL
     )`,
    `CREATE TABLE IF NOT EXISTS donations (
       id INTEGER PRIMARY KEY AUTOINCREMENT,
       tier TEXT,
       amount REAL,
       currency TEXT,
       email TEXT,
       stripe_session_id TEXT UNIQUE,
       mode TEXT,
       created_at TEXT NOT NULL
     )`,
    `CREATE TABLE IF NOT EXISTS conversations (
       id INTEGER PRIMARY KEY AUTOINCREMENT,
       kind TEXT NOT NULL,
       name TEXT,
       is_seed INTEGER NOT NULL DEFAULT 0,
       created_at TEXT NOT NULL,
       last_message_at TEXT
     )`,
    `CREATE TABLE IF NOT EXISTS conversation_participants (
       id INTEGER PRIMARY KEY AUTOINCREMENT,
       conversation_id INTEGER NOT NULL,
       display_name TEXT NOT NULL,
       name_key TEXT NOT NULL,
       joined_at TEXT NOT NULL,
       UNIQUE (conversation_id, name_key)
     )`,
    `CREATE TABLE IF NOT EXISTS messages (
       id INTEGER PRIMARY KEY AUTOINCREMENT,
       conversation_id INTEGER NOT NULL,
       sender_name TEXT NOT NULL,
       text TEXT NOT NULL,
       created_at TEXT NOT NULL
     )`,
    `CREATE TABLE IF NOT EXISTS posts (
       id INTEGER PRIMARY KEY AUTOINCREMENT,
       author_name TEXT,
       text TEXT,
       image_url TEXT,
       image_data TEXT,
       media_url TEXT,
       media_platform TEXT,
       created_at TEXT NOT NULL
     )`,
    `CREATE TABLE IF NOT EXISTS portfolios (
       id INTEGER PRIMARY KEY AUTOINCREMENT,
       name TEXT NOT NULL,
       bio TEXT,
       picture_url TEXT,
       picture_data TEXT,
       instagram TEXT,
       facebook TEXT,
       tiktok TEXT,
       youtube TEXT,
       website TEXT,
       blog TEXT,
       featured_links TEXT,
       created_at TEXT NOT NULL
     )`,
    `CREATE TABLE IF NOT EXISTS post_reactions (
       id INTEGER PRIMARY KEY AUTOINCREMENT,
       post_key TEXT NOT NULL,
       kind TEXT NOT NULL,
       count INTEGER NOT NULL DEFAULT 0,
       UNIQUE (post_key, kind)
     )`,
    `CREATE TABLE IF NOT EXISTS post_comments (
       id INTEGER PRIMARY KEY AUTOINCREMENT,
       post_key TEXT NOT NULL,
       author_name TEXT,
       text TEXT NOT NULL,
       created_at TEXT NOT NULL
     )`,
    `CREATE TABLE IF NOT EXISTS support_requests (
       id INTEGER PRIMARY KEY AUTOINCREMENT,
       name TEXT NOT NULL,
       contact TEXT NOT NULL,
       need TEXT,
       message TEXT,
       created_at TEXT NOT NULL
     )`,
    `CREATE TABLE IF NOT EXISTS discovery_sources (
       id INTEGER PRIMARY KEY AUTOINCREMENT,
       platform TEXT NOT NULL,
       handle TEXT NOT NULL,
       name TEXT,
       external_id TEXT,
       url TEXT,
       trust TEXT NOT NULL DEFAULT 'curated',
       enabled INTEGER NOT NULL DEFAULT 1,
       created_at TEXT NOT NULL,
       last_run_at TEXT,
       last_error TEXT,
       UNIQUE (platform, handle)
     )`,
    `CREATE TABLE IF NOT EXISTS discovery_items (
       id INTEGER PRIMARY KEY AUTOINCREMENT,
       platform TEXT NOT NULL,
       external_id TEXT NOT NULL,
       url TEXT NOT NULL,
       title TEXT,
       author_name TEXT,
       source_id INTEGER,
       post_id INTEGER,
       created_at TEXT NOT NULL,
       UNIQUE (platform, external_id)
     )`,
    `CREATE TABLE IF NOT EXISTS faith_chat_messages (
       id INTEGER PRIMARY KEY AUTOINCREMENT,
       name TEXT NOT NULL,
       name_key TEXT NOT NULL,
       role TEXT NOT NULL,
       text TEXT NOT NULL,
       language TEXT,
       topic TEXT,
       created_at TEXT NOT NULL
     )`,
    `CREATE TABLE IF NOT EXISTS users (
       id INTEGER PRIMARY KEY AUTOINCREMENT,
       email TEXT NOT NULL UNIQUE,
       display_name TEXT NOT NULL,
       display_name_key TEXT NOT NULL UNIQUE,
       password_hash TEXT NOT NULL,
       role TEXT NOT NULL DEFAULT 'user',
       school_progress TEXT,
       reading_state TEXT,
       referred_by TEXT,
       bio TEXT,
       public_email TEXT,
       email_public INTEGER NOT NULL DEFAULT 0,
       instagram TEXT, facebook TEXT, tiktok TEXT, youtube TEXT,
       spotify TEXT, amazon_music TEXT, website TEXT,
       created_at TEXT NOT NULL
     )`,
    // Invite / referral tracking (2026-12-17): one code per account
    // (inviter_user_id UNIQUE; NULL allowed for detached rows),
    // clicks + registrations counted on the code. No emails here.
    `CREATE TABLE IF NOT EXISTS invites (
       id INTEGER PRIMARY KEY AUTOINCREMENT,
       code TEXT NOT NULL UNIQUE,
       inviter_user_id INTEGER UNIQUE,
       inviter_name TEXT,
       clicks INTEGER NOT NULL DEFAULT 0,
       registrations INTEGER NOT NULL DEFAULT 0,
       created_at TEXT NOT NULL
     )`,
    `CREATE TABLE IF NOT EXISTS site_settings (
       key TEXT PRIMARY KEY,
       value TEXT NOT NULL,
       updated_at TEXT NOT NULL
     )`,
    `CREATE TABLE IF NOT EXISTS page_views (
       id INTEGER PRIMARY KEY AUTOINCREMENT,
       path TEXT NOT NULL,
       visitor_hash TEXT NOT NULL,
       referrer_host TEXT,
       created_at TEXT NOT NULL
     )`,
    `CREATE TABLE IF NOT EXISTS sessions (
       id INTEGER PRIMARY KEY AUTOINCREMENT,
       token_hash TEXT NOT NULL UNIQUE,
       user_id INTEGER NOT NULL,
       expires_at TEXT NOT NULL,
       created_at TEXT NOT NULL
     )`,
    `CREATE TABLE IF NOT EXISTS password_resets (
       id INTEGER PRIMARY KEY AUTOINCREMENT,
       token_hash TEXT NOT NULL UNIQUE,
       user_id INTEGER NOT NULL,
       expires_at TEXT NOT NULL,
       used_at TEXT,
       created_at TEXT NOT NULL
     )`,
    `CREATE TABLE IF NOT EXISTS user_reactions (
       id INTEGER PRIMARY KEY AUTOINCREMENT,
       user_id INTEGER NOT NULL,
       post_key TEXT NOT NULL,
       kind TEXT NOT NULL,
       created_at TEXT NOT NULL,
       UNIQUE (user_id, post_key, kind)
     )`,
    // Founder social accounts (2026-12-19): Endel links his own
    // YouTube/Instagram/TikTok/Facebook/Spotify/Amazon Music.
    // No passwords/tokens are stored here; official API tokens, if
    // configured later, live only in Railway variables.
    `CREATE TABLE IF NOT EXISTS founder_social_accounts (
       id INTEGER PRIMARY KEY AUTOINCREMENT,
       platform TEXT NOT NULL UNIQUE,
       handle TEXT,
       display_name TEXT,
       profile_url TEXT,
       external_id TEXT,
       account_kind TEXT,
       sync_mode TEXT NOT NULL DEFAULT 'manual',
       auto_share INTEGER NOT NULL DEFAULT 0,
       category TEXT,
       destinations TEXT NOT NULL DEFAULT 'feed,community,media',
       status TEXT NOT NULL DEFAULT 'linked',
       last_synced_at TEXT,
       last_error TEXT,
       last_result TEXT,
       shared_count INTEGER NOT NULL DEFAULT 0,
       created_at TEXT NOT NULL,
       updated_at TEXT NOT NULL
     )`,
    `CREATE TABLE IF NOT EXISTS bible_notes (
       id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER NOT NULL, book TEXT NOT NULL,
       chapter INTEGER NOT NULL, verse INTEGER, version TEXT, verse_text TEXT,
       color TEXT, note TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
       UNIQUE (user_id, book, chapter, verse, version))`,
    // User Media submissions + moderation (Endel, 2026-12-19):
    // auto-approved clear Christian media publishes immediately;
    // uncertain items wait here for founder approve/reject/edit.
    `CREATE TABLE IF NOT EXISTS media_submissions (
       id INTEGER PRIMARY KEY AUTOINCREMENT,
       user_id INTEGER, author_name TEXT, title TEXT, text TEXT,
       category TEXT, media_url TEXT, media_platform TEXT, image_url TEXT,
       status TEXT NOT NULL DEFAULT 'pending',
       decision TEXT, reason TEXT, checks TEXT, score INTEGER,
       post_id INTEGER, reviewed_by INTEGER, reviewed_at TEXT,
       created_at TEXT NOT NULL, updated_at TEXT NOT NULL
     )`,
    `CREATE TABLE IF NOT EXISTS notifications (
       id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER NOT NULL, actor_user_id INTEGER,
       type TEXT NOT NULL, title TEXT NOT NULL, body TEXT, link TEXT,
       related_type TEXT, related_id INTEGER, read_at TEXT,
       created_at TEXT NOT NULL)`,
    `CREATE INDEX IF NOT EXISTS notifications_user_idx ON notifications (user_id, read_at, id)`,
    `CREATE TABLE IF NOT EXISTS follows (
       id INTEGER PRIMARY KEY AUTOINCREMENT, follower_id INTEGER NOT NULL, followed_id INTEGER NOT NULL,
       created_at TEXT NOT NULL, UNIQUE (follower_id, followed_id))`,
    `CREATE TABLE IF NOT EXISTS friendships (
       id INTEGER PRIMARY KEY AUTOINCREMENT, requester_id INTEGER NOT NULL, addressee_id INTEGER NOT NULL,
       status TEXT NOT NULL DEFAULT 'pending', created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
       UNIQUE (requester_id, addressee_id))`,
  ],
};

function decorateMediaSubmission(row) {
  if (!row) return null;
  let checks = row.checks;
  if (typeof checks === 'string') {
    try { checks = JSON.parse(checks); } catch { checks = null; }
  }
  return { ...row, checks, score: row.score == null ? null : Number(row.score) };
}

function buildAdapter(kind, query, runDdl) {
  return {
    kind,

    async init() {
      await runDdl(DDL);
      // Discovery columns on posts (added after first launch; ignore
      // "column exists" errors on either backend).
      for (const stmt of [
        `ALTER TABLE posts ADD COLUMN source TEXT`,
        `ALTER TABLE posts ADD COLUMN source_id INTEGER`,
        `ALTER TABLE posts ADD COLUMN category TEXT`,
        `ALTER TABLE discovery_sources ADD COLUMN category TEXT`,
        // Login accounts (2026-12-16): nullable user_id on content
        // created while logged in. Guest rows keep user_id NULL.
        `ALTER TABLE community_posts ADD COLUMN user_id INTEGER`,
        `ALTER TABLE prayer_requests ADD COLUMN user_id INTEGER`,
        `ALTER TABLE posts ADD COLUMN user_id INTEGER`,
        `ALTER TABLE portfolios ADD COLUMN user_id INTEGER`,
        `ALTER TABLE post_comments ADD COLUMN user_id INTEGER`,
        `ALTER TABLE messages ADD COLUMN user_id INTEGER`,
        `ALTER TABLE conversations ADD COLUMN user_id INTEGER`,
        `ALTER TABLE conversation_participants ADD COLUMN user_id INTEGER`,
        `ALTER TABLE support_requests ADD COLUMN user_id INTEGER`,
        `ALTER TABLE donations ADD COLUMN user_id INTEGER`,
        `ALTER TABLE faith_chat_messages ADD COLUMN user_id INTEGER`,
        // Founder account power (2026-12-16): users.role user/founder.
        `ALTER TABLE users ADD COLUMN role TEXT NOT NULL DEFAULT 'user'`,
        // Invite attribution (2026-12-17): the invite code this
        // account registered through, or NULL.
        `ALTER TABLE users ADD COLUMN referred_by TEXT`,
        `ALTER TABLE users ADD COLUMN bio TEXT`,
        `ALTER TABLE users ADD COLUMN public_email TEXT`,
        `ALTER TABLE users ADD COLUMN email_public INTEGER NOT NULL DEFAULT 0`,
        `ALTER TABLE users ADD COLUMN instagram TEXT`,
        `ALTER TABLE users ADD COLUMN facebook TEXT`,
        `ALTER TABLE users ADD COLUMN tiktok TEXT`,
        `ALTER TABLE users ADD COLUMN youtube TEXT`,
        `ALTER TABLE users ADD COLUMN spotify TEXT`,
        `ALTER TABLE users ADD COLUMN amazon_music TEXT`,
        `ALTER TABLE users ADD COLUMN website TEXT`,
        // Founder Studio builder power (2026-12-19).
        `ALTER TABLE posts ADD COLUMN title TEXT`,
        `ALTER TABLE posts ADD COLUMN kind TEXT NOT NULL DEFAULT 'post'`,
        `ALTER TABLE posts ADD COLUMN pinned INTEGER NOT NULL DEFAULT 0`,
        `ALTER TABLE posts ADD COLUMN featured INTEGER NOT NULL DEFAULT 0`,
        `ALTER TABLE posts ADD COLUMN destinations TEXT NOT NULL DEFAULT 'feed,community,media'`,
        // Churches live/near/language (2026-12-20).
        `ALTER TABLE churches ADD COLUMN language TEXT`,
        `ALTER TABLE churches ADD COLUMN live_url TEXT`,
        `ALTER TABLE churches ADD COLUMN latitude REAL`,
        `ALTER TABLE churches ADD COLUMN longitude REAL`, 
      ]) {
        try { await query(stmt); } catch { /* already migrated */ }
      }
      for (const stmt of [
        `CREATE INDEX IF NOT EXISTS idx_sessions_user_id ON sessions (user_id)`,
        `CREATE INDEX IF NOT EXISTS idx_password_resets_user_id ON password_resets (user_id)`,
        `CREATE INDEX IF NOT EXISTS idx_posts_user_id ON posts (user_id)`,
        `CREATE INDEX IF NOT EXISTS idx_user_reactions_user_id ON user_reactions (user_id)`,
        `CREATE INDEX IF NOT EXISTS idx_invites_inviter_user_id ON invites (inviter_user_id)`,
        `CREATE INDEX IF NOT EXISTS idx_founder_social_platform ON founder_social_accounts (platform)`,
        `CREATE INDEX IF NOT EXISTS idx_media_submissions_status ON media_submissions (status, id)`,
        `CREATE INDEX IF NOT EXISTS idx_media_submissions_user ON media_submissions (user_id, id)`,
        `CREATE INDEX IF NOT EXISTS idx_media_submissions_url ON media_submissions (media_url)`,
        // One participant row per account per conversation (guest
        // rows have user_id NULL and are exempt).
        `CREATE UNIQUE INDEX IF NOT EXISTS idx_participants_conversation_user
           ON conversation_participants (conversation_id, user_id)
           WHERE user_id IS NOT NULL`,
      ]) {
        try { await query(stmt); } catch { /* index exists / unsupported */ }
      }
      await this.seedConversations();
    },

    // ---- Community wall ----
    async listCommunity(limit = 100) {
      return query(
        `SELECT id, name, message, amen_count, user_id, created_at
           FROM community_posts ORDER BY id DESC LIMIT ?`,
        [limit]
      );
    },
    async createCommunity({ name, message, user_id }) {
      const rows = await query(
        `INSERT INTO community_posts (name, message, amen_count, user_id, created_at)
         VALUES (?, ?, 0, ?, ?) RETURNING id, name, message, amen_count, user_id, created_at`,
        [name, message, user_id || null, nowIso()]
      );
      return rows[0];
    },
    async incrementAmen(id) {
      const rows = await query(
        `UPDATE community_posts SET amen_count = amen_count + 1
          WHERE id = ? RETURNING id, amen_count`,
        [id]
      );
      return rows[0] || null;
    },

    // ---- Prayer requests ----
    async listPrayers(limit = 100) {
      return query(
        `SELECT id, name, request, praying_count, user_id, created_at
           FROM prayer_requests ORDER BY id DESC LIMIT ?`,
        [limit]
      );
    },
    async createPrayer({ name, request, user_id }) {
      const rows = await query(
        `INSERT INTO prayer_requests (name, request, praying_count, user_id, created_at)
         VALUES (?, ?, 0, ?, ?) RETURNING id, name, request, praying_count, user_id, created_at`,
        [name, request, user_id || null, nowIso()]
      );
      return rows[0];
    },
    async incrementPraying(id) {
      const rows = await query(
        `UPDATE prayer_requests SET praying_count = praying_count + 1
          WHERE id = ? RETURNING id, praying_count`,
        [id]
      );
      return rows[0] || null;
    },

    // ---- Support requests (Give and Receive; private, never listed) ----
    async createSupportRequest({ name, contact, need, message, user_id }) {
      const rows = await query(
        `INSERT INTO support_requests (name, contact, need, message, user_id, created_at)
         VALUES (?, ?, ?, ?, ?, ?) RETURNING id, created_at`,
        [name, contact, need, message, user_id || null, nowIso()]
      );
      return rows[0];
    },

    // ---- Church directory ----
    async listChurches(limit = 500) {
      return query(
        `SELECT id, name, city, province, country, address, service_times,
                contact_email, website, language, live_url, latitude, longitude, created_at
           FROM churches ORDER BY name ASC, id ASC LIMIT ?`,
        [limit]
      );
    },
    async createChurch(c) {
      const rows = await query(
        `INSERT INTO churches
           (name, city, province, country, address, service_times,
            contact_email, website, language, live_url, latitude, longitude, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         RETURNING id, name, city, province, country, address, service_times,
                   contact_email, website, language, live_url, latitude, longitude, created_at`,
        [
          c.name, c.city, c.province || null, c.country || null, c.address || null,
          c.service_times || null, c.contact_email || null, c.website || null,
          c.language || null, c.live_url || null,
          c.latitude == null ? null : Number(c.latitude),
          c.longitude == null ? null : Number(c.longitude),
          nowIso(),
        ]
      );
      return rows[0];
    },

    async createChurchRegistration(r) {
      const rows = await query(
        `INSERT INTO church_registrations
           (user_id, church_id, church_name, city, language, interest, name, contact_email, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         RETURNING id, user_id, church_id, church_name, city, language, interest, name, contact_email, created_at`,
        [r.user_id || null, r.church_id || null, r.church_name || null, r.city || null,
         r.language || null, r.interest || null, r.name || null, r.contact_email || null, nowIso()]
      );
      return rows[0];
    },
    async listChurchRegistrationsByUser(userId, limit = 100) {
      return query(
        `SELECT id, user_id, church_id, church_name, city, language, interest, name, contact_email, created_at
           FROM church_registrations WHERE user_id = ? ORDER BY id DESC LIMIT ?`,
        [userId, limit]
      );
    },
    async listChurchRegistrations(limit = 200) {
      return query(
        `SELECT id, user_id, church_id, church_name, city, language, interest, name, contact_email, created_at
           FROM church_registrations ORDER BY id DESC LIMIT ?`,
        [limit]
      );
    },

    // ---- Donations ----
    // Idempotent on stripe_session_id: returns the row, or null if this
    // session was already recorded.
    async recordDonation(d) {
      const rows = await query(
        `INSERT INTO donations
           (tier, amount, currency, email, stripe_session_id, mode, user_id, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (stripe_session_id) DO NOTHING
         RETURNING id`,
        [d.tier, d.amount, d.currency, d.email, d.stripe_session_id, d.mode, d.user_id || null, nowIso()]
      );
      return rows[0] || null;
    },

    // ---- Conversations & messages (groups, teams, DMs) ----
    async seedConversations() {
      const seeds = [
        ['group', 'Prayer Group', 'Welcome to the Prayer Group. Share prayer requests and pray for one another.'],
        ['group', 'Bible Study Group', 'Welcome to the Bible Study Group. Read the Word together and share what God shows you.'],
        ['team', 'Worship Team', 'Welcome to the Worship Team. Coordinate worship, music and praise here.'],
        ['team', 'Evangelism Team', 'Welcome to the Evangelism Team. Plan outreach and share the Good News together.'],
      ];
      for (const [kind, name, welcome] of seeds) {
        const existing = await query(
          `SELECT id FROM conversations WHERE kind = ? AND name = ? AND is_seed = 1`,
          [kind, name]
        );
        if (existing.length) continue;
        const rows = await query(
          `INSERT INTO conversations (kind, name, is_seed, created_at, last_message_at)
           VALUES (?, ?, 1, ?, ?) RETURNING id`,
          [kind, name, nowIso(), nowIso()]
        );
        const id = rows[0].id;
        await query(
          `INSERT INTO conversation_participants
             (conversation_id, display_name, name_key, joined_at)
           VALUES (?, ?, ?, ?) ON CONFLICT (conversation_id, name_key) DO NOTHING`,
          [id, 'JESUS platform', 'jesus platform', nowIso()]
        );
        await query(
          `INSERT INTO messages (conversation_id, sender_name, text, created_at)
           VALUES (?, ?, ?, ?)`,
          [id, 'JESUS platform', welcome, nowIso()]
        );
      }
    },
    async listConversations(kind, limit = 100) {
      // Public list: groups and teams only. DMs are never listed here.
      return query(
        `SELECT c.id, c.kind, c.name, c.is_seed, c.user_id, c.created_at, c.last_message_at,
                (SELECT COUNT(*) FROM conversation_participants p
                  WHERE p.conversation_id = c.id) AS participant_count
           FROM conversations c
          WHERE c.kind = ?
          ORDER BY COALESCE(c.last_message_at, c.created_at) DESC, c.id DESC
          LIMIT ?`,
        [kind, limit]
      );
    },
    async getConversation(id) {
      const rows = await query(
        `SELECT c.id, c.kind, c.name, c.is_seed, c.user_id, c.created_at, c.last_message_at,
                (SELECT COUNT(*) FROM conversation_participants p
                  WHERE p.conversation_id = c.id) AS participant_count
           FROM conversations c WHERE c.id = ?`,
        [id]
      );
      return rows[0] || null;
    },
    async listParticipants(conversationId) {
      return query(
        `SELECT display_name, user_id, joined_at FROM conversation_participants
          WHERE conversation_id = ? ORDER BY id ASC`,
        [conversationId]
      );
    },
    // Internal rows incl. name_key, for DM access checks. Account
    // participants carry user_id and name_key 'user:<id>'; guest
    // participants carry user_id NULL and name_key = lowercased name.
    async listParticipantRows(conversationId) {
      return query(
        `SELECT id, display_name, name_key, user_id, joined_at
           FROM conversation_participants
          WHERE conversation_id = ? ORDER BY id ASC`,
        [conversationId]
      );
    },
    async isParticipant(conversationId, nameKey) {
      const rows = await query(
        `SELECT id FROM conversation_participants
          WHERE conversation_id = ? AND name_key = ?`,
        [conversationId, nameKey]
      );
      return rows.length > 0;
    },
    // person: { displayName, nameKey, userId? }. Account identity is
    // the user id (name_key 'user:<id>'), so typing the display name
    // as a guest never matches an account participant. In a public
    // group/team, an earlier guest row with the same name is claimed
    // by the account instead of duplicated; DM rows are never merged
    // (a legacy guest DM stays a separate guest conversation).
    async joinConversation(conversationId, person) {
      const { displayName, nameKey, userId } = person;
      if (userId) {
        const existing = await query(
          `SELECT id FROM conversation_participants
            WHERE conversation_id = ? AND user_id = ?`,
          [conversationId, userId]
        );
        if (existing.length) {
          await query(
            `UPDATE conversation_participants SET display_name = ? WHERE id = ?`,
            [displayName, existing[0].id]
          );
          return this.getConversation(conversationId);
        }
        const conversation = await this.getConversation(conversationId);
        if (conversation && conversation.kind !== 'dm') {
          const guestRow = await query(
            `SELECT id FROM conversation_participants
              WHERE conversation_id = ? AND name_key = ? AND user_id IS NULL`,
            [conversationId, nameKey]
          );
          if (guestRow.length) {
            await query(
              `UPDATE conversation_participants
                  SET user_id = ?, name_key = ?, display_name = ?
                WHERE id = ?`,
              [userId, `user:${userId}`, displayName, guestRow[0].id]
            );
            return this.getConversation(conversationId);
          }
        }
        await query(
          `INSERT INTO conversation_participants
             (conversation_id, display_name, name_key, user_id, joined_at)
           VALUES (?, ?, ?, ?, ?)
           ON CONFLICT (conversation_id, name_key) DO NOTHING`,
          [conversationId, displayName, `user:${userId}`, userId, nowIso()]
        );
        return this.getConversation(conversationId);
      }
      await query(
        `INSERT INTO conversation_participants
           (conversation_id, display_name, name_key, joined_at)
         VALUES (?, ?, ?, ?) ON CONFLICT (conversation_id, name_key) DO NOTHING`,
        [conversationId, displayName, nameKey, nowIso()]
      );
      return this.getConversation(conversationId);
    },
    async createConversation({ kind, name, displayName, nameKey, userId }) {
      const rows = await query(
        `INSERT INTO conversations (kind, name, is_seed, user_id, created_at, last_message_at)
         VALUES (?, ?, 0, ?, ?, NULL) RETURNING id`,
        [kind, name, userId || null, nowIso()]
      );
      const id = rows[0].id;
      await this.joinConversation(id, { displayName, nameKey, userId });
      return this.getConversation(id);
    },
    async findOrCreateDm(a, b) {
      // a, b: { displayName, nameKey, userId? }. Identity match is by
      // user id for accounts and by guest name_key (user_id NULL) for
      // guests, so an account DM and a legacy guest DM between the
      // same display names are different conversations.
      const matches = (row, person) =>
        person.userId
          ? Number(row.user_id) === Number(person.userId)
          : !row.user_id && row.name_key === person.nameKey;
      const mine = a.userId
        ? await query(
            `SELECT c.id FROM conversations c
               JOIN conversation_participants p ON p.conversation_id = c.id
              WHERE c.kind = 'dm' AND p.user_id = ?`,
            [a.userId]
          )
        : await query(
            `SELECT c.id FROM conversations c
               JOIN conversation_participants p ON p.conversation_id = c.id
              WHERE c.kind = 'dm' AND p.name_key = ? AND p.user_id IS NULL`,
            [a.nameKey]
          );
      for (const row of mine) {
        const participants = await this.listParticipantRows(row.id);
        if (
          participants.some((p) => matches(p, a)) &&
          participants.some((p) => matches(p, b))
        ) {
          return this.getConversation(row.id);
        }
      }
      const rows = await query(
        `INSERT INTO conversations (kind, name, is_seed, user_id, created_at, last_message_at)
         VALUES ('dm', NULL, 0, ?, ?, NULL) RETURNING id`,
        [a.userId || null, nowIso()]
      );
      const id = rows[0].id;
      await this.joinConversation(id, a);
      await this.joinConversation(id, b);
      return this.getConversation(id);
    },
    // Guest DM list: only legacy guest conversations for this name.
    // Account DMs are never listed by typing a display name.
    async listDmsFor(nameKey, limit = 100) {
      const rows = await query(
        `SELECT c.id, c.kind, c.name, c.is_seed, c.user_id, c.created_at, c.last_message_at
           FROM conversations c
           JOIN conversation_participants p ON p.conversation_id = c.id
          WHERE c.kind = 'dm' AND p.name_key = ? AND p.user_id IS NULL
          ORDER BY COALESCE(c.last_message_at, c.created_at) DESC, c.id DESC
          LIMIT ?`,
        [nameKey, limit]
      );
      for (const row of rows) {
        row.participant_details = (await this.listParticipants(row.id)).map(
          (p) => ({ display_name: p.display_name, user_id: p.user_id || null })
        );
        row.participants = row.participant_details.map((p) => p.display_name);
      }
      return rows;
    },
    // Account DM list: DMs where this account participates, plus any
    // legacy guest DMs under the same display name (pre-account
    // conversations keep their guest access model; see README).
    async listDmsForUser(user, limit = 100) {
      const rows = await query(
        `SELECT DISTINCT c.id, c.kind, c.name, c.is_seed, c.user_id,
                c.created_at, c.last_message_at,
                COALESCE(c.last_message_at, c.created_at) AS sort_at
           FROM conversations c
           JOIN conversation_participants p ON p.conversation_id = c.id
          WHERE c.kind = 'dm'
            AND (p.user_id = ? OR (p.user_id IS NULL AND p.name_key = ?))
          ORDER BY sort_at DESC, c.id DESC
          LIMIT ?`,
        [user.id, user.display_name_key, limit]
      );
      for (const row of rows) {
        row.participant_details = (await this.listParticipants(row.id)).map(
          (p) => ({ display_name: p.display_name, user_id: p.user_id || null })
        );
        row.participants = row.participant_details.map((p) => p.display_name);
      }
      return rows;
    },
    // Every conversation (groups, teams, DMs) this account joined.
    async listConversationsForUser(user, limit = 100) {
      const rows = await query(
        `SELECT DISTINCT c.id, c.kind, c.name, c.is_seed, c.user_id,
                c.created_at, c.last_message_at,
                COALESCE(c.last_message_at, c.created_at) AS sort_at
           FROM conversations c
           JOIN conversation_participants p ON p.conversation_id = c.id
          WHERE p.user_id = ?
             OR (c.kind = 'dm' AND p.user_id IS NULL AND p.name_key = ?)
          ORDER BY sort_at DESC, c.id DESC
          LIMIT ?`,
        [user.id, user.display_name_key, limit]
      );
      for (const row of rows) {
        row.participant_details = (await this.listParticipants(row.id)).map(
          (p) => ({ display_name: p.display_name, user_id: p.user_id || null })
        );
        row.participants = row.participant_details.map((p) => p.display_name);
      }
      return rows;
    },
    async listMessages(conversationId, limit = 200) {
      // Oldest first for chat display; take the most recent `limit`.
      const rows = await query(
        `SELECT id, conversation_id, sender_name, user_id, text, created_at
           FROM messages WHERE conversation_id = ?
          ORDER BY id DESC LIMIT ?`,
        [conversationId, limit]
      );
      return rows.reverse();
    },
    async createMessage(conversationId, senderName, text, userId) {
      const rows = await query(
        `INSERT INTO messages (conversation_id, sender_name, user_id, text, created_at)
         VALUES (?, ?, ?, ?, ?)
         RETURNING id, conversation_id, sender_name, user_id, text, created_at`,
        [conversationId, senderName, userId || null, text, nowIso()]
      );
      await query(
        `UPDATE conversations SET last_message_at = ? WHERE id = ?`,
        [rows[0].created_at, conversationId]
      );
      return rows[0];
    },

    // ---- Publishing posts (words, picture, reel/video link) ----
    // category: a stored category string, or a library filter
    // { categories: [...], platforms: [...] } (aliases like music /
    // videos from discovery.resolveCategoryFilter) matching on
    // category OR media platform.
    async listPosts(limit = 100, mediaOnly = false, category = null, destination = null) {
      const conditions = [];
      const params = [];
      if (mediaOnly) {
        conditions.push(`(image_url IS NOT NULL OR image_data IS NOT NULL OR media_url IS NOT NULL)`);
      }
      if (category && typeof category === 'object') {
        const parts = [];
        if (category.categories && category.categories.length) {
          parts.push(`category IN (${category.categories.map(() => '?').join(', ')})`);
          params.push(...category.categories);
        }
        if (category.platforms && category.platforms.length) {
          parts.push(`media_platform IN (${category.platforms.map(() => '?').join(', ')})`);
          params.push(...category.platforms);
        }
        if (parts.length) conditions.push(`(${parts.join(' OR ')})`);
      } else if (category) {
        conditions.push(`category = ?`);
        params.push(category);
      }
      if (destination) {
        conditions.push(`(destinations IS NULL OR destinations LIKE ?)`);
        params.push(`%${destination}%`);
      }
      const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
      const rows = await query(
        `SELECT id, author_name, user_id, title, kind, text, image_url,
                CASE WHEN image_data IS NULL THEN 0 ELSE 1 END AS has_image,
                media_url, media_platform, source, source_id, category,
                pinned, featured, destinations, created_at
           FROM posts ${where}
           ORDER BY COALESCE(pinned,0) DESC, COALESCE(featured,0) DESC, id DESC LIMIT ?`,
        [...params, limit]
      );
      return rows.map((r) => ({
        ...r,
        kind: r.kind || 'post',
        pinned: Boolean(Number(r.pinned || 0)),
        featured: Boolean(Number(r.featured || 0)),
        destinations: String(r.destinations || 'feed,community,media').split(',').filter(Boolean),
        has_image: Boolean(Number(r.has_image)),
        image_path: Number(r.has_image) ? `/api/posts/${r.id}/image` : null,
      }));
    },
    async createPost(p) {
      const rows = await query(
        `INSERT INTO posts
           (author_name, user_id, title, kind, text, image_url, image_data, media_url, media_platform, source, source_id, category, pinned, featured, destinations, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id, created_at`,
        [p.author_name, p.user_id || null, p.title || null, p.kind || 'post', p.text, p.image_url, p.image_data, p.media_url, p.media_platform, p.source || null, p.source_id || null, p.category || null, p.pinned ? 1 : 0, p.featured ? 1 : 0, Array.isArray(p.destinations) ? p.destinations.join(',') : (p.destinations || 'feed,community,media'), nowIso()]
      );
      const all = await this.listPosts(200);
      return all.find((r) => r.id === rows[0].id) || { id: rows[0].id, created_at: rows[0].created_at };
    },
    async getPostImage(id) {
      const rows = await query(`SELECT image_data FROM posts WHERE id = ?`, [id]);
      return rows[0] ? rows[0].image_data : null;
    },

    // ---- Member Christian portfolios ----
    async listPortfolios(limit = 200) {
      const rows = await query(
        `SELECT id, name, user_id, bio, picture_url,
                CASE WHEN picture_data IS NULL THEN 0 ELSE 1 END AS has_picture,
                instagram, facebook, tiktok, youtube, website, blog,
                featured_links, created_at
           FROM portfolios ORDER BY id DESC LIMIT ?`,
        [limit]
      );
      return rows.map((r) => ({
        ...r,
        has_picture: Boolean(Number(r.has_picture)),
        picture_path: Number(r.has_picture) ? `/api/portfolios/${r.id}/picture` : null,
        featured_links: r.featured_links ? JSON.parse(r.featured_links) : [],
      }));
    },
    async createPortfolio(p) {
      const rows = await query(
        `INSERT INTO portfolios
           (name, user_id, bio, picture_url, picture_data, instagram, facebook, tiktok,
            youtube, website, blog, featured_links, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id`,
        [
          p.name, p.user_id || null, p.bio, p.picture_url, p.picture_data, p.instagram, p.facebook,
          p.tiktok, p.youtube, p.website, p.blog,
          JSON.stringify(p.featured_links || []), nowIso(),
        ]
      );
      const all = await this.listPortfolios(500);
      return all.find((r) => r.id === rows[0].id) || { id: rows[0].id };
    },
    async getPortfolioPicture(id) {
      const rows = await query(`SELECT picture_data FROM portfolios WHERE id = ?`, [id]);
      return rows[0] ? rows[0].picture_data : null;
    },

    // ---- Reactions (Like / Amen / Save) and comments, keyed by post_key ----
    async getReactions(postKeys) {
      const out = {};
      for (const key of postKeys) {
        out[key] = { like: 0, amen: 0, save: 0, comments: 0 };
      }
      if (!postKeys.length) return out;
      const placeholders = postKeys.map(() => '?').join(', ');
      const rows = await query(
        `SELECT post_key, kind, count FROM post_reactions
          WHERE post_key IN (${placeholders})`,
        postKeys
      );
      for (const r of rows) {
        if (out[r.post_key] && r.kind in out[r.post_key]) {
          out[r.post_key][r.kind] = Number(r.count);
        }
      }
      const commentRows = await query(
        `SELECT post_key, COUNT(*) AS n FROM post_comments
          WHERE post_key IN (${placeholders}) GROUP BY post_key`,
        postKeys
      );
      for (const r of commentRows) {
        if (out[r.post_key]) out[r.post_key].comments = Number(r.n);
      }
      return out;
    },
    // Account reactions are recorded per user (user_reactions) and
    // are idempotent: liking twice counts once, unliking something
    // this account never liked does not decrement the shared count.
    // Guest reactions keep the original aggregate-only behavior.
    async adjustReaction(postKey, kind, delta, userId) {
      if (userId) {
        let changed;
        if (delta > 0) {
          changed = await query(
            `INSERT INTO user_reactions (user_id, post_key, kind, created_at)
             VALUES (?, ?, ?, ?)
             ON CONFLICT (user_id, post_key, kind) DO NOTHING
             RETURNING id`,
            [userId, postKey, kind, nowIso()]
          );
        } else {
          changed = await query(
            `DELETE FROM user_reactions
              WHERE user_id = ? AND post_key = ? AND kind = ?
              RETURNING id`,
            [userId, postKey, kind]
          );
        }
        if (!changed.length) {
          const current = await query(
            `SELECT count FROM post_reactions WHERE post_key = ? AND kind = ?`,
            [postKey, kind]
          );
          return current.length ? Number(current[0].count) : 0;
        }
      }
      const rows = await query(
        `SELECT count FROM post_reactions WHERE post_key = ? AND kind = ?`,
        [postKey, kind]
      );
      const next = Math.max(0, (rows.length ? Number(rows[0].count) : 0) + delta);
      if (rows.length) {
        await query(
          `UPDATE post_reactions SET count = ? WHERE post_key = ? AND kind = ?`,
          [next, postKey, kind]
        );
      } else {
        await query(
          `INSERT INTO post_reactions (post_key, kind, count) VALUES (?, ?, ?)
           ON CONFLICT (post_key, kind) DO NOTHING`,
          [postKey, kind, next]
        );
      }
      return next;
    },
    async listComments(postKey, limit = 200) {
      return query(
        `SELECT id, post_key, author_name, user_id, text, created_at
           FROM post_comments WHERE post_key = ? ORDER BY id ASC LIMIT ?`,
        [postKey, limit]
      );
    },
    async createComment({ post_key, author_name, text, user_id }) {
      const rows = await query(
        `INSERT INTO post_comments (post_key, author_name, user_id, text, created_at)
         VALUES (?, ?, ?, ?, ?)
         RETURNING id, post_key, author_name, user_id, text, created_at`,
        [post_key, author_name, user_id || null, text, nowIso()]
      );
      return rows[0];
    },



    // ---- Faith Chat history (private; never listed publicly,
    // never searched, never mirrored). Only written when the
    // visitor gives a name to POST /api/assistant. ----
    async createFaithChatMessage(m) {
      const rows = await query(
        `INSERT INTO faith_chat_messages
           (name, name_key, user_id, role, text, language, topic, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?) RETURNING id, created_at`,
        [m.name, m.name_key, m.user_id || null, m.role, m.text, m.language || null, m.topic || null, nowIso()]
      );
      return rows[0];
    },
    // Internal only (tests / future private recall for the same
    // display name); no public route exposes this.
    async listFaithChatMessages(nameKey, limit = 100) {
      return query(
        `SELECT id, name, role, text, language, topic, created_at
           FROM faith_chat_messages WHERE name_key = ?
          ORDER BY id ASC LIMIT ?`,
        [nameKey, limit]
      );
    },

    // ---- Discovery engine (sources registry + dedupe items) ----
    async seedDiscoverySources(seeds) {
      for (const s of seeds) {
        // Idempotent seed; refresh the default category on existing
        // rows (e.g. sources seeded before categories existed) without
        // touching enabled/trust an admin may have changed.
        await query(
          `INSERT INTO discovery_sources
             (platform, handle, name, external_id, url, trust, enabled, category, created_at)
           VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?)
           ON CONFLICT (platform, handle) DO UPDATE SET category = excluded.category`,
          [s.platform, s.handle, s.name, s.external_id, s.url, s.trust, s.category || null, nowIso()]
        );
      }
    },
    async listDiscoverySources() {
      const rows = await query(
        `SELECT id, platform, handle, name, external_id, url, trust, enabled,
                category, created_at, last_run_at, last_error
           FROM discovery_sources ORDER BY platform ASC, id ASC`
      );
      return rows.map((r) => ({ ...r, enabled: Boolean(Number(r.enabled)) }));
    },
    async upsertDiscoverySource(s) {
      await query(
        `INSERT INTO discovery_sources
           (platform, handle, name, external_id, url, trust, enabled, category, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (platform, handle) DO UPDATE SET
           name = excluded.name, external_id = excluded.external_id,
           url = excluded.url, trust = excluded.trust, enabled = excluded.enabled,
           category = excluded.category`,
        [s.platform, s.handle, s.name, s.external_id, s.url, s.trust,
         s.enabled === false ? 0 : 1, s.category || null, nowIso()]
      );
      const rows = await query(
        `SELECT id, platform, handle, name, external_id, url, trust, enabled,
                category, created_at, last_run_at, last_error
           FROM discovery_sources WHERE platform = ? AND handle = ?`,
        [s.platform, s.handle]
      );
      const r = rows[0];
      return r ? { ...r, enabled: Boolean(Number(r.enabled)) } : null;
    },
    async recordDiscoveryRun(sourceId, error) {
      await query(
        `UPDATE discovery_sources SET last_run_at = ?, last_error = ? WHERE id = ?`,
        [nowIso(), error || null, sourceId]
      );
    },
    async findDiscoveryItem(platform, externalId) {
      const rows = await query(
        `SELECT id, platform, external_id, url, post_id, created_at
           FROM discovery_items WHERE platform = ? AND external_id = ?`,
        [platform, externalId]
      );
      return rows[0] || null;
    },
    async findPostByMediaUrl(mediaUrl) {
      const rows = await query(
        `SELECT id FROM posts WHERE media_url = ? LIMIT 1`, [mediaUrl]
      );
      return rows[0] || null;
    },
    async createDiscoveryPost(item) {
      const post = await this.createPost({
        author_name: item.author_name,
        user_id: item.user_id || null,
        title: item.title_text || null,
        kind: item.kind || 'post',
        text: item.title,
        image_url: item.image_url || null,
        image_data: null,
        media_url: item.url,
        media_platform: item.platform,
        source: item.source || 'discovery',
        source_id: item.source_id || null,
        category: item.category || null,
        pinned: Boolean(item.pinned),
        featured: Boolean(item.featured),
        destinations: item.destinations || undefined,
      });
      await query(
        `INSERT INTO discovery_items
           (platform, external_id, url, title, author_name, source_id, post_id, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (platform, external_id) DO NOTHING`,
        [item.platform, item.external_id, item.url, item.title,
         item.author_name, item.source_id || null, post.id, nowIso()]
      );
      return post;
    },

    async listDiscoveryPostsMissingCategory(limit = 500) {
      return query(
        `SELECT id, author_name, text, media_platform, source_id
           FROM posts WHERE source = 'discovery' AND category IS NULL
          ORDER BY id ASC LIMIT ?`,
        [limit]
      );
    },
    async updatePostCategory(id, category) {
      await query(`UPDATE posts SET category = ? WHERE id = ?`, [category, id]);
    },
    async listDiscoveryPosts(limit = 1000) {
      return query(
        `SELECT id, author_name, text, media_platform, source_id, category
           FROM posts WHERE source = 'discovery'
          ORDER BY id ASC LIMIT ?`,
        [limit]
      );
    },
    // Delete ONLY a discovery post (standing content-rule purge).
    // discovery_items dedupe rows are kept so purged content is
    // never re-shared.
    async deleteDiscoveryPost(id) {
      const rows = await query(
        `DELETE FROM posts WHERE id = ? AND source = 'discovery' RETURNING id`,
        [id]
      );
      return rows.length > 0;
    },
    async disableDiscoverySourcesByHandle(handles) {
      for (const handle of handles || []) {
        await query(
          `UPDATE discovery_sources SET enabled = 0 WHERE handle = ?`,
          [handle]
        );
      }
    },


    // ---- Login accounts, sessions, password resets ----
    // password_hash / token_hash never leave this layer except the
    // internal getUserByEmail/getUserById lookups used to verify.
    async createUser({ email, display_name, display_name_key, password_hash, role, referred_by }) {
      const rows = await query(
        `INSERT INTO users
           (email, display_name, display_name_key, password_hash, role,
            referred_by, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         RETURNING id, email, display_name, display_name_key, role,
                   referred_by, school_progress, reading_state, bio, public_email,
                   email_public, instagram, facebook, tiktok, youtube,
                   spotify, amazon_music, website, created_at`,
        [
          email, display_name, display_name_key, password_hash,
          role === 'founder' ? 'founder' : 'user',
          referred_by || null, nowIso(),
        ]
      );
      return rows[0];
    },
    async getUserByEmail(email) {
      const rows = await query(`SELECT * FROM users WHERE email = ?`, [email]);
      return rows[0] || null;
    },
    async getUserById(id) {
      const rows = await query(`SELECT * FROM users WHERE id = ?`, [id]);
      return rows[0] || null;
    },
    async getUserByDisplayNameKey(displayNameKey) {
      const rows = await query(
        `SELECT id, email, display_name, display_name_key, role, created_at
           FROM users WHERE display_name_key = ?`,
        [displayNameKey]
      );
      return rows[0] || null;
    },
    async listUsers(limit = 500) {
      return query(
        `SELECT id, email, display_name, role, bio, public_email, email_public,
                  instagram, facebook, tiktok, youtube, spotify,
                  amazon_music, website, created_at
           FROM users ORDER BY id ASC LIMIT ?`,
        [limit]
      );
    },
    async updateUser(id, fields) {
      const allowed = [
        'display_name', 'display_name_key', 'school_progress',
        'reading_state', 'password_hash', 'role', 'bio', 'public_email',
        'email_public', 'instagram', 'facebook', 'tiktok', 'youtube',
        'spotify', 'amazon_music', 'website',
      ];
      const entries = Object.entries(fields || {}).filter(([k]) =>
        allowed.includes(k)
      );
      if (!entries.length) return null;
      const sets = entries.map(([k]) => `${k} = ?`).join(', ');
      const rows = await query(
        `UPDATE users SET ${sets} WHERE id = ?
         RETURNING id, email, display_name, display_name_key, role,
                   referred_by, school_progress, reading_state, bio, public_email,
                   email_public, instagram, facebook, tiktok, youtube,
                   spotify, amazon_music, website, created_at`,
        [...entries.map(([, v]) => v), id]
      );
      const user = rows[0] || null;
      if (user && fields.display_name) {
        // Keep the name shown in groups/DMs current for this account.
        await query(
          `UPDATE conversation_participants SET display_name = ?
            WHERE user_id = ?`,
          [fields.display_name, id]
        );
      }
      return user;
    },
    // Founder account deletion: sessions/resets/reactions go away,
    // published content stays but is detached from the account.
    async deleteUser(id) {
      await query(`DELETE FROM sessions WHERE user_id = ?`, [id]);
      await query(`DELETE FROM password_resets WHERE user_id = ?`, [id]);
      await query(`DELETE FROM user_reactions WHERE user_id = ?`, [id]);
      await query(`DELETE FROM notifications WHERE user_id = ? OR actor_user_id = ?`, [id, id]);
      await query(`DELETE FROM follows WHERE follower_id = ? OR followed_id = ?`, [id, id]);
      await query(`DELETE FROM friendships WHERE requester_id = ? OR addressee_id = ?`, [id, id]);
      for (const table of [
        'community_posts', 'prayer_requests', 'posts', 'portfolios',
        'post_comments', 'messages', 'conversations',
        'conversation_participants', 'support_requests', 'donations',
        'faith_chat_messages',
      ]) {
        await query(`UPDATE ${table} SET user_id = NULL WHERE user_id = ?`, [id]);
      }
      // Invite history (code + counts) stays; it detaches from the
      // deleted account.
      await query(
        `UPDATE invites SET inviter_user_id = NULL WHERE inviter_user_id = ?`,
        [id]
      );
      const rows = await query(
        `DELETE FROM users WHERE id = ? RETURNING id`,
        [id]
      );
      return rows.length > 0;
    },
    async createNotification(n) {
      if (!n.user_id) return null;
      const rows = await query(
        `INSERT INTO notifications
           (user_id, actor_user_id, type, title, body, link,
            related_type, related_id, read_at, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, ?) RETURNING *`,
        [n.user_id, n.actor_user_id || null, n.type, n.title, n.body || null,
         n.link || null, n.related_type || null, n.related_id || null, nowIso()]);
      return rows[0];
    },
    async listNotifications(userId, limit = 100) {
      return query(
        `SELECT * FROM notifications WHERE user_id = ? ORDER BY id DESC LIMIT ?`,
        [userId, Math.min(Math.max(Number(limit) || 100, 1), 200)]);
    },
    async countUnreadNotifications(userId) {
      const rows = await query(
        `SELECT COUNT(*) AS n FROM notifications WHERE user_id = ? AND read_at IS NULL`,
        [userId]);
      return Number(rows[0].n);
    },
    async markNotificationRead(userId, id) {
      const rows = id
        ? await query(`UPDATE notifications SET read_at = ?
                        WHERE user_id = ? AND id = ? AND read_at IS NULL RETURNING id`,
            [nowIso(), userId, id])
        : await query(`UPDATE notifications SET read_at = ?
                        WHERE user_id = ? AND read_at IS NULL RETURNING id`,
            [nowIso(), userId]);
      return rows.length;
    },
    async followUser(followerId, followedId) {
      const existing = await query(
        `SELECT * FROM follows WHERE follower_id = ? AND followed_id = ?`,
        [followerId, followedId]);
      if (existing[0]) return { row: existing[0], created: false };
      const rows = await query(
        `INSERT INTO follows (follower_id, followed_id, created_at)
         VALUES (?, ?, ?) RETURNING *`, [followerId, followedId, nowIso()]);
      return { row: rows[0], created: true };
    },
    async unfollowUser(followerId, followedId) {
      const rows = await query(
        `DELETE FROM follows WHERE follower_id = ? AND followed_id = ? RETURNING id`,
        [followerId, followedId]);
      return rows.length > 0;
    },
    async listFollows() {
      return query(`SELECT * FROM follows ORDER BY id DESC LIMIT 5000`);
    },
    async getFriendship(a, b) {
      const rows = await query(
        `SELECT * FROM friendships
          WHERE (requester_id = ? AND addressee_id = ?)
             OR (requester_id = ? AND addressee_id = ?)
          ORDER BY id DESC LIMIT 1`, [a, b, b, a]);
      return rows[0] || null;
    },
    async createFriendRequest(requesterId, addresseeId) {
      const rows = await query(
        `INSERT INTO friendships (requester_id, addressee_id, status, created_at, updated_at)
         VALUES (?, ?, 'pending', ?, ?) RETURNING *`,
        [requesterId, addresseeId, nowIso(), nowIso()]);
      return rows[0];
    },
    async updateFriendship(id, status) {
      const rows = await query(
        `UPDATE friendships SET status = ?, updated_at = ? WHERE id = ? RETURNING *`,
        [status, nowIso(), id]);
      return rows[0] || null;
    },
    async deleteFriendshipBetween(a, b) {
      const rows = await query(
        `DELETE FROM friendships
          WHERE (requester_id = ? AND addressee_id = ?)
             OR (requester_id = ? AND addressee_id = ?) RETURNING id`,
        [a, b, b, a]);
      return rows.length > 0;
    },
    async listFriendshipsForUser(userId) {
      return query(
        `SELECT * FROM friendships WHERE requester_id = ? OR addressee_id = ?
          ORDER BY id DESC LIMIT 1000`, [userId, userId]);
    },
    async createSession({ token_hash, user_id, expires_at }) {
      const rows = await query(
        `INSERT INTO sessions (token_hash, user_id, expires_at, created_at)
         VALUES (?, ?, ?, ?) RETURNING id, expires_at`,
        [token_hash, user_id, expires_at, nowIso()]
      );
      return rows[0];
    },
    async getSessionUser(tokenHash) {
      const rows = await query(
        `SELECT u.id, u.email, u.display_name, u.display_name_key, u.role,
                u.referred_by, u.school_progress, u.reading_state, u.created_at,
                s.id AS session_id, s.expires_at AS session_expires_at
           FROM sessions s JOIN users u ON u.id = s.user_id
          WHERE s.token_hash = ?`,
        [tokenHash]
      );
      return rows[0] || null;
    },
    async deleteSession(tokenHash) {
      const rows = await query(
        `DELETE FROM sessions WHERE token_hash = ? RETURNING id`,
        [tokenHash]
      );
      return rows.length > 0;
    },
    async deleteUserSessions(userId) {
      await query(`DELETE FROM sessions WHERE user_id = ?`, [userId]);
    },
    // Creating a reset invalidates any earlier unused reset links.
    async createPasswordResetRecord({ token_hash, user_id, expires_at }) {
      await query(
        `UPDATE password_resets SET used_at = ?
          WHERE user_id = ? AND used_at IS NULL`,
        [nowIso(), user_id]
      );
      const rows = await query(
        `INSERT INTO password_resets (token_hash, user_id, expires_at, created_at)
         VALUES (?, ?, ?, ?) RETURNING id, expires_at`,
        [token_hash, user_id, expires_at, nowIso()]
      );
      return rows[0];
    },
    async getPasswordReset(tokenHash) {
      const rows = await query(
        `SELECT id, user_id, expires_at, used_at, created_at
           FROM password_resets WHERE token_hash = ?`,
        [tokenHash]
      );
      return rows[0] || null;
    },
    // Internal/test introspection only; no route exposes reset rows.
    async getLatestPasswordReset(userId) {
      const rows = await query(
        `SELECT id, user_id, token_hash, expires_at, used_at, created_at
           FROM password_resets WHERE user_id = ? ORDER BY id DESC LIMIT 1`,
        [userId]
      );
      return rows[0] || null;
    },
    async deletePasswordReset(tokenHash) {
      await query(`DELETE FROM password_resets WHERE token_hash = ?`, [tokenHash]);
    },
    async deleteUserPasswordResets(userId) {
      await query(`DELETE FROM password_resets WHERE user_id = ?`, [userId]);
    },

    // ---- My activity (private to the account) ----
    async listPostsByUser(userId, limit = 100) {
      const rows = await query(
        `SELECT id, author_name, user_id, text, image_url,
                CASE WHEN image_data IS NULL THEN 0 ELSE 1 END AS has_image,
                media_url, media_platform, source, source_id, category, created_at
           FROM posts WHERE user_id = ? ORDER BY id DESC LIMIT ?`,
        [userId, limit]
      );
      return rows.map((r) => ({
        ...r,
        has_image: Boolean(Number(r.has_image)),
        image_path: Number(r.has_image) ? `/api/posts/${r.id}/image` : null,
      }));
    },
    async listUserReactions(userId, limit = 200) {
      return query(
        `SELECT id, user_id, post_key, kind, created_at
           FROM user_reactions WHERE user_id = ? ORDER BY id DESC LIMIT ?`,
        [userId, limit]
      );
    },
    async getUserReactionsForKeys(userId, postKeys) {
      const out = {};
      for (const key of postKeys) out[key] = { like: false, amen: false, save: false };
      if (!postKeys.length) return out;
      const placeholders = postKeys.map(() => '?').join(', ');
      const rows = await query(
        `SELECT post_key, kind FROM user_reactions
          WHERE user_id = ? AND post_key IN (${placeholders})`,
        [userId, ...postKeys]
      );
      for (const r of rows) {
        if (out[r.post_key] && r.kind in out[r.post_key]) out[r.post_key][r.kind] = true;
      }
      return out;
    },
    async listPrayersByUser(userId, limit = 100) {
      return query(
        `SELECT id, name, request, praying_count, user_id, created_at
           FROM prayer_requests WHERE user_id = ? ORDER BY id DESC LIMIT ?`,
        [userId, limit]
      );
    },
    async listCommunityByUser(userId, limit = 100) {
      return query(
        `SELECT id, name, message, amen_count, user_id, created_at
           FROM community_posts WHERE user_id = ? ORDER BY id DESC LIMIT ?`,
        [userId, limit]
      );
    },
    async listPortfoliosByUser(userId, limit = 100) {
      const rows = await query(
        `SELECT id, name, user_id, bio, picture_url,
                CASE WHEN picture_data IS NULL THEN 0 ELSE 1 END AS has_picture,
                instagram, facebook, tiktok, youtube, website, blog,
                featured_links, created_at
           FROM portfolios WHERE user_id = ? ORDER BY id DESC LIMIT ?`,
        [userId, limit]
      );
      return rows.map((r) => ({
        ...r,
        has_picture: Boolean(Number(r.has_picture)),
        picture_path: Number(r.has_picture) ? `/api/portfolios/${r.id}/picture` : null,
        featured_links: r.featured_links ? JSON.parse(r.featured_links) : [],
      }));
    },
    async listCommentsByUser(userId, limit = 200) {
      return query(
        `SELECT id, post_key, author_name, user_id, text, created_at
           FROM post_comments WHERE user_id = ? ORDER BY id DESC LIMIT ?`,
        [userId, limit]
      );
    },

    // ---- Invites / referrals (2026-12-17) ----
    // One code per account; counts only, never emails.
    async getInviteByUserId(userId) {
      const rows = await query(
        `SELECT id, code, inviter_user_id, inviter_name, clicks,
                registrations, created_at
           FROM invites WHERE inviter_user_id = ?`,
        [userId]
      );
      return rows[0] || null;
    },
    async getInviteByCode(code) {
      const rows = await query(
        `SELECT id, code, inviter_user_id, inviter_name, clicks,
                registrations, created_at
           FROM invites WHERE code = ?`,
        [code]
      );
      return rows[0] || null;
    },
    async createInvite({ code, inviter_user_id, inviter_name }) {
      const rows = await query(
        `INSERT INTO invites
           (code, inviter_user_id, inviter_name, clicks, registrations, created_at)
         VALUES (?, ?, ?, 0, 0, ?)
         RETURNING id, code, inviter_user_id, inviter_name, clicks,
                   registrations, created_at`,
        [code, inviter_user_id || null, inviter_name || null, nowIso()]
      );
      return rows[0];
    },
    async updateInviteName(id, inviterName) {
      const rows = await query(
        `UPDATE invites SET inviter_name = ? WHERE id = ?
         RETURNING id, code, inviter_user_id, inviter_name, clicks,
                   registrations, created_at`,
        [inviterName, id]
      );
      return rows[0] || null;
    },
    // Atomic increment; null when the code does not exist.
    async incrementInviteClicks(code) {
      const rows = await query(
        `UPDATE invites SET clicks = clicks + 1 WHERE code = ?
         RETURNING id, code, clicks, registrations`,
        [code]
      );
      return rows[0] || null;
    },
    async incrementInviteRegistrations(code) {
      const rows = await query(
        `UPDATE invites SET registrations = registrations + 1 WHERE code = ?
         RETURNING id, code, clicks, registrations`,
        [code]
      );
      return rows[0] || null;
    },
    // Founder stats: totals + top inviters (display names + codes
    // only, never emails or other private data).
    async inviteStats(limit = 20) {
      const totalsRows = await query(
        `SELECT COUNT(*) AS invites,
                COALESCE(SUM(clicks), 0) AS clicks,
                COALESCE(SUM(registrations), 0) AS registrations
           FROM invites`
      );
      const top = await query(
        `SELECT code, inviter_user_id, inviter_name, clicks,
                registrations, created_at
           FROM invites
          ORDER BY registrations DESC, clicks DESC, id ASC LIMIT ?`,
        [limit]
      );
      const t = totalsRows[0] || {};
      return {
        totals: {
          invites: Number(t.invites || 0),
          clicks: Number(t.clicks || 0),
          registrations: Number(t.registrations || 0),
        },
        top_inviters: top.map((r) => ({
          code: r.code,
          inviter_user_id: r.inviter_user_id || null,
          inviter_name: r.inviter_name || null,
          clicks: Number(r.clicks || 0),
          registrations: Number(r.registrations || 0),
          created_at: r.created_at,
        })),
      };
    },

    // ---- Platform analytics for ChristMind (Endel, 2026-12-19) ----
    // Real numbers only, counts and public titles/names. Private
    // contents (DM/faith-chat/support texts, emails, tokens) are
    // NEVER read here. There is no page-view tracking on the
    // platform, so "clicks" means invite-link clicks.
    async recordPageView({ path, visitor_hash, referrer_host }) {
      await query(
        `INSERT INTO page_views (path, visitor_hash, referrer_host, created_at)
         VALUES (?, ?, ?, ?)`,
        [path, visitor_hash, referrer_host || null, nowIso()]
      );
    },
    async platformAnalytics() {
      const now = Date.now();
      const since = (ms) => new Date(now - ms).toISOString();
      const H24 = since(24 * 60 * 60 * 1000);
      const D7 = since(7 * 24 * 60 * 60 * 1000);
      const D30 = since(30 * 24 * 60 * 60 * 1000);
      const one = async (sql, params = []) => {
        const rows = await query(sql, params);
        const row = rows[0] || {};
        const out = {};
        for (const [k, v] of Object.entries(row)) {
          out[k] = v === null || v === undefined ? v : (Number.isNaN(Number(v)) ? v : Number(v));
        }
        return out;
      };
      const [users, invites, posts, reactions, comments, messages,
        conversations, community, prayers, churches, portfolios,
        discovery, sessions, donations] = await Promise.all([
        one(`SELECT COUNT(*) AS total,
               SUM(CASE WHEN created_at >= ? THEN 1 ELSE 0 END) AS new_24h,
               SUM(CASE WHEN created_at >= ? THEN 1 ELSE 0 END) AS new_7d,
               SUM(CASE WHEN created_at >= ? THEN 1 ELSE 0 END) AS new_30d,
               SUM(CASE WHEN referred_by IS NOT NULL THEN 1 ELSE 0 END) AS referred
             FROM users`, [H24, D7, D30]),
        one(`SELECT COUNT(*) AS codes,
               COALESCE(SUM(clicks), 0) AS clicks,
               COALESCE(SUM(registrations), 0) AS registrations
             FROM invites`),
        one(`SELECT COUNT(*) AS total,
               SUM(CASE WHEN media_url IS NOT NULL THEN 1 ELSE 0 END) AS media,
               SUM(CASE WHEN source = 'discovery' THEN 1 ELSE 0 END) AS discovery,
               SUM(CASE WHEN source = 'founder' THEN 1 ELSE 0 END) AS founder,
               SUM(CASE WHEN created_at >= ? THEN 1 ELSE 0 END) AS new_24h,
               SUM(CASE WHEN created_at >= ? THEN 1 ELSE 0 END) AS new_7d,
               MAX(created_at) AS latest_at
             FROM posts`, [H24, D7]),
        one(`SELECT COALESCE(SUM(count), 0) AS total,
               COALESCE(SUM(CASE WHEN kind = 'like' THEN count ELSE 0 END), 0) AS likes,
               COALESCE(SUM(CASE WHEN kind = 'amen' THEN count ELSE 0 END), 0) AS amens,
               COALESCE(SUM(CASE WHEN kind = 'save' THEN count ELSE 0 END), 0) AS saves
             FROM post_reactions`),
        one(`SELECT COUNT(*) AS total,
               SUM(CASE WHEN created_at >= ? THEN 1 ELSE 0 END) AS new_7d
             FROM post_comments`, [D7]),
        one(`SELECT COUNT(*) AS total,
               SUM(CASE WHEN created_at >= ? THEN 1 ELSE 0 END) AS new_24h,
               SUM(CASE WHEN created_at >= ? THEN 1 ELSE 0 END) AS new_7d,
               MAX(created_at) AS latest_at
             FROM messages`, [H24, D7]),
        one(`SELECT COUNT(*) AS total,
               SUM(CASE WHEN kind = 'group' THEN 1 ELSE 0 END) AS groups,
               SUM(CASE WHEN kind = 'team' THEN 1 ELSE 0 END) AS teams,
               SUM(CASE WHEN kind = 'dm' THEN 1 ELSE 0 END) AS dms
             FROM conversations`),
        one(`SELECT COUNT(*) AS total FROM community_posts`),
        one(`SELECT COUNT(*) AS total,
               COALESCE(SUM(praying_count), 0) AS praying
             FROM prayer_requests`),
        one(`SELECT COUNT(*) AS total FROM churches`),
        one(`SELECT COUNT(*) AS total FROM portfolios`),
        one(`SELECT COUNT(*) AS sources,
               SUM(CASE WHEN enabled = 1 THEN 1 ELSE 0 END) AS enabled_sources,
               SUM(CASE WHEN last_error IS NOT NULL THEN 1 ELSE 0 END) AS sources_with_errors,
               MAX(last_run_at) AS last_run_at
             FROM discovery_sources`),
        one(`SELECT COUNT(*) AS active FROM sessions WHERE expires_at > ?`,
          [new Date(now).toISOString()]),
        one(`SELECT COUNT(*) AS total FROM donations`),
      ]);
      const [byCategory, byPlatform, topPosts, recentPosts, recentMembers, topInviters,
        viewTotals, viewDaily, topPages, usersDaily, postsDaily] =
        await Promise.all([
          query(`SELECT category, COUNT(*) AS n FROM posts
                  WHERE category IS NOT NULL GROUP BY category ORDER BY n DESC`),
          query(`SELECT media_platform, COUNT(*) AS n FROM posts
                  WHERE media_platform IS NOT NULL
                  GROUP BY media_platform ORDER BY n DESC`),
          query(`SELECT p.id, p.title, p.text, p.author_name, p.category,
                        p.media_platform, p.created_at,
                        COALESCE((SELECT SUM(r.count) FROM post_reactions r
                                   WHERE r.post_key = 'post-' || CAST(p.id AS TEXT)), 0) AS reactions,
                        (SELECT COUNT(*) FROM post_comments c
                          WHERE c.post_key = 'post-' || CAST(p.id AS TEXT)) AS comments
                   FROM posts p
                  ORDER BY reactions DESC, comments DESC, p.id DESC LIMIT 5`),
          query(`SELECT id, title, text, author_name, category,
                        media_platform, source, created_at
                   FROM posts ORDER BY id DESC LIMIT 5`),
          query(`SELECT display_name, created_at FROM users
                  ORDER BY id DESC LIMIT 5`),
          query(`SELECT inviter_name, clicks, registrations FROM invites
                  ORDER BY registrations DESC, clicks DESC, id ASC LIMIT 5`),
          one(`SELECT COUNT(*) AS total,
                 SUM(CASE WHEN created_at >= ? THEN 1 ELSE 0 END) AS today_24h,
                 SUM(CASE WHEN created_at >= ? THEN 1 ELSE 0 END) AS last_7d,
                 SUM(CASE WHEN created_at >= ? THEN 1 ELSE 0 END) AS last_30d,
                 COUNT(DISTINCT visitor_hash) AS unique_total,
                 COUNT(DISTINCT CASE WHEN created_at >= ? THEN visitor_hash END) AS unique_24h,
                 COUNT(DISTINCT CASE WHEN created_at >= ? THEN visitor_hash END) AS unique_7d,
                 COUNT(DISTINCT CASE WHEN created_at >= ? THEN visitor_hash END) AS unique_30d
               FROM page_views`, [H24, D7, D30, H24, D7, D30]),
          query(`SELECT substr(created_at, 1, 10) AS day, COUNT(*) AS views,
                        COUNT(DISTINCT visitor_hash) AS uniques
                   FROM page_views WHERE created_at >= ?
                  GROUP BY day ORDER BY day ASC`, [D30]),
          query(`SELECT path, COUNT(*) AS views,
                        COUNT(DISTINCT visitor_hash) AS uniques
                   FROM page_views WHERE created_at >= ?
                  GROUP BY path ORDER BY views DESC LIMIT 10`, [D30]),
          query(`SELECT substr(created_at, 1, 10) AS day, COUNT(*) AS n
                   FROM users WHERE created_at >= ?
                  GROUP BY day ORDER BY day ASC`, [D30]),
          query(`SELECT substr(created_at, 1, 10) AS day, COUNT(*) AS n
                   FROM posts WHERE created_at >= ?
                  GROUP BY day ORDER BY day ASC`, [D30]),
        ]);
      const cleanPost = (p) => ({
        id: p.id,
        title: (p.title || p.text || '').slice(0, 120) || null,
        author_name: p.author_name || null,
        category: p.category || null,
        media_platform: p.media_platform || null,
        created_at: p.created_at,
        ...(p.reactions !== undefined
          ? { reactions: Number(p.reactions || 0), comments: Number(p.comments || 0) }
          : {}),
        ...(p.source !== undefined ? { source: p.source || null } : {}),
      });
      const num = (obj) => {
        const out = {};
        for (const [k, v] of Object.entries(obj || {})) {
          out[k] = v === null || v === undefined ? null : Number(v) || 0;
          if (typeof v === 'string' && Number.isNaN(Number(v))) out[k] = v;
        }
        return out;
      };
      return {
        generated_at: new Date(now).toISOString(),
        page_views_tracked: true,
        views: {
          ...num(viewTotals),
          daily: viewDaily.map((r) => ({
            day: r.day, views: Number(r.views || 0), uniques: Number(r.uniques || 0),
          })),
          top_pages: topPages.map((r) => ({
            path: r.path, views: Number(r.views || 0), uniques: Number(r.uniques || 0),
          })),
        },
        growth: {
          users_daily: usersDaily.map((r) => ({ day: r.day, count: Number(r.n || 0) })),
          posts_daily: postsDaily.map((r) => ({ day: r.day, count: Number(r.n || 0) })),
        },
        users: num(users),
        invites: num(invites),
        posts: { ...num(posts), latest_at: posts.latest_at || null },
        reactions: num(reactions),
        comments: num(comments),
        messages: { ...num(messages), latest_at: messages.latest_at || null },
        conversations: num(conversations),
        community_posts: Number(community.total || 0),
        prayer_requests: num(prayers),
        churches: Number(churches.total || 0),
        portfolios: Number(portfolios.total || 0),
        discovery: { ...num(discovery), last_run_at: discovery.last_run_at || null },
        active_sessions: Number(sessions.active || 0),
        donations: Number(donations.total || 0),
        posts_by_category: byCategory.map((r) => ({ category: r.category, count: Number(r.n || 0) })),
        posts_by_platform: byPlatform.map((r) => ({ platform: r.media_platform, count: Number(r.n || 0) })),
        top_posts: topPosts.map(cleanPost),
        recent_posts: recentPosts.map(cleanPost),
        recent_members: recentMembers.map((r) => ({
          display_name: r.display_name, created_at: r.created_at,
        })),
        top_inviters: topInviters.map((r) => ({
          inviter_name: r.inviter_name || null,
          clicks: Number(r.clicks || 0),
          registrations: Number(r.registrations || 0),
        })),
      };
    },


    // ---- Founder taste + social accounts (2026-12-19) ----
    async getPostById(id) {
      const rows = await query(
        `SELECT p.id, p.author_name, p.user_id, p.title, p.kind, p.text,
                p.image_url, p.media_url, p.media_platform, p.source,
                p.source_id, p.category, p.pinned, p.featured,
                p.destinations, p.created_at,
                ds.handle AS source_handle, ds.name AS source_name,
                ds.platform AS source_platform, ds.trust AS source_trust
           FROM posts p
           LEFT JOIN discovery_sources ds ON ds.id = p.source_id
          WHERE p.id = ?`, [id]);
      return rows[0] || null;
    },
    // Signals are derived live from Endel's own account reactions
    // and comments, so unliking or deleting a comment relearns the
    // profile automatically. Only post-N keys can join to posts;
    // static verse/blog keys are counted in totals by the caller.
    async founderTasteSignals(founderEmail) {
      const users = await query(
        `SELECT id, email, display_name, role FROM users
          WHERE role = 'founder' OR lower(email) = lower(?)
          ORDER BY CASE WHEN lower(email) = lower(?) THEN 0 ELSE 1 END, id ASC LIMIT 1`,
        [founderEmail || '', founderEmail || '']);
      const founder = users[0] || null;
      if (!founder) return { founder: null, reactions: [], comments: [] };
      const reactions = await query(
        `SELECT ur.post_key, ur.kind, ur.created_at,
                p.id AS post_id, p.author_name, p.title, p.text,
                p.media_url, p.media_platform, p.source, p.source_id,
                p.category, ds.handle AS source_handle,
                ds.name AS source_name, ds.platform AS source_platform,
                ds.trust AS source_trust
           FROM user_reactions ur
           LEFT JOIN posts p
             ON ur.post_key = 'post-' || CAST(p.id AS TEXT)
           LEFT JOIN discovery_sources ds ON ds.id = p.source_id
          WHERE ur.user_id = ?
          ORDER BY ur.created_at DESC, ur.id DESC LIMIT 1000`, [founder.id]);
      const comments = await query(
        `SELECT c.id, c.post_key, c.text AS comment_text, c.created_at,
                p.id AS post_id, p.author_name, p.title, p.text,
                p.media_url, p.media_platform, p.source, p.source_id,
                p.category, ds.handle AS source_handle,
                ds.name AS source_name, ds.platform AS source_platform,
                ds.trust AS source_trust
           FROM post_comments c
           LEFT JOIN posts p
             ON c.post_key = 'post-' || CAST(p.id AS TEXT)
           LEFT JOIN discovery_sources ds ON ds.id = p.source_id
          WHERE c.user_id = ?
          ORDER BY c.created_at DESC, c.id DESC LIMIT 1000`, [founder.id]);
      return {
        founder: { id: founder.id, display_name: founder.display_name },
        reactions, comments,
      };
    },
    async seedFounderSocialAccounts(seeds) {
      for (const a of seeds || []) {
        await query(
          `INSERT INTO founder_social_accounts
             (platform, handle, display_name, profile_url, external_id,
              account_kind, sync_mode, auto_share, category, destinations,
              status, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT (platform) DO NOTHING`,
          [a.platform, a.handle || null, a.display_name || null,
           a.profile_url || null, a.external_id || null,
           a.account_kind || null, a.sync_mode || 'manual',
           a.auto_share ? 1 : 0, a.category || null,
           Array.isArray(a.destinations) ? a.destinations.join(',') : (a.destinations || 'feed,community,media'),
           a.status || 'linked', nowIso(), nowIso()]);
      }
      return this.listFounderSocialAccounts();
    },
    async listFounderSocialAccounts() {
      const rows = await query(
        `SELECT * FROM founder_social_accounts ORDER BY id ASC`);
      return rows.map((r) => ({
        ...r,
        auto_share: Boolean(Number(r.auto_share || 0)),
        shared_count: Number(r.shared_count || 0),
        destinations: String(r.destinations || 'feed,community,media').split(',').filter(Boolean),
        last_result: r.last_result ? JSON.parse(r.last_result) : null,
      }));
    },
    async getFounderSocialAccount(platform) {
      const rows = await this.listFounderSocialAccounts();
      return rows.find((r) => r.platform === platform) || null;
    },
    async upsertFounderSocialAccount(a) {
      await query(
        `INSERT INTO founder_social_accounts
           (platform, handle, display_name, profile_url, external_id,
            account_kind, sync_mode, auto_share, category, destinations,
            status, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (platform) DO UPDATE SET
           handle = excluded.handle,
           display_name = excluded.display_name,
           profile_url = excluded.profile_url,
           external_id = excluded.external_id,
           account_kind = excluded.account_kind,
           sync_mode = excluded.sync_mode,
           auto_share = excluded.auto_share,
           category = excluded.category,
           destinations = excluded.destinations,
           status = excluded.status,
           updated_at = excluded.updated_at`,
        [a.platform, a.handle || null, a.display_name || null,
         a.profile_url || null, a.external_id || null,
         a.account_kind || null, a.sync_mode || 'manual',
         a.auto_share ? 1 : 0, a.category || null,
         Array.isArray(a.destinations) ? a.destinations.join(',') : (a.destinations || 'feed,community,media'),
         a.status || 'linked', nowIso(), nowIso()]);
      return this.getFounderSocialAccount(a.platform);
    },
    async recordFounderSocialSync(platform, result) {
      const current = await this.getFounderSocialAccount(platform);
      if (!current) return null;
      const shared = Number(result && result.added || 0);
      await query(
        `UPDATE founder_social_accounts
            SET last_synced_at = ?, last_error = ?, last_result = ?,
                shared_count = COALESCE(shared_count, 0) + ?,
                status = ?, updated_at = ?
          WHERE platform = ?`,
        [nowIso(), result && result.error ? String(result.error).slice(0, 500) : null,
         JSON.stringify(result || {}).slice(0, 4000), shared,
         result && result.status ? result.status : current.status,
         nowIso(), platform]);
      return this.getFounderSocialAccount(platform);
    },

    async listBibleNotes(userId) {
      return query(`SELECT * FROM bible_notes WHERE user_id = ? ORDER BY updated_at DESC, id DESC LIMIT 500`, [userId]);
    },
    async upsertBibleNote(n) {
      const existing = await query(
        `SELECT * FROM bible_notes WHERE user_id=? AND book=? AND chapter=? AND verse IS NOT DISTINCT FROM ? AND version IS NOT DISTINCT FROM ?`,
        [n.user_id, n.book, n.chapter, n.verse, n.version]);
      // IS ? works for values in sqlite; postgres fallback below if needed
      let row = existing[0];
      if (!row && n.verse != null) {
        const rows = await query(
          `SELECT * FROM bible_notes WHERE user_id=? AND book=? AND chapter=? AND verse=? AND version=?`,
          [n.user_id, n.book, n.chapter, n.verse, n.version]);
        row = rows[0];
      }
      if (row) {
        await query(`UPDATE bible_notes SET verse_text=?, color=?, note=?, updated_at=? WHERE id=?`,
          [n.verse_text, n.color, n.note, nowIso(), row.id]);
        const rows = await query(`SELECT * FROM bible_notes WHERE id=?`, [row.id]);
        return rows[0];
      }
      await query(`INSERT INTO bible_notes (user_id,book,chapter,verse,version,verse_text,color,note,created_at,updated_at)
        VALUES (?,?,?,?,?,?,?,?,?,?)`,
        [n.user_id,n.book,n.chapter,n.verse,n.version,n.verse_text,n.color,n.note,nowIso(),nowIso()]);
      const rows = await query(`SELECT * FROM bible_notes WHERE user_id=? ORDER BY id DESC LIMIT 1`,[n.user_id]);
      return rows[0];
    },
    async deleteBibleNote(userId, id) {
      const rows = await query(`SELECT id FROM bible_notes WHERE id=? AND user_id=?`,[id,userId]);
      if (!rows.length) return false;
      await query(`DELETE FROM bible_notes WHERE id=? AND user_id=?`,[id,userId]);
      return true;
    },

    // ---- User Media submissions / moderation queue ----
    async createMediaSubmission(m) {
      const now = nowIso();
      const rows = await query(
        `INSERT INTO media_submissions
           (user_id, author_name, title, text, category, media_url, media_platform,
            image_url, status, decision, reason, checks, score, post_id,
            reviewed_by, reviewed_at, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         RETURNING id`,
        [m.user_id || null, m.author_name || null, m.title || null, m.text || null,
         m.category || null, m.media_url || null, m.media_platform || null,
         m.image_url || null, m.status || 'pending', m.decision || null,
         m.reason || null, m.checks ? JSON.stringify(m.checks) : null,
         m.score == null ? null : Number(m.score), m.post_id || null,
         m.reviewed_by || null, m.reviewed_at || null, now, now]
      );
      return this.getMediaSubmission(rows[0].id);
    },
    async getMediaSubmission(id) {
      const rows = await query(`SELECT * FROM media_submissions WHERE id = ?`, [id]);
      return rows[0] ? decorateMediaSubmission(rows[0]) : null;
    },
    async listMediaSubmissions({ status = null, userId = null, limit = 200 } = {}) {
      const conditions = []; const params = [];
      if (status) { conditions.push('status = ?'); params.push(status); }
      if (userId) { conditions.push('user_id = ?'); params.push(userId); }
      const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
      const rows = await query(
        `SELECT * FROM media_submissions ${where} ORDER BY id DESC LIMIT ?`,
        [...params, limit]);
      return rows.map(decorateMediaSubmission);
    },
    async findMediaSubmissionByUrl(mediaUrl) {
      if (!mediaUrl) return null;
      const rows = await query(
        `SELECT * FROM media_submissions WHERE media_url = ?
           AND status IN ('pending','approved','auto_approved')
         ORDER BY id DESC LIMIT 1`, [mediaUrl]);
      return rows[0] ? decorateMediaSubmission(rows[0]) : null;
    },
    async findPostByMediaUrl(mediaUrl) {
      if (!mediaUrl) return null;
      const rows = await query(
        `SELECT id, author_name, user_id, title, kind, text, image_url, media_url,
                media_platform, source, category, created_at
           FROM posts WHERE media_url = ? ORDER BY id DESC LIMIT 1`, [mediaUrl]);
      return rows[0] || null;
    },
    async countApprovedMediaSubmissions(userId) {
      if (!userId) return 0;
      const rows = await query(
        `SELECT COUNT(*) AS count FROM media_submissions
          WHERE user_id = ? AND status IN ('approved','auto_approved')`, [userId]);
      return Number(rows[0] ? rows[0].count : 0);
    },
    async countPendingMediaSubmissions() {
      const rows = await query(
        `SELECT COUNT(*) AS count FROM media_submissions WHERE status = 'pending'`);
      return Number(rows[0] ? rows[0].count : 0);
    },
    async updateMediaSubmission(id, fields) {
      const allowed = ['title','text','category','media_url','media_platform','image_url',
        'status','decision','reason','checks','score','post_id','reviewed_by','reviewed_at'];
      const entries = Object.entries(fields || {}).filter(([k]) => allowed.includes(k));
      if (!entries.length) return this.getMediaSubmission(id);
      const sets = entries.map(([k]) => `${k} = ?`).join(', ');
      const values = entries.map(([k, v]) => k === 'checks' && v && typeof v === 'object' ? JSON.stringify(v) : v);
      await query(`UPDATE media_submissions SET ${sets}, updated_at = ? WHERE id = ?`,
        [...values, nowIso(), id]);
      return this.getMediaSubmission(id);
    },

    // ---- Site settings (Founder Studio page texts) ----
    async getSettings() {
      const rows = await query(`SELECT key, value, updated_at FROM site_settings`);
      const out = {};
      for (const r of rows) {
        try { out[r.key] = JSON.parse(r.value); } catch { out[r.key] = r.value; }
      }
      return out;
    },
    async setSetting(key, value) {
      const encoded = JSON.stringify(value);
      const existing = await query(`SELECT key FROM site_settings WHERE key = ?`, [key]);
      if (existing.length) {
        await query(`UPDATE site_settings SET value = ?, updated_at = ? WHERE key = ?`, [encoded, nowIso(), key]);
      } else {
        await query(`INSERT INTO site_settings (key, value, updated_at) VALUES (?, ?, ?)`, [key, encoded, nowIso()]);
      }
      return value;
    },

    // ---- Admin moderation (founder edit + delete) ----
    async getResource(resource, id) {
      const table = TABLES[resource];
      if (!table) return null;
      const rows = await query(`SELECT * FROM ${table} WHERE id = ?`, [id]);
      return rows[0] || null;
    },
    async updateResource(resource, id, fields) {
      const table = TABLES[resource];
      const allowed = EDITABLE_FIELDS[resource] || [];
      if (!table) return null;
      const entries = Object.entries(fields || {}).filter(([k]) => allowed.includes(k));
      if (!entries.length) return null;
      const sets = entries.map(([k]) => `${k} = ?`).join(', ');
      const rows = await query(
        `UPDATE ${table} SET ${sets} WHERE id = ? RETURNING *`,
        [...entries.map(([, v]) => v), id]
      );
      return rows[0] || null;
    },
    async deleteResource(resource, id) {
      const table = TABLES[resource];
      if (!table) return false;
      if (resource === 'users') return this.deleteUser(id);
      if (resource === 'conversations') {
        await query(`DELETE FROM messages WHERE conversation_id = ?`, [id]);
        await query(
          `DELETE FROM conversation_participants WHERE conversation_id = ?`,
          [id]
        );
      }
      const rows = await query(
        `DELETE FROM ${table} WHERE id = ? RETURNING id`,
        [id]
      );
      return rows.length > 0;
    },
  };
}

module.exports = { createDb, TABLES, EDITABLE_FIELDS };
