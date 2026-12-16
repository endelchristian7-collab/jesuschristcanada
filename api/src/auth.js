'use strict';

/**
 * Account authentication primitives (Endel, 2026-12-16).
 *
 * - Passwords: scrypt (Node crypto) with a per-user random salt,
 *   stored as `scrypt$N$r$p$saltB64$hashB64`. Plaintext passwords are
 *   never stored or logged.
 * - Session / password-reset tokens: 32 random bytes, returned to the
 *   client exactly once; only their SHA-256 hash is stored, so a
 *   database leak does not leak usable tokens.
 */

const crypto = require('crypto');
const { promisify } = require('util');

const scrypt = promisify(crypto.scrypt);

const SCRYPT_N = 16384;
const SCRYPT_R = 8;
const SCRYPT_P = 1;
const KEY_LENGTH = 64;
const SALT_LENGTH = 16;

// Founder account (Endel, 2026-12-16): the account registered with
// the founder email carries admin power (edit/delete) with no key
// entry. Configurable via FOUNDER_EMAIL; default is Endel's email.
const DEFAULT_FOUNDER_EMAIL = 'endelchristian7@gmail.com';

function founderEmail() {
  return String(process.env.FOUNDER_EMAIL || DEFAULT_FOUNDER_EMAIL)
    .trim()
    .toLowerCase();
}

function isFounderEmail(email) {
  return String(email || '').trim().toLowerCase() === founderEmail();
}

function roleForEmail(email) {
  return isFounderEmail(email) ? 'founder' : 'user';
}

// Effective founder check: stored role AND the founder email, so
// changing FOUNDER_EMAIL revokes the old account's admin power.
function isFounderUser(user) {
  return Boolean(
    user && user.role === 'founder' && isFounderEmail(user.email)
  );
}

const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 days
const RESET_TTL_MS = 60 * 60 * 1000; // 1 hour

async function hashPassword(password) {
  const salt = crypto.randomBytes(SALT_LENGTH);
  const derived = await scrypt(String(password), salt, KEY_LENGTH, {
    N: SCRYPT_N,
    r: SCRYPT_R,
    p: SCRYPT_P,
  });
  return [
    'scrypt',
    SCRYPT_N,
    SCRYPT_R,
    SCRYPT_P,
    salt.toString('base64'),
    derived.toString('base64'),
  ].join('$');
}

async function verifyPassword(password, stored) {
  try {
    const parts = String(stored || '').split('$');
    if (parts.length !== 6 || parts[0] !== 'scrypt') return false;
    const [, n, r, p, saltB64, hashB64] = parts;
    const expected = Buffer.from(hashB64, 'base64');
    if (!expected.length) return false;
    const derived = await scrypt(
      String(password),
      Buffer.from(saltB64, 'base64'),
      expected.length,
      { N: Number(n), r: Number(r), p: Number(p) }
    );
    return (
      derived.length === expected.length &&
      crypto.timingSafeEqual(derived, expected)
    );
  } catch {
    return false;
  }
}

// Opaque bearer token, shown to the client once at register/login.
function newToken() {
  return crypto.randomBytes(32).toString('base64url');
}

function hashToken(token) {
  return crypto.createHash('sha256').update(String(token)).digest('hex');
}

module.exports = {
  DEFAULT_FOUNDER_EMAIL,
  founderEmail,
  isFounderEmail,
  roleForEmail,
  isFounderUser,
  hashPassword,
  verifyPassword,
  newToken,
  hashToken,
  SESSION_TTL_MS,
  RESET_TTL_MS,
};
