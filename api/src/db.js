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
};

// Founder-editable fields per admin resource (Endel, 2026-12-16).
// Anything not listed here can never be changed through the admin
// edit endpoint (ids, timestamps, counts, seeds, dedupe keys...).
const EDITABLE_FIELDS = {
  posts: ['author_name', 'text', 'category', 'image_url', 'media_url', 'media_platform'],
  community: ['name', 'message'],
  prayers: ['name', 'request'],
  churches: ['name', 'city', 'province', 'country', 'address', 'service_times', 'contact_email', 'website'],
  portfolios: ['name', 'bio', 'picture_url', 'instagram', 'facebook', 'tiktok', 'youtube', 'website', 'blog'],
  comments: ['author_name', 'text'],
  conversations: ['name'],
  messages: ['sender_name', 'text'],
  'support-requests': ['name', 'contact', 'need', 'message'],
  'discovery-sources': ['name', 'url', 'trust', 'category', 'enabled'],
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
  ],
};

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
      ]) {
        try { await query(stmt); } catch { /* already migrated */ }
      }
      await this.seedConversations();
    },

    // ---- Community wall ----
    async listCommunity(limit = 100) {
      return query(
        `SELECT id, name, message, amen_count, created_at
           FROM community_posts ORDER BY id DESC LIMIT ?`,
        [limit]
      );
    },
    async createCommunity({ name, message }) {
      const rows = await query(
        `INSERT INTO community_posts (name, message, amen_count, created_at)
         VALUES (?, ?, 0, ?) RETURNING id, name, message, amen_count, created_at`,
        [name, message, nowIso()]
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
        `SELECT id, name, request, praying_count, created_at
           FROM prayer_requests ORDER BY id DESC LIMIT ?`,
        [limit]
      );
    },
    async createPrayer({ name, request }) {
      const rows = await query(
        `INSERT INTO prayer_requests (name, request, praying_count, created_at)
         VALUES (?, ?, 0, ?) RETURNING id, name, request, praying_count, created_at`,
        [name, request, nowIso()]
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
    async createSupportRequest({ name, contact, need, message }) {
      const rows = await query(
        `INSERT INTO support_requests (name, contact, need, message, created_at)
         VALUES (?, ?, ?, ?, ?) RETURNING id, created_at`,
        [name, contact, need, message, nowIso()]
      );
      return rows[0];
    },

    // ---- Church directory ----
    async listChurches(limit = 500) {
      return query(
        `SELECT id, name, city, province, country, address, service_times,
                contact_email, website, created_at
           FROM churches ORDER BY name ASC, id ASC LIMIT ?`,
        [limit]
      );
    },
    async createChurch(c) {
      const rows = await query(
        `INSERT INTO churches
           (name, city, province, country, address, service_times,
            contact_email, website, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         RETURNING id, name, city, province, country, address, service_times,
                   contact_email, website, created_at`,
        [
          c.name,
          c.city,
          c.province,
          c.country,
          c.address,
          c.service_times,
          c.contact_email,
          c.website,
          nowIso(),
        ]
      );
      return rows[0];
    },

    // ---- Donations ----
    // Idempotent on stripe_session_id: returns the row, or null if this
    // session was already recorded.
    async recordDonation(d) {
      const rows = await query(
        `INSERT INTO donations
           (tier, amount, currency, email, stripe_session_id, mode, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (stripe_session_id) DO NOTHING
         RETURNING id`,
        [d.tier, d.amount, d.currency, d.email, d.stripe_session_id, d.mode, nowIso()]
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
        `SELECT c.id, c.kind, c.name, c.is_seed, c.created_at, c.last_message_at,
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
        `SELECT c.id, c.kind, c.name, c.is_seed, c.created_at, c.last_message_at,
                (SELECT COUNT(*) FROM conversation_participants p
                  WHERE p.conversation_id = c.id) AS participant_count
           FROM conversations c WHERE c.id = ?`,
        [id]
      );
      return rows[0] || null;
    },
    async listParticipants(conversationId) {
      return query(
        `SELECT display_name, joined_at FROM conversation_participants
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
    async joinConversation(conversationId, displayName, nameKey) {
      await query(
        `INSERT INTO conversation_participants
           (conversation_id, display_name, name_key, joined_at)
         VALUES (?, ?, ?, ?) ON CONFLICT (conversation_id, name_key) DO NOTHING`,
        [conversationId, displayName, nameKey, nowIso()]
      );
      return this.getConversation(conversationId);
    },
    async createConversation({ kind, name, displayName, nameKey }) {
      const rows = await query(
        `INSERT INTO conversations (kind, name, is_seed, created_at, last_message_at)
         VALUES (?, ?, 0, ?, NULL) RETURNING id`,
        [kind, name, nowIso()]
      );
      const id = rows[0].id;
      await this.joinConversation(id, displayName, nameKey);
      return this.getConversation(id);
    },
    async findOrCreateDm(a, b) {
      // a, b: { displayName, nameKey }
      const mine = await query(
        `SELECT c.id FROM conversations c
           JOIN conversation_participants p ON p.conversation_id = c.id
          WHERE c.kind = 'dm' AND p.name_key = ?`,
        [a.nameKey]
      );
      for (const row of mine) {
        if (await this.isParticipant(row.id, b.nameKey)) {
          return this.getConversation(row.id);
        }
      }
      const rows = await query(
        `INSERT INTO conversations (kind, name, is_seed, created_at, last_message_at)
         VALUES ('dm', NULL, 0, ?, NULL) RETURNING id`,
        [nowIso()]
      );
      const id = rows[0].id;
      await this.joinConversation(id, a.displayName, a.nameKey);
      await this.joinConversation(id, b.displayName, b.nameKey);
      return this.getConversation(id);
    },
    async listDmsFor(nameKey, limit = 100) {
      const rows = await query(
        `SELECT c.id, c.kind, c.name, c.is_seed, c.created_at, c.last_message_at
           FROM conversations c
           JOIN conversation_participants p ON p.conversation_id = c.id
          WHERE c.kind = 'dm' AND p.name_key = ?
          ORDER BY COALESCE(c.last_message_at, c.created_at) DESC, c.id DESC
          LIMIT ?`,
        [nameKey, limit]
      );
      for (const row of rows) {
        row.participants = (await this.listParticipants(row.id)).map(
          (p) => p.display_name
        );
      }
      return rows;
    },
    async listMessages(conversationId, limit = 200) {
      // Oldest first for chat display; take the most recent `limit`.
      const rows = await query(
        `SELECT id, conversation_id, sender_name, text, created_at
           FROM messages WHERE conversation_id = ?
          ORDER BY id DESC LIMIT ?`,
        [conversationId, limit]
      );
      return rows.reverse();
    },
    async createMessage(conversationId, senderName, text) {
      const rows = await query(
        `INSERT INTO messages (conversation_id, sender_name, text, created_at)
         VALUES (?, ?, ?, ?)
         RETURNING id, conversation_id, sender_name, text, created_at`,
        [conversationId, senderName, text, nowIso()]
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
    async listPosts(limit = 100, mediaOnly = false, category = null) {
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
      const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
      const rows = await query(
        `SELECT id, author_name, text, image_url,
                CASE WHEN image_data IS NULL THEN 0 ELSE 1 END AS has_image,
                media_url, media_platform, source, source_id, category, created_at
           FROM posts ${where} ORDER BY id DESC LIMIT ?`,
        [...params, limit]
      );
      return rows.map((r) => ({
        ...r,
        has_image: Boolean(Number(r.has_image)),
        image_path: Number(r.has_image) ? `/api/posts/${r.id}/image` : null,
      }));
    },
    async createPost(p) {
      const rows = await query(
        `INSERT INTO posts
           (author_name, text, image_url, image_data, media_url, media_platform, source, source_id, category, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id, created_at`,
        [p.author_name, p.text, p.image_url, p.image_data, p.media_url, p.media_platform, p.source || null, p.source_id || null, p.category || null, nowIso()]
      );
      const all = await this.listPosts(1);
      return all.find((r) => r.id === rows[0].id) || { id: rows[0].id, created_at: rows[0].created_at };
    },
    async getPostImage(id) {
      const rows = await query(`SELECT image_data FROM posts WHERE id = ?`, [id]);
      return rows[0] ? rows[0].image_data : null;
    },

    // ---- Member Christian portfolios ----
    async listPortfolios(limit = 200) {
      const rows = await query(
        `SELECT id, name, bio, picture_url,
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
           (name, bio, picture_url, picture_data, instagram, facebook, tiktok,
            youtube, website, blog, featured_links, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id`,
        [
          p.name, p.bio, p.picture_url, p.picture_data, p.instagram, p.facebook,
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
    async adjustReaction(postKey, kind, delta) {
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
        `SELECT id, post_key, author_name, text, created_at
           FROM post_comments WHERE post_key = ? ORDER BY id ASC LIMIT ?`,
        [postKey, limit]
      );
    },
    async createComment({ post_key, author_name, text }) {
      const rows = await query(
        `INSERT INTO post_comments (post_key, author_name, text, created_at)
         VALUES (?, ?, ?, ?)
         RETURNING id, post_key, author_name, text, created_at`,
        [post_key, author_name, text, nowIso()]
      );
      return rows[0];
    },



    // ---- Faith Chat history (private; never listed publicly,
    // never searched, never mirrored). Only written when the
    // visitor gives a name to POST /api/assistant. ----
    async createFaithChatMessage(m) {
      const rows = await query(
        `INSERT INTO faith_chat_messages
           (name, name_key, role, text, language, topic, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?) RETURNING id, created_at`,
        [m.name, m.name_key, m.role, m.text, m.language || null, m.topic || null, nowIso()]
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
        text: item.title,
        image_url: item.image_url || null,
        image_data: null,
        media_url: item.url,
        media_platform: item.platform,
        source: 'discovery',
        source_id: item.source_id || null,
        category: item.category || null,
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
