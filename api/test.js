'use strict';

/**
 * Smoke test: boots the API on an ephemeral port with a throwaway SQLite
 * database and exercises every endpoint. Run with `npm test`.
 * Exits non-zero if any check fails.
 */

process.env.SQLITE_PATH = ':memory:';
process.env.ADMIN_KEY = 'test-admin-key';
delete process.env.DATABASE_URL;
delete process.env.STRIPE_SECRET_KEY;
delete process.env.STRIPE_WEBHOOK_SECRET;

const { createDb } = require('./src/db');
const { createApp } = require('./src/app');

let failures = 0;
function check(label, condition, extra) {
  if (condition) {
    console.log(`  PASS  ${label}`);
  } else {
    failures += 1;
    console.log(`  FAIL  ${label}${extra ? ` — ${extra}` : ''}`);
  }
}

async function main() {
  const db = createDb();
  await db.init();
  const app = createApp(db);
  const server = app.listen(0);
  const base = `http://127.0.0.1:${server.address().port}`;

  const call = async (method, path, body, headers = {}) => {
    const res = await fetch(base + path, {
      method,
      headers: { 'Content-Type': 'application/json', ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    let json = null;
    try {
      json = await res.json();
    } catch {
      /* non-JSON response */
    }
    return { status: res.status, json, headers: res.headers };
  };

  try {
    console.log('Health');
    let r = await call('GET', '/health');
    check('GET /health -> 200 {ok:true}', r.status === 200 && r.json.ok === true);
    check('security header present', r.headers.get('x-content-type-options') === 'nosniff');

    console.log('Community wall');
    r = await call('POST', '/api/community', { name: 'Marie', message: 'God is good! <b>Amen</b>' });
    check('POST /api/community -> 201', r.status === 201, JSON.stringify(r.json));
    check('HTML stripped from message', r.json.post.message === 'God is good! Amen');
    const postId = r.json.post.id;

    r = await call('POST', '/api/community', { message: '' });
    check('empty message -> 400', r.status === 400);

    r = await call('POST', '/api/community', { message: 'spam', website: 'http://spam.example' });
    check('honeypot filled -> 400', r.status === 400);

    r = await call('GET', '/api/community');
    check('GET /api/community lists the post', r.status === 200 && r.json.posts.length === 1);

    r = await call('POST', `/api/community/${postId}/amen`);
    check('POST amen -> count 1', r.status === 200 && r.json.amen_count === 1);
    r = await call('POST', '/api/community/99999/amen');
    check('amen on missing post -> 404', r.status === 404);

    console.log('Prayer requests');
    r = await call('POST', '/api/prayers', { request: 'Please pray for my family.' });
    check('POST /api/prayers -> 201 (name optional)', r.status === 201 && r.json.prayer.name === null);
    const prayerId = r.json.prayer.id;

    r = await call('GET', '/api/prayers');
    check('GET /api/prayers lists the request', r.status === 200 && r.json.prayers.length === 1);

    r = await call('POST', `/api/prayers/${prayerId}/praying`);
    check('POST praying -> count 1', r.status === 200 && r.json.praying_count === 1);

    console.log('Church directory');
    r = await call('POST', '/api/churches', {
      name: 'Église de la Grâce',
      city: 'Joliette',
      province: 'QC',
      country: 'Canada',
      service_times: 'Sundays 10:00 AM',
      contact_email: 'hello@example.org',
      website: 'https://example.org',
    });
    check('POST /api/churches -> 201', r.status === 201, JSON.stringify(r.json));
    const churchId = r.json.church.id;

    r = await call('POST', '/api/churches', { name: 'No City Church' });
    check('church without city -> 400', r.status === 400);

    r = await call('GET', '/api/churches');
    check('GET /api/churches lists the church', r.status === 200 && r.json.churches.length === 1);

    console.log('Donations (Stripe not configured)');
    r = await call('POST', '/api/donations/checkout', { tier: 'gold' });
    check('checkout without Stripe keys -> 503', r.status === 503, JSON.stringify(r.json));
    r = await call('POST', '/api/donations/webhook', { type: 'checkout.session.completed' });
    check('webhook without Stripe keys -> 503', r.status === 503);

    console.log('Admin moderation');
    r = await call('DELETE', `/api/admin/community/${postId}`);
    check('delete without admin key -> 401', r.status === 401);
    r = await call('DELETE', `/api/admin/community/${postId}`, undefined, {
      'x-admin-key': 'wrong-key',
    });
    check('delete with wrong admin key -> 401', r.status === 401);
    r = await call('DELETE', `/api/admin/community/${postId}`, undefined, {
      'x-admin-key': 'test-admin-key',
    });
    check('delete with admin key -> 200', r.status === 200 && r.json.ok === true);
    r = await call('GET', '/api/community');
    check('post is gone after delete', r.json.posts.length === 0);
    r = await call('DELETE', `/api/admin/churches/${churchId}`, undefined, {
      'x-admin-key': 'test-admin-key',
    });
    check('delete church -> 200', r.status === 200);

    console.log('CORS');
    const corsRes = await fetch(base + '/api/community', {
      headers: { Origin: 'https://jesuschristcanada.com' },
    });
    check(
      'allowed origin gets CORS header',
      corsRes.headers.get('access-control-allow-origin') === 'https://jesuschristcanada.com'
    );
    const evilRes = await fetch(base + '/api/community', {
      headers: { Origin: 'https://evil.example' },
    });
    check('unknown origin gets no CORS header', evilRes.headers.get('access-control-allow-origin') === null);

    r = await call('GET', '/api/nope');
    check('unknown route -> 404 JSON', r.status === 404 && typeof r.json.error === 'string');
  } finally {
    server.close();
  }

  console.log(failures === 0 ? '\nAll smoke tests passed.' : `\n${failures} check(s) FAILED.`);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
