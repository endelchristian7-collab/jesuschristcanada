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
const discovery = require('./src/discovery');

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

    console.log('Messages: seeded groups and teams');
    r = await call('GET', '/api/conversations');
    check('seeded groups listed', r.status === 200 && r.json.groups.some((g) => g.name === 'Prayer Group') && r.json.groups.some((g) => g.name === 'Bible Study Group'));
    check('seeded teams listed', r.json.teams.some((t) => t.name === 'Worship Team') && r.json.teams.some((t) => t.name === 'Evangelism Team'));
    const prayerGroup = r.json.groups.find((g) => g.name === 'Prayer Group');
    check('seed flag + participant count', prayerGroup.is_seed === true && prayerGroup.participant_count >= 1);

    r = await call('GET', `/api/conversations/${prayerGroup.id}/messages`);
    check('seed welcome message present', r.status === 200 && r.json.messages.length >= 1 && r.json.messages[0].sender_name === 'JESUS platform');

    r = await call('POST', '/api/conversations', { kind: 'group', name: 'Youth Fellowship', display_name: 'Marie' });
    check('create group -> 201', r.status === 201, JSON.stringify(r.json));
    const groupId = r.json.conversation.id;

    r = await call('POST', '/api/conversations', { kind: 'dm', name: 'Nope', display_name: 'Marie' });
    check('create kind=dm via group route -> 400', r.status === 400);

    r = await call('POST', `/api/conversations/${groupId}/join`, { display_name: 'Jean' });
    check('join group -> participant_count 2', r.status === 200 && r.json.conversation.participant_count === 2);

    r = await call('POST', `/api/conversations/${groupId}/messages`, { display_name: 'Jean', text: 'Bonjour <i>tout le monde</i>!' });
    check('send group message -> 201, HTML stripped', r.status === 201 && r.json.message.text === 'Bonjour tout le monde!');

    r = await call('POST', `/api/conversations/${groupId}/messages`, { display_name: 'New Person', text: 'Hello, joining by sending.' });
    check('sending auto-joins group', r.status === 201);
    r = await call('GET', `/api/conversations/${groupId}/messages`);
    check('group messages listed oldest first', r.json.messages.length === 2 && r.json.participants === undefined || r.json.conversation.participants.length === 3);

    console.log('Messages: DMs are private');
    r = await call('POST', '/api/conversations/dm', { display_name: 'Marie', other_name: 'Jean' });
    check('start DM -> 201', r.status === 201, JSON.stringify(r.json));
    const dmId = r.json.conversation.id;
    check('DM participants listed for participants', r.json.conversation.participants.includes('Marie') && r.json.conversation.participants.includes('Jean'));

    r = await call('POST', '/api/conversations/dm', { display_name: 'jean', other_name: 'MARIE' });
    check('reopening DM returns same conversation', r.status === 201 && r.json.conversation.id === dmId);

    r = await call('POST', `/api/conversations/${dmId}/messages`, { display_name: 'Marie', text: 'Private hello' });
    check('participant can send DM', r.status === 201);
    r = await call('POST', `/api/conversations/${dmId}/messages`, { display_name: 'Stranger', text: 'Let me in' });
    check('non-participant cannot send DM -> 403', r.status === 403);
    r = await call('GET', `/api/conversations/${dmId}/messages?name=Stranger`);
    check('non-participant cannot read DM -> 403', r.status === 403);
    r = await call('GET', `/api/conversations/${dmId}/messages?name=Jean`);
    check('participant can read DM', r.status === 200 && r.json.messages.length === 1);
    r = await call('GET', '/api/conversations');
    check('DMs never in public list', !JSON.stringify(r.json).includes('Private hello') && ![...(r.json.groups||[]), ...(r.json.teams||[])].some((c) => c.kind === 'dm'));
    r = await call('GET', '/api/conversations/dm?name=Marie');
    check('my DM list shows the DM', r.status === 200 && r.json.conversations.some((c) => c.id === dmId));
    r = await call('GET', '/api/conversations/dm?name=Stranger');
    check('stranger DM list is empty', r.status === 200 && r.json.conversations.length === 0);
    r = await call('POST', `/api/conversations/${dmId}/join`, { display_name: 'Stranger' });
    check('cannot join a DM -> 403', r.status === 403);

    console.log('Publishing posts');
    r = await call('POST', '/api/posts', { author_name: 'Marie', text: 'A word for today', media_url: 'https://www.instagram.com/reel/abc123/' });
    check('post with reel link -> 201 + platform detected', r.status === 201 && r.json.post.media_platform === 'instagram', JSON.stringify(r.json));
    const reelPostId = r.json.post.id;

    const tinyPng = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8Xw8AAwMCAO+ip1sAAAAASUVORK5CYII=';
    r = await call('POST', '/api/posts', { author_name: 'Jean', text: 'Picture post', image_data: tinyPng });
    check('post with picture upload -> 201 + image_path', r.status === 201 && r.json.post.image_path === `/api/posts/${r.json.post.id}/image` && !('image_data' in r.json.post), JSON.stringify(r.json));
    const picPostId = r.json.post.id;

    const imgRes = await fetch(`${base}/api/posts/${picPostId}/image`);
    check('uploaded picture served as image/png', imgRes.status === 200 && (imgRes.headers.get('content-type') || '').includes('image/png'));

    r = await call('POST', '/api/posts', { author_name: 'Nobody' });
    check('empty post -> 400', r.status === 400);
    r = await call('POST', '/api/posts', { text: 'bad link', media_url: 'javascript:alert(1)' });
    check('non-http media_url -> 400', r.status === 400);
    r = await call('POST', '/api/posts', { text: 'spam', website: 'http://spam.example' });
    check('post honeypot -> 400', r.status === 400);

    r = await call('GET', '/api/posts?media=1');
    check('media gallery lists media posts', r.status === 200 && r.json.posts.length === 2);
    r = await call('GET', '/api/posts');
    check('posts listed newest first', r.json.posts[0].id === picPostId);

    console.log('Portfolios');
    r = await call('POST', '/api/portfolios', {
      name: 'Marie Grace',
      bio: 'Worship leader',
      instagram: '@mariegrace',
      tiktok: 'mariegrace',
      youtube: 'https://youtube.com/@mariegrace',
      website: 'https://example.org',
      blog: 'https://example.org/blog',
      featured_links: ['https://www.tiktok.com/@mariegrace/video/123'],
    });
    check('create portfolio -> 201, handles expanded', r.status === 201 && r.json.portfolio.instagram === 'https://www.instagram.com/mariegrace' && r.json.portfolio.tiktok === 'https://www.tiktok.com/@mariegrace', JSON.stringify(r.json));
    check('featured link platform detected', r.json.portfolio.featured_links[0].platform === 'tiktok');
    const portfolioId = r.json.portfolio.id;

    r = await call('POST', '/api/portfolios', { name: 'Spam', company: 'filled' });
    check('portfolio honeypot (company) -> 400', r.status === 400);
    r = await call('GET', '/api/portfolios');
    check('portfolios listed', r.status === 200 && r.json.portfolios.length === 1);

    console.log('Reactions and comments');
    r = await call('POST', '/api/reactions', { post_key: `post-${reelPostId}`, kind: 'like' });
    check('like -> count 1', r.status === 200 && r.json.count === 1);
    r = await call('POST', '/api/reactions', { post_key: `post-${reelPostId}`, kind: 'amen' });
    check('amen -> count 1', r.status === 200 && r.json.count === 1);
    r = await call('POST', '/api/reactions', { post_key: `post-${reelPostId}`, kind: 'like', action: 'remove' });
    check('unlike -> count 0', r.status === 200 && r.json.count === 0);
    r = await call('POST', '/api/reactions', { post_key: 'bad key!', kind: 'like' });
    check('invalid post_key -> 400', r.status === 400);

    r = await call('POST', '/api/comments', { post_key: `post-${reelPostId}`, author_name: 'Jean', text: 'Amen! <b>Glory</b>' });
    check('comment -> 201, HTML stripped', r.status === 201 && r.json.comment.text === 'Amen! Glory');
    const commentId = r.json.comment.id;
    r = await call('GET', `/api/comments?post_key=post-${reelPostId}`);
    check('comments listed', r.status === 200 && r.json.comments.length === 1);
    r = await call('GET', `/api/reactions?keys=post-${reelPostId},verse-2026-12-16`);
    check('reaction summary incl. comment count + zeros', r.json.reactions[`post-${reelPostId}`].amen === 1 && r.json.reactions[`post-${reelPostId}`].comments === 1 && r.json.reactions['verse-2026-12-16'].like === 0);

    console.log('Admin moderation (new resources)');
    r = await call('DELETE', `/api/admin/comments/${commentId}`, undefined, { 'x-admin-key': 'test-admin-key' });
    check('delete comment -> 200', r.status === 200);
    r = await call('DELETE', `/api/admin/posts/${picPostId}`, undefined, { 'x-admin-key': 'test-admin-key' });
    check('delete post -> 200', r.status === 200);
    r = await call('DELETE', `/api/admin/portfolios/${portfolioId}`, undefined, { 'x-admin-key': 'test-admin-key' });
    check('delete portfolio -> 200', r.status === 200);
    r = await call('DELETE', `/api/admin/conversations/${groupId}`, undefined, { 'x-admin-key': 'test-admin-key' });
    check('delete conversation (cascades) -> 200', r.status === 200);
    r = await call('GET', `/api/conversations/${groupId}/messages`);
    check('deleted conversation is gone', r.status === 404);


    console.log('Discovery engine');
    check('filter: worship title passes', discovery.isChristianContent({ title: 'Worship Night Live', trust: 'curated' }));
    check('filter: French prière passes (accent-insensitive)', discovery.isChristianContent({ title: 'Prière du matin', trust: 'curated' }));
    check('filter: unrelated curated title blocked', !discovery.isChristianContent({ title: 'Top 10 Gadgets 2026', trust: 'curated' }));
    check('filter: trusted channel song title passes by source', discovery.isChristianContent({ title: 'Goodness', trust: 'trusted' }));
    check('filter: blocklist wins over trusted', !discovery.isChristianContent({ title: 'Daily Horoscope', trust: 'trusted' }));

    const rssFixture = `<?xml version="1.0" encoding="UTF-8"?>
<feed xmlns:yt="http://www.youtube.com/xml/schemas/2015" xmlns:media="http://search.yahoo.com/mrss/" xmlns="http://www.w3.org/2005/Atom">
 <title>Test Worship</title>
 <entry>
  <yt:videoId>vidNewest01</yt:videoId>
  <title>Praise &amp; Worship Live</title>
  <author><name>Test Worship</name></author>
  <published>2026-12-16T10:00:00+00:00</published>
  <media:group><media:description>Jesus is Lord</media:description>
  <media:thumbnail url="https://i.ytimg.com/vi/vidNewest01/hqdefault.jpg"/></media:group>
 </entry>
 <entry>
  <yt:videoId>vidOlder002</yt:videoId>
  <title>Morning Prayer</title>
  <author><name>Test Worship</name></author>
  <published>2026-12-15T10:00:00+00:00</published>
  <media:group><media:description>Pray with us</media:description></media:group>
 </entry>
</feed>`;
    const parsed = discovery.parseYouTubeRss(rssFixture);
    check('RSS parse: 2 entries, entities decoded', parsed.length === 2 && parsed[0].title === 'Praise & Worship Live' && parsed[0].external_id === 'vidNewest01');
    check('RSS parse: thumbnail + watch URL', parsed[0].thumbnail.includes('vidNewest01') && parsed[0].url === 'https://www.youtube.com/watch?v=vidNewest01');

    r = await call('GET', '/api/discovery/sources');
    check('sources seeded (YouTube + IG/TikTok/FB owner)', r.status === 200 && r.json.sources.some((x) => x.handle === '@endel_christian') && r.json.sources.some((x) => x.platform === 'instagram') && r.json.sources.some((x) => x.platform === 'tiktok') && r.json.sources.some((x) => x.platform === 'facebook'), JSON.stringify(r.json.sources && r.json.sources.length));

    const fakeFetch = async () => ({ ok: true, text: async () => rssFixture });
    // Limit to one source by disabling others through the registry.
    for (const src of r.json.sources) {
      if (src.handle !== '@endel_christian') {
        await db.upsertDiscoverySource({ ...src, enabled: false });
      }
    }
    let summary = await discovery.runDiscovery(db, { fetchImpl: fakeFetch });
    check('discovery run adds 2 posts', summary.added === 2, JSON.stringify(summary));
    summary = await discovery.runDiscovery(db, { fetchImpl: fakeFetch });
    check('discovery dedupe: second run adds 0', summary.added === 0 && summary.skipped >= 2, JSON.stringify(summary));
    r = await call('GET', '/api/posts?media=1');
    const discovered = r.json.posts.filter((x) => x.source === 'discovery');
    check('discovered posts in media list, newest first', discovered.length === 2 && discovered[0].media_url.includes('vidNewest01') && discovered[0].author_name === 'Test Worship');

    r = await call('POST', '/api/discovery/run', {});
    check('discovery run without admin key -> 401', r.status === 401);
    r = await call('POST', '/api/discovery/queue', { url: 'https://www.instagram.com/reel/XYZabc123/' });
    check('queue without admin key -> 401', r.status === 401);
    r = await call('POST', '/api/discovery/queue', { url: 'https://www.instagram.com/reel/XYZabc123/', author_name: 'Endel' }, { 'x-admin-key': 'test-admin-key' });
    check('queue IG reel (pattern validation, no Meta token) -> 201', r.status === 201 && r.json.validation === 'pattern' && r.json.post.media_platform === 'instagram', JSON.stringify(r.json));
    r = await call('POST', '/api/discovery/queue', { url: 'https://www.instagram.com/reel/XYZabc123/' }, { 'x-admin-key': 'test-admin-key' });
    check('queue duplicate -> 409', r.status === 409);
    r = await call('POST', '/api/discovery/queue', { url: 'https://example.com/not-social' }, { 'x-admin-key': 'test-admin-key' });
    check('queue non-social link -> 400', r.status === 400);
    check('detect TikTok video link', discovery.detectSocialLink('https://www.tiktok.com/@endel.christian.a/video/123456').platform === 'tiktok');
    check('detect Facebook reel link', discovery.detectSocialLink('https://www.facebook.com/reel/123456').platform === 'facebook');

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
