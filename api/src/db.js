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
  ],
};

function buildAdapter(kind, query, runDdl) {
  return {
    kind,

    async init() {
      await runDdl(DDL);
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

    // ---- Admin moderation ----
    async deleteResource(resource, id) {
      const table = TABLES[resource];
      if (!table) return false;
      const rows = await query(
        `DELETE FROM ${table} WHERE id = ? RETURNING id`,
        [id]
      );
      return rows.length > 0;
    },
  };
}

module.exports = { createDb, TABLES };
