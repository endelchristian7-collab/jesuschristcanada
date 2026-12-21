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
delete process.env.RESEND_API_KEY;
delete process.env.SMTP_HOST;
delete process.env.EMAIL_FROM;
delete process.env.MAIL_FROM;

const { createDb } = require('./src/db');
const { createApp } = require('./src/app');
const discovery = require('./src/discovery');
const books = require('./src/books');
const assistant = require('./src/assistant');
const mailer = require('./src/mailer');
const crypto = require('crypto');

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
  // Assistant YouTube RSS is faked: one edifying video, one blocked
  // (violence), one irrelevant — cards must keep only the first.
  const assistantRss = `<?xml version="1.0" encoding="UTF-8"?>
<feed xmlns:yt="http://www.youtube.com/xml/schemas/2015" xmlns:media="http://search.yahoo.com/mrss/" xmlns="http://www.w3.org/2005/Atom">
 <entry>
  <yt:videoId>vidHealing1</yt:videoId>
  <title>Praise and Worship Healing Night - Jesus Heals</title>
  <author><name>Test Worship</name></author>
  <published>2026-12-16T12:00:00+00:00</published>
  <media:group><media:description>Worship, prayer and healing in Jesus name</media:description>
  <media:thumbnail url="https://i.ytimg.com/vi/vidHealing1/hqdefault.jpg"/></media:group>
 </entry>
 <entry>
  <yt:videoId>vidBlocked2</yt:videoId>
  <title>Worship War Violence Explicit Special</title>
  <author><name>Test Worship</name></author>
  <published>2026-12-16T11:00:00+00:00</published>
  <media:group><media:description>Jesus worship</media:description></media:group>
 </entry>
 <entry>
  <yt:videoId>vidGadget01</yt:videoId>
  <title>Top 10 Gadgets 2026</title>
  <author><name>Test Worship</name></author>
  <published>2026-12-16T10:00:00+00:00</published>
  <media:group><media:description>Tech review</media:description></media:group>
 </entry>
</feed>`;
  const sentResetEmails = [];
  const app = createApp(db, {
    mailer: {
      isConfigured: () => true,
      sendPasswordResetEmail: async (msg) => { sentResetEmails.push(msg); return { provider: 'test' }; },
    },
    fetchImpl: async (url) => {
      const u = String(url);
      const json = (data) => ({ ok: true, json: async () => data, text: async () => JSON.stringify(data) });
      if (u.includes('wikipedia.org')) return json(['cooking', ['Cooking', 'War cooking show'], ['Preparing food with heat.', 'blocked'], ['https://en.wikipedia.org/wiki/Cooking', 'https://en.wikipedia.org/wiki/War']]);
      if (u.includes('api.duckduckgo.com')) return json({ Heading: 'Cooking', AbstractText: 'Cooking is preparing food.', AbstractURL: 'https://en.wikipedia.org/wiki/Cooking', AbstractSource: 'Wikipedia', RelatedTopics: [{ Text: 'Baking - cooking with dry heat', FirstURL: 'https://duckduckgo.com/Baking' }] });
      if (u.includes('duckduckgo.com/ac')) return json(['cook', ['cooking recipes', 'cooking war videos']]);
      if (u.includes('openlibrary.org')) return json({ docs: [{ title: 'The Joy of Cooking', author_name: ['Irma Rombauer'], first_publish_year: 1931, key: '/works/OL1W', cover_i: 123 }] });
      if (u.includes('bible-api.com')) return json({ reference: 'John 3:16', text: 'For God so loved the world...' });
      if (u.includes('youtube.com/oembed')) return json({ title: 'Worship Jesus Healing Prayer', author_name: 'Test Worship', thumbnail_url: 'https://i.ytimg.com/vi/test/hqdefault.jpg' });
      if (u.includes('open.spotify.com/oembed')) return json({ title: 'Praise Jesus Worship Song', thumbnail_url: 'https://i.scdn.co/image/test' });
      if (u.includes('tiktok.com/oembed')) return json({ title: 'Jesus encouragement', author_name: 'Test', thumbnail_url: 'https://example.com/t.jpg' });
      return { ok: true, text: async () => assistantRss };
    },
  });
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
    check('filter: trusted worship song title passes by source+category', discovery.isChristianContent({ title: 'Goodness', trust: 'trusted', category: 'worship' }));
    check('content rule: Holocaust trailer blocked despite Faith keyword', !discovery.isChristianContent({ title: "Jacob's Tears | Short Official Trailer | Holocaust, Faith & Antisemitism", trust: 'trusted', category: 'movies' }));
    check('content rule: violence blocked (FR guerre)', !discovery.isChristianContent({ title: 'La guerre et la foi en Dieu', trust: 'trusted', category: 'faith' }));
    check('content rule: politics blocked (ES elecciones)', !discovery.isChristianContent({ title: 'Elecciones y oración por el presidente', trust: 'trusted', category: 'faith' }));
    check('content rule: warm is not war (word boundary)', discovery.isChristianContent({ title: 'Warm Welcome: Hope and Love of God', trust: 'curated' }));
    check('content rule: positive signal required for trusted non-worship', !discovery.isChristianContent({ title: 'People Pleasers - Pt 1', trust: 'trusted', category: 'encouragement' }));
    check('content rule: hope/faith/love passes', discovery.isChristianContent({ title: 'Hope, Faith and the Love of God', trust: 'curated' }));
    check('content rule: sexual/explicit blocked', !discovery.isChristianContent({ title: 'Sexy Worship Night explicit', trust: 'trusted', category: 'worship' }) && !discovery.isChristianContent({ title: 'Contenu adulte érotique', trust: 'curated' }) && !discovery.isChristianContent({ title: 'Pornografia e fé', trust: 'curated' }));
    check('content rule: owner passes, blocklist still wins', discovery.isChristianContent({ title: 'My new video', trust: 'owner' }) && !discovery.isChristianContent({ title: 'War and violence', trust: 'owner' }));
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

    const worshipFixture = rssFixture
      .replaceAll('vidNewest01', 'vidWorship2').replace('2026-12-16T10:00:00', '2026-12-16T09:00:00')
      .replaceAll('vidOlder002', 'vidWorship3');
    const fakeFetch = async (url) => ({
      ok: true,
      text: async () => (String(url).includes('UC4q12NoPNySbVqwpw4iO5Vg') ? worshipFixture : rssFixture),
    });
    // Limit to two sources by disabling others through the registry
    // (media cap is 1 per source / 2 per run).
    for (const src of r.json.sources) {
      if (!['@endel_christian', '@hillsongworship'].includes(src.handle)) {
        await db.upsertDiscoverySource({ ...src, enabled: false });
      }
    }
    // Spotify rotation: each media run reserves 1 of cap 2 for the
    // next unposted pool item, so 1 video + 1 Spotify song/playlist.
    let summary = await discovery.runDiscovery(db, { fetchImpl: fakeFetch });
    check('discovery run adds 2 posts (cap 2 = 1 video + 1 Spotify)', summary.added === 2 && summary.youtube_added === 1 && summary.spotify_added === 1 && summary.spotify_items[0].title === 'WorshipNow' && summary.cap_total === 2 && summary.cap_per_source === 1, JSON.stringify(summary));
    summary = await discovery.runDiscovery(db, { fetchImpl: fakeFetch });
    check('discovery: next 10-min run adds next video + next Spotify', summary.added === 2 && summary.spotify_items[0].title === 'Praise and Worship', JSON.stringify(summary));
    summary = await discovery.runDiscovery(db, { fetchImpl: fakeFetch });
    check('discovery: third run rotates Spotify pool in order', summary.added === 2 && summary.spotify_items[0].title === 'This Is Elevation Worship', JSON.stringify(summary));
    summary = await discovery.runDiscovery(db, { fetchImpl: fakeFetch });
    check('discovery: fourth run shares last fixture video + Spotify', summary.added === 2 && summary.youtube_added === 1 && summary.spotify_added === 1, JSON.stringify(summary));
    // Standing content rule purge: seed a blocked discovery post +
    // a user post with the same words; purge removes only discovery.
    await db.createDiscoveryPost({ platform: 'youtube', external_id: 'vidBlocked1', url: 'https://www.youtube.com/watch?v=vidBlocked1', title: "Jacob's Tears | Short Official Trailer | Holocaust, Faith & Antisemitism", author_name: 'Vision Video', image_url: null, source_id: null, category: 'movies' });
    const userPost = await db.createPost({ author_name: 'Member', text: 'Praying about the Holocaust and war', image_url: null, image_data: null, media_url: null, media_platform: null, source: null, source_id: null, category: null });
    const purgeResult = await discovery.purgeBlockedDiscoveryPosts(db);
    check('content rule: purge removes blocked discovery post', purgeResult.purged === 1 && purgeResult.titles[0].includes('Holocaust'), JSON.stringify(purgeResult));
    const afterPurge = await db.listPosts(100);
    check('content rule: purge keeps user posts', afterPurge.some((x) => x.id === userPost.id));
    check('content rule: purged item dedupe row kept (never re-shared)', Boolean(await db.findDiscoveryItem('youtube', 'vidBlocked1')));
    await db.deleteResource('posts', userPost.id);
    const srcAfter = await db.listDiscoverySources();
    check('content rule: Vision Video source disabled', srcAfter.find((x) => x.handle === '@visionvideo').enabled === false);
    r = await call('GET', '/api/posts?media=1');
    const discovered = r.json.posts.filter((x) => x.source === 'discovery' && x.media_platform === 'youtube');
    check('discovered posts in media list (4 runs x 1 video)', discovered.length === 4 && discovered.some((x) => x.media_url.includes('vidNewest01') && x.author_name === 'Test Worship'), JSON.stringify(discovered.map((x) => x.media_url)));
    check('discovered worship post categorized worship', discovered.find((x) => x.media_url.includes('vidNewest01')).category === 'worship');
    const spotifySeeds = r.json.posts.filter((x) => x.media_platform === 'spotify');
    check('spotify pool rotating (4 shared, worship, deduped ids)', spotifySeeds.length === 4 && spotifySeeds.every((x) => x.category === 'worship') && new Set(spotifySeeds.map((x) => x.media_url)).size === 4, JSON.stringify(spotifySeeds.map((x) => x.text)));
    check('spotify pool: verified songs/playlists, unique type:id', discovery.SPOTIFY_POOL.length === 19 && discovery.SPOTIFY_POOL.some((x) => x.type === 'track' && x.title === 'The Blessing (Live)') && discovery.SPOTIFY_POOL.some((x) => x.type === 'track' && x.title === 'Holy Forever') && new Set(discovery.SPOTIFY_POOL.map((x) => `${x.type}:${x.id}`)).size === discovery.SPOTIFY_POOL.length && discovery.SPOTIFY_POOL.every((x) => /^[A-Za-z0-9]{22}$/.test(x.id) && !discovery.isBlockedContent({ title: x.title, author_name: x.author_name })));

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

    console.log('Discovery categories, cadence, Spotify/Amazon, books');
    check('cadence: media default 10 minutes', discovery.DEFAULT_MEDIA_INTERVAL_MINUTES === 10 && discovery.discoverySchedule({}).mediaMinutes === 10 && Math.abs(discovery.discoverySchedule({}).mediaHours - 1 / 6) < 1e-9);
    check('cadence: DISCOVERY_MEDIA_INTERVAL_MINUTES override wins over legacy hours', discovery.discoverySchedule({ DISCOVERY_MEDIA_INTERVAL_MINUTES: '5', DISCOVERY_MEDIA_INTERVAL_HOURS: '8', DISCOVERY_INTERVAL_HOURS: '6' }).mediaMinutes === 5);
    check('cadence: legacy hours still work when minutes unset/junk', discovery.discoverySchedule({ DISCOVERY_MEDIA_INTERVAL_HOURS: '8' }).mediaMinutes === 480 && discovery.discoverySchedule({ DISCOVERY_INTERVAL_HOURS: '4' }).mediaMinutes === 240 && discovery.discoverySchedule({ DISCOVERY_MEDIA_INTERVAL_MINUTES: 'junk', DISCOVERY_INTERVAL_HOURS: '4' }).mediaMinutes === 240 && discovery.discoverySchedule({ DISCOVERY_MEDIA_INTERVAL_MINUTES: 'junk' }).mediaMinutes === 10);
    check('cadence: feed 1h default + env override', discovery.discoverySchedule({}).feedHours === 1 && discovery.discoverySchedule({ DISCOVERY_FEED_INTERVAL_HOURS: '2' }).feedHours === 2 && discovery.discoverySchedule({ DISCOVERY_FEED_INTERVAL_HOURS: 'junk' }).feedHours === 1 && discovery.discoveryScheduleHours({}).feed === 1);
    check('cadence: feed cap 4, media cap 2 (1/source)', discovery.RUN_MODES.feed.capTotal === 4 && discovery.RUN_MODES.feed.capPerSource === 1 && discovery.RUN_MODES.media.capTotal === 2 && discovery.RUN_MODES.media.capPerSource === 1);
    {
      const fakeSources = [{ handle: '@endel_christian', trust: 'owner' },
        ...Array.from({ length: 24 }, (_, i) => ({ handle: `@src${i}`, trust: 'trusted' }))];
      const w0 = discovery.rotateSources(fakeSources, 0).map((x) => x.handle);
      const w1 = discovery.rotateSources(fakeSources, 1).map((x) => x.handle);
      const covered = new Set();
      for (let i = 0; i < 5; i += 1) discovery.rotateSources(fakeSources, i).forEach((x) => covered.add(x.handle));
      check('rotation: owner every run, window of 6, advances each bucket', w0.length === 6 && w0[0] === '@endel_christian' && w1[0] === '@endel_christian' && w0.join() !== w1.join() && discovery.rotateSources(fakeSources, 0).map((x) => x.handle).join() === w0.join());
      check('rotation: all sources covered within 5 runs (~50 min)', covered.size === 25, String(covered.size));
      const cands = [
        { entry: { published_at: '2026-12-16T12:00:00Z' }, category: 'worship' },
        { entry: { published_at: '2026-12-16T11:00:00Z' }, category: 'worship' },
        { entry: { published_at: '2026-12-16T10:00:00Z' }, category: 'movies' },
      ];
      const picked = discovery.selectCandidates(cands, 2);
      check('rotation: selection prefers category diversity', picked.length === 2 && picked[0].category === 'worship' && picked[1].category === 'movies');
    }
    {
      const slowFetch = async () => {
        await new Promise((resolve) => setTimeout(resolve, 60));
        return { ok: true, text: async () => '<feed></feed>' };
      };
      const [first, second] = await Promise.all([
        discovery.runDiscovery(db, { mode: 'media', fetchImpl: slowFetch }),
        discovery.runDiscovery(db, { mode: 'media', fetchImpl: slowFetch }),
      ]);
      check('runs never overlap: concurrent run refused', [first, second].filter((x) => x.already_running).length === 1, JSON.stringify([first.added, second.already_running]));
    }
    check('cadence: feed categories exclude long-form', !discovery.FEED_CATEGORIES.includes('movies') && !discovery.FEED_CATEGORIES.includes('podcast') && !discovery.FEED_CATEGORIES.includes('documentaries') && discovery.FEED_CATEGORIES.includes('worship'));
    {
      const delays = [];
      const modes = [];
      const sched = discovery.startDiscoveryScheduler(db, {
        env: {},
        run: async (mode) => { modes.push(mode); return { added: 0, skipped: 0, errors: [] }; },
        log: () => {}, logError: () => {},
        setTimeoutImpl: (fn, ms) => { delays.push(ms); return { unref() {} }; },
        setIntervalImpl: (fn, ms) => { delays.push(ms); return { unref() {} }; },
      });
      check('scheduler: startup media + feed 1h + media 10min timers', sched.feedHours === 1 && sched.mediaMinutes === 10 && delays[0] === 30000 && delays[1] === 3600000 && delays[2] === 600000, JSON.stringify(delays));
      await sched.tick('feed');
      check('scheduler: tick runs requested mode', modes[0] === 'feed');
    }
    {
      const feedFixture = rssFixture
        .replaceAll('vidNewest01', 'vidMovie001').replace('Praise &amp; Worship Live', 'Jesus Full Christian Movie')
        .replaceAll('vidOlder002', 'vidFeed0001').replace('Morning Prayer', 'Hope and Faith in Jesus');
      summary = await discovery.runDiscovery(db, { mode: 'feed', fetchImpl: async () => ({ ok: true, text: async () => feedFixture }) });
      check('feed run: inspiring post + 1 Spotify in cap 4, skips movie', summary.mode === 'feed' && summary.added === 2 && summary.youtube_added === 1 && summary.spotify_added === 1, JSON.stringify(summary));
      const feedPosts = await db.listPosts(100);
      check('feed run: movie not shared hourly, faith post shared', !feedPosts.some((x) => (x.media_url || '').includes('vidMovie001')) && feedPosts.some((x) => (x.media_url || '').includes('vidFeed0001')));
      summary = await discovery.runDiscovery(db, { mode: 'feed', fetchImpl: async () => ({ ok: true, text: async () => feedFixture }) });
      check('feed run: video dedupe, Spotify still rotates (no dup)', summary.added === 1 && summary.youtube_added === 0 && summary.spotify_added === 1, JSON.stringify(summary));
    }
    r = await call('GET', '/api/discovery/sources');
    check('sources response carries feed/media schedule', r.json.schedule && r.json.schedule.feed_hours === 1 && r.json.schedule.media_minutes === 10 && r.json.schedule.media_hours === 0.1667 && r.json.schedule.media_cap_total === 2, JSON.stringify(r.json.schedule));
    r = await call('POST', '/api/discovery/run', { mode: 'bogus' }, { 'x-admin-key': 'test-admin-key' });
    check('discovery run bad mode -> 400', r.status === 400);

    console.log('Founder admin edit/delete');
    r = await call('GET', '/api/admin/me');
    check('founder verify without key -> 401', r.status === 401);
    r = await call('GET', '/api/admin/me', undefined, { 'x-admin-key': 'wrong-key' });
    check('founder verify wrong key -> 401', r.status === 401);
    r = await call('GET', '/api/admin/me', undefined, { 'x-admin-key': 'test-admin-key' });
    check('founder verify with key -> 200 founder', r.status === 200 && r.json.founder === true);
    const founderPost = await db.createPost({ author_name: 'Member', text: 'Original words of faith', image_url: null, image_data: null, media_url: null, media_platform: null, source: null, source_id: null, category: 'faith' });
    r = await call('PATCH', `/api/admin/posts/${founderPost.id}`, { text: 'Edited by founder' });
    check('founder edit post without key -> 401', r.status === 401);
    r = await call('PATCH', `/api/admin/posts/${founderPost.id}`, { text: 'Hope and faith in Jesus', author_name: 'Endel', category: 'encouragement' }, { 'x-admin-key': 'test-admin-key' });
    check('founder edit post text/author/category -> 200', r.status === 200 && r.json.item.text === 'Hope and faith in Jesus' && r.json.item.author_name === 'Endel' && r.json.item.category === 'encouragement', JSON.stringify(r.json));
    r = await call('PATCH', `/api/admin/posts/${founderPost.id}`, { category: 'bogus' }, { 'x-admin-key': 'test-admin-key' });
    check('founder edit bad category -> 400', r.status === 400);
    r = await call('PATCH', `/api/admin/posts/${founderPost.id}`, { media_url: 'https://www.youtube.com/watch?v=abc123XYZ' }, { 'x-admin-key': 'test-admin-key' });
    check('founder edit media_url derives platform', r.status === 200 && r.json.item.media_platform === 'youtube');
    r = await call('PATCH', `/api/admin/posts/${founderPost.id}`, { text: 'War and violence explicit', media_url: 'https://www.youtube.com/watch?v=abc123XYZ' }, { 'x-admin-key': 'test-admin-key' });
    check('founder edit blocked content -> 422', r.status === 422);
    r = await call('PATCH', '/api/admin/posts/999999', { text: 'x' }, { 'x-admin-key': 'test-admin-key' });
    check('founder edit missing post -> 404', r.status === 404);
    r = await call('PATCH', `/api/admin/bogus/${founderPost.id}`, { text: 'x' }, { 'x-admin-key': 'test-admin-key' });
    check('founder edit unknown resource -> 400', r.status === 400);
    r = await call('PATCH', `/api/admin/posts/${founderPost.id}`, { id: 1, created_at: 'x' }, { 'x-admin-key': 'test-admin-key' });
    check('founder edit non-editable fields only -> 400', r.status === 400);
    const founderCommunity = await db.createCommunity({ name: 'A', message: 'hello' });
    r = await call('PATCH', `/api/admin/community/${founderCommunity.id}`, { message: 'God bless you' }, { 'x-admin-key': 'test-admin-key' });
    check('founder edit community -> 200', r.status === 200 && r.json.item.message === 'God bless you');
    const founderPrayer = await db.createPrayer({ name: 'B', request: 'pray' });
    r = await call('PUT', `/api/admin/prayers/${founderPrayer.id}`, { request: 'Pray for healing in Jesus name' }, { 'x-admin-key': 'test-admin-key' });
    check('founder edit prayer (PUT alias) -> 200', r.status === 200 && r.json.item.request.includes('healing'));
    r = await call('DELETE', `/api/admin/posts/${founderPost.id}`, undefined, { 'x-admin-key': 'test-admin-key' });
    check('founder delete post -> 200', r.status === 200 && r.json.ok === true);
    r = await call('DELETE', `/api/admin/community/${founderCommunity.id}`, undefined, { 'x-admin-key': 'test-admin-key' });
    check('founder delete community -> 200', r.status === 200);
    r = await call('DELETE', `/api/admin/prayers/${founderPrayer.id}`, undefined, { 'x-admin-key': 'test-admin-key' });
    check('founder delete prayer -> 200', r.status === 200);
    check('classify worship (FR louange)', discovery.classifyCategory({ title: 'Louange et adoration en direct' }) === 'worship');
    check('classify worship (ES alabanza)', discovery.classifyCategory({ title: 'Alabanza y adoración' }) === 'worship');
    check('classify prophetic (ES)', discovery.classifyCategory({ title: 'Palabra profética para ti' }) === 'prophetic');
    check('classify prophetic (EN word of the Lord)', discovery.classifyCategory({ title: 'A Word of the Lord for 2027' }) === 'prophetic');
    check('classify encouragement (PT)', discovery.classifyCategory({ title: 'Ânimo e esperança em Deus' }) === 'encouragement');
    check('classify encouragement (FR prière, accent-insensitive)', discovery.classifyCategory({ title: 'Priere du matin' }) === 'encouragement');
    check('classify faith (PT fé token, not substring)', discovery.classifyCategory({ title: 'A fé que move montanhas' }) === 'faith');
    check('classify faith default', discovery.classifyCategory({ title: 'Something untitled' }) === 'faith');
    check('classify worship-channel default', discovery.classifyCategory({ title: 'Goodness', defaultCategory: 'worship' }) === 'worship');
    check('classify podcast (ES episodio/entrevista)', discovery.classifyCategory({ title: 'Podcast episodio 12: entrevista' }) === 'podcast');
    check('classify movies (full Christian movie)', discovery.classifyCategory({ title: 'The Best Thing About Christmas | Full Christian Movie' }) === 'movies');
    check('classify movies (FR film complet)', discovery.classifyCategory({ title: 'Film chrétien complet' }) === 'movies');
    check('classify documentaries beats film', discovery.classifyCategory({ title: 'In Pursuit of Jesus | Christian Documentary Film' }) === 'documentaries');
    check('classify documentaries (PT)', discovery.classifyCategory({ title: 'Documentário cristão' }) === 'documentaries');

    r = await call('GET', '/api/discovery/sources');
    const byHandle = Object.fromEntries(r.json.sources.map((x) => [x.handle, x]));
    check('new encouragement/faith/prophetic sources seeded', byHandle['@joycemeyer'].category === 'encouragement' && byHandle['@JoelOsteen'].category === 'encouragement' && byHandle['@bibleproject'].category === 'faith' && byHandle['@SidRoth'].category === 'prophetic');
    check('movie/documentary/podcast sources seeded', byHandle['@visionvideo'].category === 'movies' && byHandle['@EncourageTV'].category === 'movies' && byHandle['@answersingenesis'].category === 'documentaries' && byHandle['@TheBibleRecap'].category === 'podcast');

    r = await call('GET', '/api/posts?category=worship');
    check('posts ?category=worship filters', r.status === 200 && r.json.posts.length >= 1 && r.json.posts.every((x) => x.category === 'worship'));
    r = await call('GET', '/api/posts?category=podcast');
    check('posts ?category=podcast includes Spotify podcast seed', r.status === 200 && r.json.posts.some((x) => x.media_platform === 'spotify'));
    r = await call('GET', '/api/posts?category=nope');
    check('posts ?category=invalid -> 400', r.status === 400);
    check('library expansion sources seeded', byHandle['@philwickham'].category === 'worship' && byHandle['@passionmusic'].category === 'worship' && byHandle['@gatewayworship'].category === 'worship' && byHandle['@affirmfilms'].category === 'movies' && byHandle['@spokengospel'].category === 'faith' && byHandle['@ligonier'].category === 'faith');
    for (const section of ['books', 'music', 'documentaries', 'movies', 'videos', 'podcast', 'worship', 'faith', 'encouragement', 'prophetic']) {
      r = await call('GET', `/api/posts?category=${section}`);
      check(`posts ?category=${section} works (library section)`, r.status === 200 && Array.isArray(r.json.posts), String(r.status));
    }
    r = await call('GET', '/api/posts?category=music');
    check('alias music = worship + Spotify/Amazon Music', r.json.posts.length >= 1 && r.json.posts.every((x) => x.category === 'worship' || ['spotify', 'amazon-music'].includes(x.media_platform)) && r.json.posts.some((x) => x.media_platform === 'spotify'));
    r = await call('GET', '/api/posts?category=videos');
    check('alias videos includes YouTube posts', r.json.posts.some((x) => x.media_platform === 'youtube'));
    r = await call('GET', '/api/posts?category=movie');
    check('alias movie (singular) works', r.status === 200 && r.json.posts.every((x) => x.category === 'movies'));

    const spotifyLink = discovery.detectSocialLink('https://open.spotify.com/intl-fr/playlist/37i9dQZF1DWVYgpMbMPJMz?si=abc');
    check('detect Spotify playlist + embed URL', spotifyLink.platform === 'spotify' && spotifyLink.embed_url === 'https://open.spotify.com/embed/playlist/37i9dQZF1DWVYgpMbMPJMz' && spotifyLink.external_id === 'playlist:37i9dQZF1DWVYgpMbMPJMz');
    check('detect Spotify bad id -> null', discovery.detectSocialLink('https://open.spotify.com/playlist/short') === null);
    const fakeOembed = async () => ({ ok: true, json: async () => ({ title: 'WorshipNow', thumbnail_url: 'https://i.scdn.co/image/x' }) });
    const spotifyValidated = await discovery.validateSocialLink(spotifyLink, { fetchImpl: fakeOembed });
    check('Spotify oEmbed validation', spotifyValidated.ok && spotifyValidated.validation === 'oembed' && spotifyValidated.title === 'WorshipNow');
    const spotifyTrackLink = discovery.detectSocialLink('https://open.spotify.com/track/5O306r2a9Nl7rm5ZlaTqka');
    check('detect Spotify track + playable embed URL', spotifyTrackLink.embed_url === 'https://open.spotify.com/embed/track/5O306r2a9Nl7rm5ZlaTqka' && discovery.spotifyEmbedUrl(discovery.SPOTIFY_POOL.find((x) => x.type === 'track')) === spotifyTrackLink.embed_url);
    {
      // Exhaustion: share the rest of the pool, then rotation adds
      // nothing and never duplicates; Music keeps every item.
      const before = (await db.listPosts(500)).filter((x) => x.media_platform === 'spotify').length;
      const sharedRest = await discovery.rotateSpotifyPool(db, 100);
      const afterPosts = (await db.listPosts(500)).filter((x) => x.media_platform === 'spotify');
      check('spotify pool exhaustion: all shared once, no duplicates', before + sharedRest.length === discovery.SPOTIFY_POOL.length && afterPosts.length === discovery.SPOTIFY_POOL.length && new Set(afterPosts.map((x) => x.media_url)).size === discovery.SPOTIFY_POOL.length && afterPosts.some((x) => x.category === 'podcast') && afterPosts.filter((x) => x.category === 'worship').length === discovery.SPOTIFY_POOL.length - 1, JSON.stringify({ before, shared: sharedRest.length, after: afterPosts.length }));
      check('spotify pool exhausted: next is null, rotate adds 0', (await discovery.nextSpotifyPoolItem(db)) === null && (await discovery.rotateSpotifyPool(db, 1)).length === 0 && (await discovery.seedSpotifyItems(db)) === 0);
      summary = await discovery.runDiscovery(db, { mode: 'media', fetchImpl: async () => ({ ok: true, text: async () => '<feed></feed>' }) });
      check('spotify exhausted: media run honest, cap returns to videos', summary.spotify_added === 0 && summary.spotify_pool_exhausted === true && summary.added === 0, JSON.stringify(summary));
    }
    const amazonLink = discovery.detectSocialLink('https://music.amazon.ca/albums/B0ABC12345?ref=1');
    check('detect Amazon Music album link card', amazonLink.platform === 'amazon-music' && amazonLink.url === 'https://music.amazon.ca/albums/B0ABC12345' && amazonLink.embed_url === null);
    const amazonValidated = await discovery.validateSocialLink(amazonLink);
    check('Amazon Music pattern validation (no oEmbed)', amazonValidated.ok && amazonValidated.validation === 'pattern');
    r = await call('POST', '/api/discovery/queue', { url: 'https://music.amazon.com/albums/B0ABC12345', text: 'Worship album on Amazon Music', author_name: 'Test' }, { 'x-admin-key': 'test-admin-key' });
    check('queue Amazon Music -> 201 link card, categorized', r.status === 201 && r.json.post.media_platform === 'amazon-music' && r.json.category === 'worship' && r.json.validation === 'pattern', JSON.stringify(r.json));
    r = await call('POST', '/api/discovery/queue', { url: 'https://music.amazon.com/albums/B0ABC12345' }, { 'x-admin-key': 'test-admin-key' });
    check('queue Amazon duplicate -> 409', r.status === 409);

    // Backfill: a pre-category discovery post gets classified.
    const legacy = await db.createDiscoveryPost({ platform: 'youtube', external_id: 'legacyVid01', url: 'https://www.youtube.com/watch?v=legacyVid01', title: 'Prophetic Word for Canada', author_name: 'Legacy', image_url: null, source_id: null });
    check('legacy discovery post starts uncategorized', legacy.category === null || legacy.category === undefined);
    const backfilled = await discovery.backfillCategories(db);
    r = await call('GET', '/api/posts?category=prophetic');
    check('backfill categorizes legacy discovery posts', backfilled >= 1 && r.json.posts.some((x) => x.id === legacy.id && x.category === 'prophetic'));

    console.log('Books');
    r = await call('GET', '/api/books');
    check('books: Endel first, classics follow', r.status === 200 && r.json.books[0].author === 'Endel E Christian Achelus' && r.json.books[0].read_url === 'https://share.google/WkhPDD7YIzfEFUOED' && r.json.books.length >= 8, JSON.stringify(r.json.books && r.json.books.length));
    check('books: deduped ids + typographic covers', new Set(r.json.books.map((b) => b.id)).size === r.json.books.length && r.json.books.every((b) => b.cover && b.cover.title === b.title && b.cover.color && b.read_url.startsWith('https://')));
    check('books: rotation 10 minutes', r.json.rotation_minutes === 10 && Math.abs(r.json.rotation_hours - 1 / 6) < 1e-9, JSON.stringify(r.json.rotation_minutes));
    const bucketMs = 10 * 60 * 1000;
    const orderA = books.listBooks({ now: bucketMs * 1000 }).map((b) => b.id);
    const orderB = books.listBooks({ now: bucketMs * 1001 }).map((b) => b.id);
    check('books: rotation changes order, Endel stays first', orderA[0] === orderB[0] && orderA.join() !== orderB.join() && [...orderA].sort().join() === [...orderB].sort().join());
    check('books: same bucket same order', books.listBooks({ now: bucketMs * 1000 + 123 }).map((b) => b.id).join() === orderA.join());
    r = await call('GET', '/api/books?category=encouragement');
    check('books ?category filter', r.status === 200 && r.json.books.length >= 1 && r.json.books.every((b) => b.category === 'encouragement'));
    r = await call('GET', '/api/books?category=books');
    check('books ?category=books is whole shelf, Endel first', r.status === 200 && r.json.books.length >= 10 && r.json.books[0].author === 'Endel E Christian Achelus');
    r = await call('GET', '/api/books?category=music');
    check('books ?category=music alias = worship books', r.status === 200 && r.json.books.length >= 1 && r.json.books.every((b) => b.category === 'worship'));


    console.log('Search + guided assistant');
    // Fresh fixtures (earlier sections deleted some of theirs).
    await db.createPortfolio({ name: 'Searchable Singer', bio: 'Worship singer sharing hope', picture_url: null, picture_data: null, instagram: null, facebook: null, tiktok: null, youtube: null, website: null, blog: null, featured_links: [] });
    await db.createChurch({ name: 'Hope Church', city: 'Joliette', province: 'QC', country: 'Canada', address: null, service_times: 'Sundays 10:00 AM', contact_email: null, website: null });
    await db.createCommunity({ name: 'Ana', message: 'Thankful for worship and hope today' });
    await db.createDiscoveryPost({ platform: 'youtube', external_id: 'vidBlocked3', url: 'https://www.youtube.com/watch?v=vidBlocked3', title: 'Worship War Violence Explicit', author_name: 'Blocked Source', image_url: null, source_id: null, category: 'worship' });

    r = await call('GET', '/api/search?q=worship');
    check('search: found, grouped posts+books', r.status === 200 && r.json.blocked === false && r.json.results.posts.length >= 1 && r.json.total >= 1, JSON.stringify(r.json.total));
    check('search: result shape type/title/text/media_url/category/author/date', r.json.results.posts.every((x) => 'type' in x && 'title' in x && 'text' in x && 'media_url' in x && 'category' in x && 'author' in x && 'date' in x));
    check('search: blocked result filtered out', !JSON.stringify(r.json.results).toLowerCase().includes('vidblocked3') && !r.json.results.posts.some((x) => /violence|explicit/i.test(x.title || '')));
    check('search: note says blog/verses are frontend-local', /frontend/i.test(r.json.note || ''));
    r = await call('GET', '/api/search?q=Joliette');
    check('search: churches group matches city', r.json.results.churches.some((x) => x.title === 'Hope Church'));
    r = await call('GET', '/api/search?q=family');
    check('search: prayers group matches', r.json.results.prayers.length >= 1);
    r = await call('GET', '/api/search?q=Pilgrim');
    check('search: books catalog matches', r.json.results.books.some((x) => x.title.includes('Pilgrim')));
    r = await call('GET', '/api/search?q=Singer');
    check('search: portfolios group matches', r.json.results.portfolios.some((x) => x.title === 'Searchable Singer'));
    r = await call('GET', '/api/search?q=thankful');
    check('search: community group matches', r.json.results.community.length >= 1);
    r = await call('GET', '/api/search?q=war%20and%20violence');
    check('search: blocked query -> gentle refusal, no results', r.status === 200 && r.json.blocked === true && r.json.total === 0 && r.json.results.posts.length === 0 && /blocked/i.test(r.json.message) && r.json.suggestions.length >= 1, JSON.stringify(r.json));
    r = await call('GET', '/api/search?q=cooking%20recipes&language=en');
    check('search broad: general web results like Google', r.json.blocked === false && r.json.results.web.some((x) => x.title === 'Cooking') && r.json.instant && r.json.results.books.some((x) => x.title.includes('Joy of Cooking')), JSON.stringify(Object.keys(r.json.results)));
    check('search broad: blocked web result filtered, groups present', !JSON.stringify(r.json.results).includes('War cooking') && ['web','videos','music','books','verses','posts'].every((k) => Array.isArray(r.json.results[k])));
    check('search broad: suggestions returned, blocked filtered', r.json.suggestions.includes('cooking recipes') && !r.json.suggestions.some((x) => /war/.test(x)));
    r = await call('GET', '/api/search?q=casino%20horoscope');
    check('search broad: only sexual/political/violent blocked (casino/horoscope allowed)', r.json.blocked === false);
    r = await call('GET', '/api/search?q=president%20election');
    check('search broad: political query blocked', r.json.blocked === true && r.json.total === 0);
    r = await call('GET', '/api/search?q=pornography');
    check('search broad: sexual query blocked', r.json.blocked === true && r.json.total === 0);
    r = await call('GET', '/api/search?q=John%203%3A16');
    check('search broad: Bible reference verse result', r.json.results.verses.some((x) => /John 3:16/.test(x.title)));
    r = await call('GET', '/api/search/suggest?q=cook');
    check('search suggest endpoint', r.status === 200 && r.json.suggestions.includes('cooking recipes'));
    r = await call('GET', '/api/search');
    check('search: missing q -> 400', r.status === 400);
    r = await call('GET', `/api/search?q=${'x'.repeat(121)}`);
    check('search: overlong q -> 400', r.status === 400);

    check('assistant intent ES peace / PT healing', assistant.detectIntent('Necesito paz en mi corazon') === 'peace' && assistant.detectIntent('Preciso de cura e oracao') === 'healing');
    r = await call('POST', '/api/assistant', { question: 'I need healing and prayer, please' });
    check('assistant EN: healing intent + KJV verse present', r.status === 200 && r.json.blocked === false && r.json.intent === 'healing' && r.json.verses.length >= 1 && r.json.verse.reference === 'Jeremiah 17:14' && r.json.verse.version === 'KJV', JSON.stringify(r.json.intent));
    check('assistant EN: encouragement + prayer suggestion', /Jesus/.test(r.json.answer) && /Lord Jesus/.test(r.json.prayer_suggestion));
    check('assistant cards: verse + trusted YouTube video found', r.json.cards.some((c) => c.type === 'verse') && r.json.cards.some((c) => c.type === 'video' && c.media_url.includes('vidHealing1') && c.platform === 'youtube' && c.thumbnail), JSON.stringify(r.json.cards.map((c) => c.type)));
    check('assistant cards: blocked + irrelevant filtered', !r.json.cards.some((c) => /war|violence|explicit|gadget/i.test(c.title || '')) && !JSON.stringify(r.json.cards).includes('vidBlocked'));
    check('assistant honest: guided mode, not claimed AI', r.json.assistant.mode === 'guided');
    r = await call('POST', '/api/assistant', { question: 'Je cherche la guérison et la paix' });
    check('assistant FR: language detected, healing intent, French answer', r.status === 200 && r.json.language === 'fr' && r.json.intent === 'healing' && /Jésus/.test(r.json.answer) && r.json.verses.length >= 1, JSON.stringify({ lang: r.json.language, intent: r.json.intent }));
    r = await call('POST', '/api/assistant', { question: 'Show me worship songs', language: 'en' });
    check('assistant worship: spotify + book cards', r.json.intent === 'worship' && r.json.cards.some((c) => c.platform === 'spotify') && r.json.cards.some((c) => c.type === 'book'), JSON.stringify(r.json.cards.map((c) => `${c.type}/${c.platform}`)));
    r = await call('POST', '/api/assistant', { question: 'Show me war and violence videos' });
    check('assistant blocked query -> gentle refusal + suggestions, no cards/verses', r.status === 200 && r.json.blocked === true && r.json.cards.length === 0 && r.json.verses.length === 0 && r.json.suggestions.length >= 1 && /edif/i.test(r.json.message), JSON.stringify(r.json.blocked));
    r = await call('POST', '/api/assistant', { question: 'contenu sexuel explicite', language: 'fr' });
    check('assistant blocked FR sexual query -> refusal in French', r.json.blocked === true && /maison de foi/.test(r.json.message));
    r = await call('POST', '/api/assistant', { question: '' });
    check('assistant empty question -> 400', r.status === 400);
    r = await call('POST', '/api/assistant', { question: 'I need hope', language: 'de' });
    check('assistant unsupported language -> 400', r.status === 400);
    assistant._clearRssCache();
    const degraded = await assistant.answerQuestion(db, {
      question: 'I need comfort and hope',
      language: 'en',
      fetchImpl: async () => { throw new Error('network down'); },
    });
    check('assistant network failure degrades gracefully (verse still given)', degraded.blocked === false && degraded.verses.length >= 1 && degraded.cards.some((c) => c.type === 'verse'));

    console.log('Faith Chat topics + history');
    r = await call('POST', '/api/assistant', { question: 'Is Jesus God?' });
    check('faith chat: Jesus is God topic + John 1:1', r.status === 200 && r.json.topic === 'jesus_is_god' && r.json.verse.reference === 'John 1:1' && /Jesus is God/.test(r.json.answer) && r.json.verses.some((v) => v.reference === 'Colossians 2:9'), JSON.stringify(r.json.topic));
    check('faith chat: response shape answer/verse/prayer/cards/suggestions', typeof r.json.answer === 'string' && r.json.verse.text.length > 10 && typeof r.json.prayer === 'string' && Array.isArray(r.json.cards) && r.json.suggestions.length >= 1);
    r = await call('POST', '/api/assistant', { question: 'What is the Gospel?' });
    check('faith chat: Gospel topic + Romans 1:16 / John 14:6', r.json.topic === 'gospel' && r.json.verse.reference === 'Romans 1:16' && r.json.verses.some((v) => v.reference === 'John 14:6') && /Good News/.test(r.json.answer), JSON.stringify(r.json.topic));
    r = await call('POST', '/api/assistant', { question: 'Is the Bible true? Can I trust the Bible?' });
    check('faith chat: Bible truth topic + 2 Timothy 3:16', r.json.topic === 'bible_truth' && r.json.verse.reference === '2 Timothy 3:16' && r.json.verses.some((v) => v.reference === 'John 17:17'), JSON.stringify(r.json.topic));
    r = await call('POST', '/api/assistant', { question: 'Who is God? Does God exist?' });
    check('faith chat: God topic + Genesis 1:1', r.json.topic === 'god' && r.json.verse.reference === 'Genesis 1:1');
    r = await call('POST', '/api/assistant', { question: 'Why is there suffering? Why does God allow pain?' });
    check('faith chat: suffering handled gently + Psalm 34:18', r.json.topic === 'suffering' && r.json.verse.reference === 'Psalm 34:18' && /near|broken/.test(r.json.answer), JSON.stringify(r.json.topic));
    r = await call('POST', '/api/assistant', { question: 'Tell me about the Holy Spirit and heaven' });
    check('faith chat: Holy Spirit / heaven topic detected', ['holy_spirit', 'heaven'].includes(r.json.topic) && r.json.verses.length >= 1, JSON.stringify(r.json.topic));
    r = await call('POST', '/api/assistant', { question: 'What does Jesus say about war and politics?' });
    check('faith chat: blocked topic -> gentle redirect, no cards', r.json.blocked === true && r.json.cards.length === 0 && r.json.suggestions.length >= 1 && /edif/i.test(r.json.message));
    r = await call('POST', '/api/assistant', { question: 'Qui est Jésus ? Jésus est-il Dieu ?' });
    check('faith chat FR: Jesus is God topic, French answer', r.json.topic === 'jesus_is_god' && r.json.language === 'fr' && /Jésus est Dieu/.test(r.json.answer), JSON.stringify({ topic: r.json.topic, lang: r.json.language }));
    r = await call('POST', '/api/assistant', {
      question: 'Tell me more',
      history: [
        { role: 'user', text: 'What is the Gospel?' },
        { role: 'assistant', text: 'The Gospel is the Good News…' },
      ],
    });
    check('faith chat: follow-up inherits Gospel topic from history', r.json.topic === 'gospel' && /deeper/i.test(r.json.answer) && r.json.verses.length >= 1, JSON.stringify(r.json.topic));
    r = await call('POST', '/api/assistant', { question: 'What is the Gospel?', history: 'not-an-array' });
    check('faith chat: invalid history -> 400', r.status === 400);
    r = await call('POST', '/api/assistant', { question: 'What is the Gospel?', history: [{ role: 'system', text: 'x' }] });
    check('faith chat: invalid history role -> 400', r.status === 400);
    r = await call('POST', '/api/assistant', { question: 'Is Jesus God?', name: 'Faith Chat Tester' });
    check('faith chat: named exchange answered', r.status === 200 && r.json.topic === 'jesus_is_god');
    const storedChat = await db.listFaithChatMessages('faith chat tester');
    check('faith chat: named exchange stored privately (user+assistant)', storedChat.length === 2 && storedChat[0].role === 'user' && storedChat[1].role === 'assistant' && storedChat[0].topic === 'jesus_is_god', JSON.stringify(storedChat.length));
    r = await call('GET', '/api/search?q=Faith%20Chat%20Tester');
    check('faith chat: private history never in search', !JSON.stringify(r.json.results).includes('Faith Chat Tester'));
    r = await call('GET', '/api/faith-chat');
    check('faith chat: no public history route -> 404', r.status === 404);


    console.log('Login accounts: register / login / me');
    const authH = (token) => ({ Authorization: `Bearer ${token}` });
    r = await call('POST', '/api/auth/register', {
      email: 'Alice@Example.com', display_name: 'Alice Faith',
      password: 'correct horse battery',
    });
    check('register -> 201 {user, token}, email lowercased', r.status === 201 && r.json.user.email === 'alice@example.com' && r.json.user.display_name === 'Alice Faith' && typeof r.json.token === 'string' && r.json.token.length >= 32, JSON.stringify(r.json));
    check('register response never carries password hash', !JSON.stringify(r.json).includes('password_hash') && !JSON.stringify(r.json).includes('correct horse'));
    const aliceId = r.json.user.id;
    let aliceToken = r.json.token;
    const aliceRow = await db.getUserByEmail('alice@example.com');
    check('password stored as scrypt hash, never plaintext', aliceRow.password_hash.startsWith('scrypt$') && !aliceRow.password_hash.includes('correct horse'));
    r = await call('POST', '/api/auth/register', { email: 'alice@example.com', display_name: 'Someone Else', password: 'another password' });
    check('duplicate email -> 409', r.status === 409 && r.json.code === 'email_taken');
    r = await call('POST', '/api/auth/register', { email: 'other@example.com', display_name: 'alice faith', password: 'another password' });
    check('duplicate display name (case-insensitive) -> 409', r.status === 409 && r.json.code === 'display_name_taken');
    r = await call('POST', '/api/auth/register', { email: 'short@example.com', display_name: 'Short Pw', password: 'short' });
    check('short password -> 400', r.status === 400);
    r = await call('POST', '/api/auth/register', { email: 'not-an-email', display_name: 'Bad Email', password: 'long enough password' });
    check('invalid email -> 400', r.status === 400);
    r = await call('POST', '/api/auth/register', { email: 'x@example.com', display_name: 'X', password: 'long enough password' });
    check('display name under 2 chars -> 400', r.status === 400);
    r = await call('POST', '/api/auth/register', { email: 'fake@example.com', display_name: 'JESUS platform', password: 'long enough password' });
    check('reserved platform display name -> 400', r.status === 400 && r.json.code === 'display_name_reserved');

    r = await call('POST', '/api/auth/login', { email: 'alice@example.com', password: 'wrong password' });
    check('login wrong password -> generic 401', r.status === 401 && /incorrect/.test(r.json.error));
    r = await call('POST', '/api/auth/login', { email: 'nobody@example.com', password: 'wrong password' });
    check('login unknown email -> same generic 401', r.status === 401 && /incorrect/.test(r.json.error));
    r = await call('POST', '/api/auth/login', { email: 'ALICE@example.com', password: 'correct horse battery' });
    check('login -> 200 {user, token}', r.status === 200 && r.json.user.id === aliceId && typeof r.json.token === 'string');
    aliceToken = r.json.token;

    r = await call('GET', '/api/auth/me', undefined, authH(aliceToken));
    check('GET /me with token -> user + saved state slots', r.status === 200 && r.json.user.display_name === 'Alice Faith' && r.json.school_progress === null && r.json.reading_state === null);
    r = await call('GET', '/api/auth/me');
    check('GET /me without token -> 401', r.status === 401);
    r = await call('GET', '/api/auth/me', undefined, authH('not-a-real-token'));
    check('GET /me with bad token -> 401 invalid_token', r.status === 401 && r.json.code === 'invalid_token');
    r = await call('PATCH', '/api/auth/me', {
      school_progress: { lessons: { intro: true }, streak: 3 },
      reading_state: { book: 'John', chapter: 1, version: 'KJV' },
    }, authH(aliceToken));
    check('PATCH /me saves school + reading state', r.status === 200 && r.json.school_progress.streak === 3 && r.json.reading_state.book === 'John', JSON.stringify(r.json));
    r = await call('GET', '/api/auth/me', undefined, authH(aliceToken));
    check('saved state survives to next /me', r.json.user.school_progress.lessons.intro === true && r.json.user.reading_state.chapter === 1);
    r = await call('PATCH', '/api/auth/me', { school_progress: { blob: 'x'.repeat(17000) } }, authH(aliceToken));
    check('oversize saved state -> 400', r.status === 400);

    r = await call('POST', '/api/auth/register', { email: 'bob@example.com', display_name: 'Bob Hope', password: 'bob password 123' });
    check('register Bob -> 201', r.status === 201);
    const bobId = r.json.user.id;
    const bobToken = r.json.token;
    r = await call('PATCH', '/api/auth/me', { display_name: 'bob hope' }, authH(aliceToken));
    check('PATCH display_name to taken name -> 409', r.status === 409);

    console.log('Login accounts: identity attached to content');
    r = await call('POST', '/api/posts', { author_name: 'Spoofed Name', text: 'Alice testimony of faith' }, authH(aliceToken));
    check('authed post: author forced to account name + user_id', r.status === 201 && r.json.post.author_name === 'Alice Faith' && r.json.post.user_id === aliceId, JSON.stringify(r.json));
    const alicePostId = r.json.post.id;
    r = await call('POST', '/api/posts', { author_name: 'Alice Faith', text: 'Guest impersonation attempt' });
    check('guest posting under a registered name -> 403', r.status === 403 && r.json.code === 'account_name_requires_login');
    r = await call('POST', '/api/posts', { author_name: 'Guest Poster', text: 'Guest words of hope' });
    check('guest post still works, user_id null', r.status === 201 && r.json.post.user_id === null);
    r = await call('POST', '/api/comments', { post_key: `post-${alicePostId}`, author_name: 'Spoofed', text: 'Amen from Alice' }, authH(aliceToken));
    check('authed comment: author forced + user_id', r.status === 201 && r.json.comment.author_name === 'Alice Faith' && r.json.comment.user_id === aliceId);
    r = await call('POST', '/api/prayers', { name: 'Spoofed', request: 'Pray for Alice family' }, authH(aliceToken));
    check('authed prayer: name forced + user_id', r.status === 201 && r.json.prayer.name === 'Alice Faith' && r.json.prayer.user_id === aliceId);
    r = await call('POST', '/api/community', { name: 'Spoofed', message: 'Alice community word' }, authH(aliceToken));
    check('authed community post: name forced + user_id', r.status === 201 && r.json.post.name === 'Alice Faith' && r.json.post.user_id === aliceId);
    r = await call('POST', '/api/portfolios', { name: 'Spoofed Portfolio', bio: 'Alice portfolio' }, authH(aliceToken));
    check('authed portfolio: name forced + user_id', r.status === 201 && r.json.portfolio.name === 'Alice Faith' && r.json.portfolio.user_id === aliceId);

    r = await call('POST', '/api/reactions', { post_key: `post-${alicePostId}`, kind: 'like' }, authH(aliceToken));
    check('authed like -> count 1', r.status === 200 && r.json.count === 1 && r.json.user_reacted === true);
    r = await call('POST', '/api/reactions', { post_key: `post-${alicePostId}`, kind: 'like' }, authH(aliceToken));
    check('authed like again is idempotent (still 1)', r.status === 200 && r.json.count === 1);
    r = await call('POST', '/api/reactions', { post_key: `post-${alicePostId}`, kind: 'like' }, authH(bobToken));
    check('second account like -> count 2', r.status === 200 && r.json.count === 2);
    r = await call('POST', '/api/reactions', { post_key: `post-${alicePostId}`, kind: 'like', action: 'remove' }, authH(aliceToken));
    check('authed unlike -> count 1', r.status === 200 && r.json.count === 1);
    r = await call('POST', '/api/reactions', { post_key: `post-${alicePostId}`, kind: 'like', action: 'remove' }, authH(aliceToken));
    check('authed unlike again does not decrement', r.status === 200 && r.json.count === 1);
    r = await call('POST', '/api/reactions', { post_key: `post-${alicePostId}`, kind: 'like' }, authH(aliceToken));
    check('authed re-like -> count 2', r.status === 200 && r.json.count === 2);
    r = await call('GET', `/api/reactions?keys=post-${alicePostId}`, undefined, authH(aliceToken));
    check('reactions GET with token carries mine', r.json.reactions[`post-${alicePostId}`].mine.like === true && r.json.reactions[`post-${alicePostId}`].like === 2);
    r = await call('GET', `/api/reactions?keys=post-${alicePostId}`);
    check('reactions GET as guest has no mine', r.json.reactions[`post-${alicePostId}`].mine === undefined);

    r = await call('GET', '/api/auth/activity', undefined, authH(aliceToken));
    check('activity: my posts/comments/prayers/portfolio/reactions grouped', r.status === 200 && r.json.posts.some((x) => x.id === alicePostId) && r.json.comments.length >= 1 && r.json.prayers.length >= 1 && r.json.portfolio && r.json.portfolio.user_id === aliceId && r.json.reactions.some((x) => x.post_key === `post-${alicePostId}` && x.kind === 'like') && r.json.community_posts.length >= 1, JSON.stringify(Object.keys(r.json)));
    r = await call('GET', '/api/auth/activity', undefined, authH(bobToken));
    check('activity is private: Bob sees none of Alice posts', r.status === 200 && !r.json.posts.some((x) => x.id === alicePostId) && r.json.reactions.some((x) => x.kind === 'like'));
    r = await call('GET', '/api/auth/activity');
    check('activity without token -> 401', r.status === 401);

    console.log('Login accounts: account DMs are truly private');
    r = await call('POST', '/api/conversations/dm', { other_name: 'Bob Hope' }, authH(aliceToken));
    check('account DM start -> 201 account_dm + user ids', r.status === 201 && r.json.conversation.account_dm === true && r.json.conversation.participant_details.some((p) => p.user_id === aliceId) && r.json.conversation.participant_details.some((p) => p.user_id === bobId), JSON.stringify(r.json));
    const accountDmId = r.json.conversation.id;
    r = await call('POST', '/api/conversations/dm', { other_user_id: bobId }, authH(aliceToken));
    check('account DM reopen by other_user_id -> same conversation', r.status === 201 && r.json.conversation.id === accountDmId);
    r = await call('POST', `/api/conversations/${accountDmId}/messages`, { display_name: 'Spoofed Sender', text: 'Private account hello' }, authH(aliceToken));
    check('account DM send: sender forced + user_id', r.status === 201 && r.json.message.sender_name === 'Alice Faith' && r.json.message.user_id === aliceId);
    r = await call('GET', `/api/conversations/${accountDmId}/messages`, undefined, authH(bobToken));
    check('account DM: other participant reads with token', r.status === 200 && r.json.messages.some((m) => m.text === 'Private account hello'));
    r = await call('GET', `/api/conversations/${accountDmId}/messages?name=Alice%20Faith`);
    check('account DM: guest typing the display name cannot read -> 403', r.status === 403);
    r = await call('POST', `/api/conversations/${accountDmId}/messages`, { display_name: 'Alice Faith', text: 'Spoof attempt' });
    check('account DM: guest typing the display name cannot send -> 403', r.status === 403);
    r = await call('GET', '/api/conversations/dm?name=Alice%20Faith');
    check('account DM never listed by guest name', r.status === 200 && !r.json.conversations.some((c) => c.id === accountDmId));
    r = await call('GET', '/api/conversations/dm', undefined, authH(aliceToken));
    check('account DM listed for its account', r.status === 200 && r.json.conversations.some((c) => c.id === accountDmId && c.account_dm === true));
    r = await call('POST', '/api/auth/register', { email: 'carol@example.com', display_name: 'Carol Grace', password: 'carol password 1' });
    const carolId = r.json.user.id;
    let carolToken = r.json.token;
    r = await call('GET', `/api/conversations/${accountDmId}/messages`, undefined, authH(carolToken));
    check('account DM: a third account cannot read -> 403', r.status === 403);
    r = await call('POST', '/api/conversations/dm', { display_name: 'Alice Faith', other_name: 'Some Guest' });
    check('guest cannot start a DM under a registered name -> 403', r.status === 403 && r.json.code === 'account_name_requires_login');
    r = await call('POST', '/api/conversations/dm', { display_name: 'Guest One', other_name: 'Bob Hope' });
    check('guest cannot DM a registered account -> 403 login', r.status === 403 && r.json.code === 'recipient_requires_login');
    r = await call('POST', '/api/conversations/dm', { other_name: 'No Such Person' }, authH(aliceToken));
    check('account DM to unregistered name -> 404 other_not_registered', r.status === 404 && r.json.code === 'other_not_registered');
    r = await call('POST', '/api/conversations/dm', { other_name: 'Alice Faith' }, authH(aliceToken));
    check('account DM to self -> 400', r.status === 400);
    r = await call('POST', '/api/conversations/dm', { display_name: 'Guest One', other_name: 'Guest Two' });
    check('guest DM still works between guest names', r.status === 201 && r.json.conversation.account_dm === false);
    const guestDmId = r.json.conversation.id;
    r = await call('POST', `/api/conversations/${guestDmId}/messages`, { display_name: 'Guest One', text: 'Guest hello' });
    check('guest DM send still works', r.status === 201 && r.json.message.user_id === null);
    r = await call('GET', `/api/conversations/${guestDmId}/messages?name=Guest%20Two`);
    check('guest DM read by participant name still works', r.status === 200 && r.json.messages.length === 1);

    // Display-name change follows the account into conversations.
    r = await call('PATCH', '/api/auth/me', { display_name: 'Alice Faithful' }, authH(aliceToken));
    check('PATCH display_name -> 200', r.status === 200 && r.json.user.display_name === 'Alice Faithful');
    r = await call('GET', '/api/conversations/dm', undefined, authH(bobToken));
    check('renamed account shows new name in DM participants', r.json.conversations.find((c) => c.id === accountDmId).participants.includes('Alice Faithful'));
    r = await call('PATCH', '/api/auth/me', { display_name: 'Alice Faith' }, authH(aliceToken));
    check('PATCH display_name back -> 200', r.status === 200 && r.json.user.display_name === 'Alice Faith');

    // Groups join/send as the account.
    r = await call('POST', `/api/conversations/${prayerGroup.id}/join`, {}, authH(aliceToken));
    check('account joins group -> 200', r.status === 200);
    r = await call('POST', `/api/conversations/${prayerGroup.id}/messages`, { display_name: 'Spoofed', text: 'Alice in the Prayer Group' }, authH(aliceToken));
    check('account group message: sender forced + user_id', r.status === 201 && r.json.message.sender_name === 'Alice Faith' && r.json.message.user_id === aliceId);
    r = await call('GET', `/api/conversations/${prayerGroup.id}/messages`);
    check('group participant_details carry account user_id', r.json.conversation.participant_details.some((p) => p.user_id === aliceId && p.display_name === 'Alice Faith'));
    r = await call('POST', `/api/conversations/${prayerGroup.id}/join`, { display_name: 'Alice Faith' });
    check('guest joining group under registered name -> 403', r.status === 403);

    // Legacy guest DM (pre-account) keeps guest access; the account
    // with that display name also sees it in its DM list.
    r = await call('POST', '/api/conversations/dm', { display_name: 'Legacy Lou', other_name: 'Legacy Mae' });
    const legacyDmId = r.json.conversation.id;
    r = await call('POST', '/api/auth/register', { email: 'legacy@example.com', display_name: 'Legacy Lou', password: 'legacy password 1' });
    check('register a name with a legacy guest DM -> 201', r.status === 201);
    const legacyToken = r.json.token;
    r = await call('GET', '/api/conversations/dm', undefined, authH(legacyToken));
    check('legacy guest DM appears in account DM list', r.json.conversations.some((c) => c.id === legacyDmId && c.account_dm === false));
    r = await call('GET', `/api/conversations/${legacyDmId}/messages?name=Legacy%20Mae`);
    check('legacy guest DM keeps guest participant access', r.status === 200);

    console.log('Login accounts: password reset + founder tools');
    r = await call('POST', '/api/auth/register', { email: 'dave@example.com', display_name: 'Dave Reset', password: 'dave old password' });
    const daveId = r.json.user.id;
    const daveToken = r.json.token;
    r = await call('POST', '/api/auth/password-reset/request', { email: 'dave@example.com', language: 'fr' });
    check('reset request -> generic 200, no token returned, email configured', r.status === 200 && r.json.ok === true && !('token' in r.json) && r.json.email_sending_configured === true);
    check('reset email sent to the account email with #reset-password link', sentResetEmails.length === 1 && sentResetEmails[0].to === 'dave@example.com' && sentResetEmails[0].language === 'fr' && /^https:\/\/jesuschristcanada\.com\/#reset-password\?token=.+/.test(sentResetEmails[0].resetUrl));
    const emailedToken = decodeURIComponent(sentResetEmails[0].resetUrl.split('token=')[1]);
    const resetRow = await db.getLatestPasswordReset(daveId);
    check('reset request stored only the token hash, unused, 1h expiry', Boolean(resetRow) && resetRow.token_hash === crypto.createHash('sha256').update(emailedToken).digest('hex') && resetRow.token_hash !== emailedToken && !resetRow.used_at && new Date(resetRow.expires_at).getTime() > Date.now() && new Date(resetRow.expires_at).getTime() <= Date.now() + 61 * 60 * 1000);
    r = await call('POST', '/api/auth/password-reset/request', { email: 'ghost@example.com' });
    check('reset request for unknown email -> same generic 200, no email sent', r.status === 200 && r.json.ok === true && !('token' in r.json) && sentResetEmails.length === 1);
    check('mailer: unconfigured without provider env', mailer.isConfigured({}) === false && mailer.config({ SMTP_HOST: 'smtp.example.com' }) === null);
    check('mailer: Resend config + onboarding sender default', mailer.config({ RESEND_API_KEY: 're_test' }).provider === 'resend' && mailer.config({ RESEND_API_KEY: 're_test' }).from.includes('onboarding@resend.dev'));
    check('mailer: SMTP config, port 465 implies secure', mailer.config({ SMTP_HOST: 'smtp.example.com', SMTP_PORT: '465', EMAIL_FROM: 'JESUS <no-reply@jesuschristcanada.com>' }).secure === true);
    const frEmail = mailer.buildResetEmail({ displayName: 'Endel <b>', resetUrl: 'https://jesuschristcanada.com/#reset-password?token=abc', language: 'fr', expiresMinutes: 60 });
    check('mailer: French reset email, name escaped, link present', /Réinitialisez/.test(frEmail.subject) && frEmail.text.includes('#reset-password?token=abc') && frEmail.html.includes('Endel &lt;b&gt;'));
    let resendCall = null;
    await mailer.sendPasswordResetEmail(
      { to: 'endelchristian7@gmail.com', displayName: 'Endel', resetUrl: 'https://jesuschristcanada.com/#reset-password?token=xyz', language: 'en', expiresMinutes: 60 },
      { env: { RESEND_API_KEY: 're_test', EMAIL_FROM: 'JESUS <no-reply@jesuschristcanada.com>' },
        fetchImpl: async (url, init) => { resendCall = { url, init }; return { ok: true, text: async () => '{}' }; } }
    );
    check('mailer: Resend send posts to api.resend.com with from/to/subject', resendCall.url === 'https://api.resend.com/emails' && JSON.parse(resendCall.init.body).to[0] === 'endelchristian7@gmail.com' && JSON.parse(resendCall.init.body).from.includes('no-reply@jesuschristcanada.com'));
    r = await call('POST', '/api/auth/password-reset/confirm', { token: 'wrong-token', new_password: 'dave new password' });
    check('reset confirm with wrong token -> 400', r.status === 400);
    // Simulate the emailed link: seed a known token's hash in the DB
    // (the API itself never returns reset tokens).
    const knownResetToken = 'known-reset-token-for-test';
    await db.createPasswordResetRecord({
      token_hash: crypto.createHash('sha256').update(knownResetToken).digest('hex'),
      user_id: daveId,
      expires_at: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
    });
    r = await call('POST', '/api/auth/password-reset/confirm', { token: knownResetToken, new_password: 'dave new password' });
    check('reset confirm with DB-seeded token -> 200', r.status === 200 && r.json.ok === true);
    r = await call('GET', '/api/auth/me', undefined, authH(daveToken));
    check('reset revokes existing sessions', r.status === 401);
    r = await call('POST', '/api/auth/login', { email: 'dave@example.com', password: 'dave old password' });
    check('old password no longer works after reset', r.status === 401);
    r = await call('POST', '/api/auth/login', { email: 'dave@example.com', password: 'dave new password' });
    check('new password works after reset', r.status === 200);
    r = await call('POST', '/api/auth/password-reset/confirm', { token: knownResetToken, new_password: 'dave third password' });
    check('reset token cannot be reused -> 400', r.status === 400);
    const expiredToken = 'expired-reset-token-for-test';
    await db.createPasswordResetRecord({
      token_hash: crypto.createHash('sha256').update(expiredToken).digest('hex'),
      user_id: daveId,
      expires_at: new Date(Date.now() - 1000).toISOString(),
    });
    r = await call('POST', '/api/auth/password-reset/confirm', { token: expiredToken, new_password: 'dave third password' });
    check('expired reset token -> 400', r.status === 400);

    r = await call('GET', '/api/admin/users');
    check('admin user list without key -> 401', r.status === 401);
    r = await call('GET', '/api/admin/users', undefined, { 'x-admin-key': 'test-admin-key' });
    check('admin user list with key, no password hashes', r.status === 200 && r.json.users.some((u) => u.id === aliceId) && !JSON.stringify(r.json).includes('password_hash'));
    r = await call('POST', `/api/admin/users/${carolId}/reset-password`, { new_password: 'carol founder reset' });
    check('founder reset without key -> 401', r.status === 401);
    r = await call('POST', `/api/admin/users/${carolId}/reset-password`, { new_password: 'carol founder reset' }, { 'x-admin-key': 'test-admin-key' });
    check('founder reset with key -> 200', r.status === 200 && r.json.user.id === carolId);
    r = await call('GET', '/api/auth/me', undefined, authH(carolToken));
    check('founder reset revokes sessions', r.status === 401);
    r = await call('POST', '/api/auth/login', { email: 'carol@example.com', password: 'carol founder reset' });
    check('login with founder-reset password -> 200', r.status === 200);
    carolToken = r.json.token;
    r = await call('POST', '/api/admin/users/999999/reset-password', { new_password: 'whatever password' }, { 'x-admin-key': 'test-admin-key' });
    check('founder reset unknown user -> 404', r.status === 404);

    r = await call('POST', '/api/auth/register', { email: 'erin@example.com', display_name: 'Erin Delete', password: 'erin password 123' });
    const erinId = r.json.user.id;
    const erinToken = r.json.token;
    r = await call('DELETE', `/api/admin/users/${erinId}`, undefined, { 'x-admin-key': 'test-admin-key' });
    check('admin delete user -> 200', r.status === 200 && r.json.ok === true);
    r = await call('POST', '/api/auth/login', { email: 'erin@example.com', password: 'erin password 123' });
    check('deleted account cannot log in', r.status === 401);
    r = await call('GET', '/api/auth/me', undefined, authH(erinToken));
    check('deleted account session is revoked', r.status === 401);

    r = await call('POST', '/api/auth/logout', undefined, authH(aliceToken));
    check('logout -> 200', r.status === 200 && r.json.ok === true);
    r = await call('GET', '/api/auth/me', undefined, authH(aliceToken));
    check('logged-out token no longer works -> 401', r.status === 401);
    r = await call('POST', '/api/auth/login', { email: 'alice@example.com', password: 'correct horse battery' });
    check('login again after logout -> 200', r.status === 200);
    aliceToken = r.json.token;

    // Login rate limit: 10 attempts / 10 min / IP+email, then 429.
    const attemptStatuses = [];
    for (let i = 0; i < 10; i += 1) {
      const attempt = await call('POST', '/api/auth/login', { email: 'ratelimit@example.com', password: 'wrong password' });
      attemptStatuses.push(attempt.status);
    }
    check('first 10 login attempts answered 401', attemptStatuses.every((x) => x === 401), attemptStatuses.join(','));
    r = await call('POST', '/api/auth/login', { email: 'ratelimit@example.com', password: 'wrong password' });
    check('11th login attempt -> 429 rate limited', r.status === 429);


    console.log('Founder account power (role + session admin)');
    const authModule = require('./src/auth');
    check('founder email default is Endel email, case-insensitive',
      authModule.roleForEmail('ENDELCHRISTIAN7@Gmail.com') === 'founder' &&
      authModule.roleForEmail('someone@example.com') === 'user');
    process.env.FOUNDER_EMAIL = 'boss@example.com';
    check('FOUNDER_EMAIL env configures founder email',
      authModule.roleForEmail('Boss@Example.com') === 'founder' &&
      authModule.roleForEmail('endelchristian7@gmail.com') === 'user');
    delete process.env.FOUNDER_EMAIL;
    r = await call('POST', '/api/auth/register', {
      email: 'EndelChristian7@GMAIL.com', display_name: 'Endel Founder',
      password: 'founder password 123',
    });
    check('founder email register -> role founder + founder:true',
      r.status === 201 && r.json.user.role === 'founder' && r.json.user.founder === true,
      JSON.stringify(r.json));
    const founderToken = r.json.token;
    const founderId = r.json.user.id;
    const founderRow = await db.getUserByEmail('endelchristian7@gmail.com');
    check('founder role stored in DB', founderRow.role === 'founder');
    r = await call('GET', '/api/auth/me', undefined, authH(founderToken));
    check('/me carries founder role', r.status === 200 && r.json.user.role === 'founder' && r.json.user.founder === true);
    r = await call('GET', '/api/auth/me', undefined, authH(aliceToken));
    check('other account role user, founder:false',
      r.status === 200 && r.json.user.role === 'user' && r.json.user.founder === false);
    r = await call('GET', '/api/admin/me', undefined, authH(founderToken));
    check('admin/me with founder session (no key) -> founder via account',
      r.status === 200 && r.json.founder === true && r.json.via === 'account' && r.json.user.id === founderId,
      JSON.stringify(r.json));
    r = await call('GET', '/api/admin/me', undefined, authH(aliceToken));
    check('admin/me with non-founder session -> 403', r.status === 403 && r.json.code === 'founder_required');
    r = await call('GET', '/api/admin/me', undefined, { 'x-admin-key': 'test-admin-key' });
    check('admin/me with key still works (backup)', r.status === 200 && r.json.via === 'key');
    // Founder session edits + deletes a post, no key header.
    r = await call('POST', '/api/posts', { author_name: 'Guest Poster', text: 'Words to moderate' });
    const moderatePostId = r.json.post.id;
    r = await call('PATCH', `/api/admin/posts/${moderatePostId}`,
      { text: 'Edited by founder account' }, authH(aliceToken));
    check('non-founder session admin edit -> 403', r.status === 403);
    r = await call('PATCH', `/api/admin/posts/${moderatePostId}`,
      { text: 'Edited by founder account' }, authH(founderToken));
    check('founder session admin edit -> 200',
      r.status === 200 && r.json.item.text === 'Edited by founder account', JSON.stringify(r.json));
    r = await call('DELETE', `/api/admin/posts/${moderatePostId}`, undefined, authH(aliceToken));
    check('non-founder session admin delete -> 403', r.status === 403);
    r = await call('DELETE', `/api/admin/posts/${moderatePostId}`, undefined, authH(founderToken));
    check('founder session admin delete -> 200', r.status === 200 && r.json.ok === true);
    r = await call('GET', '/api/admin/users', undefined, authH(founderToken));
    check('founder session lists users with roles',
      r.status === 200 && r.json.users.some((u) => u.id === founderId && u.role === 'founder') &&
      !JSON.stringify(r.json).includes('password_hash'));
    // Legacy: founder account registered before roles (role user in
    // DB) is upgraded on login.
    await db.updateUser(founderId, { role: 'user' });
    r = await call('POST', '/api/auth/login', {
      email: 'endelchristian7@gmail.com', password: 'founder password 123',
    });
    check('legacy founder account upgraded on login',
      r.status === 200 && r.json.user.role === 'founder' && r.json.user.founder === true);
    const upgradedRow = await db.getUserByEmail('endelchristian7@gmail.com');
    check('legacy upgrade persisted in DB', upgradedRow.role === 'founder');

    console.log('Invites / referrals');
    r = await call('GET', '/api/invites/me');
    check('invites/me without login -> 401', r.status === 401);
    r = await call('GET', '/api/invites/me', undefined, authH(aliceToken));
    const aliceInvite = r.json;
    check('invites/me creates slug+suffix code + link + zero counts',
      r.status === 200 && /^alice-faith-[a-z2-9]{4}$/.test(aliceInvite.code) &&
      aliceInvite.link === `https://jesuschristcanada.com/?ref=${aliceInvite.code}` &&
      aliceInvite.clicks === 0 && aliceInvite.registrations === 0,
      JSON.stringify(r.json));
    check('invites/me exposes no email', !JSON.stringify(r.json).includes('@'));
    r = await call('GET', '/api/invites/me', undefined, authH(aliceToken));
    check('invites/me is create-or-get: same code again',
      r.status === 200 && r.json.code === aliceInvite.code);
    r = await call('GET', '/api/invites/me', undefined, authH(bobToken));
    const bobInvite = r.json;
    check('another account gets its own different code',
      r.status === 200 && /^bob-hope-[a-z2-9]{4}$/.test(bobInvite.code) &&
      bobInvite.code !== aliceInvite.code, JSON.stringify(r.json));
    r = await call('POST', '/api/invites/click', { code: aliceInvite.code });
    check('invite click -> generic ok', r.status === 200 && r.json.ok === true);
    r = await call('POST', '/api/invites/click', { code: 'no-such-code-zz99' });
    check('click on unknown code -> same generic ok (no probing)',
      r.status === 200 && r.json.ok === true);
    r = await call('POST', '/api/invites/click', { code: '<script>alert(1)</script>' });
    check('click with malformed code -> generic ok', r.status === 200 && r.json.ok === true);
    r = await call('GET', '/api/invites/me', undefined, authH(aliceToken));
    check('only the real click counted', r.json.clicks === 1 && r.json.registrations === 0);
    r = await call('POST', '/api/auth/register', {
      email: 'referred@example.com', display_name: 'Referred Ruth',
      password: 'referred password 1', ref: aliceInvite.code,
    });
    check('register with ref -> 201 + referred_by stored on user',
      r.status === 201 && r.json.user.referred_by === aliceInvite.code,
      JSON.stringify(r.json));
    const referredRow = await db.getUserByEmail('referred@example.com');
    check('referred_by persisted in DB', referredRow.referred_by === aliceInvite.code);
    r = await call('GET', '/api/invites/me', undefined, authH(aliceToken));
    check('registration counted on inviter', r.json.registrations === 1 && r.json.clicks === 1);
    r = await call('POST', '/api/auth/register', {
      email: 'referred2@example.com', display_name: 'Referred Sam',
      password: 'referred password 2', invite_code: bobInvite.code,
    });
    check('register with invite_code alias -> attributed to Bob',
      r.status === 201 && r.json.user.referred_by === bobInvite.code);
    r = await call('POST', '/api/auth/register', {
      email: 'bogusref@example.com', display_name: 'Bogus Ref',
      password: 'bogus password 123', ref: 'no-such-code-zz99',
    });
    check('register with bogus ref still succeeds, no attribution',
      r.status === 201 && r.json.user.referred_by === null);
    r = await call('GET', '/api/invites/me', undefined, authH(aliceToken));
    check('bogus ref did not inflate counts', r.json.registrations === 1);
    r = await call('POST', '/api/auth/register', {
      email: 'jose@example.com', display_name: 'José María',
      password: 'jose password 123',
    });
    const joseToken = r.json.token;
    r = await call('GET', '/api/invites/me', undefined, authH(joseToken));
    check('accented display name -> safe ascii slug code',
      r.status === 200 && /^jose-maria-[a-z2-9]{4}$/.test(r.json.code),
      JSON.stringify(r.json));
    r = await call('POST', '/api/auth/register', {
      email: 'reservedslug@example.com', display_name: 'Jesus',
      password: 'reserved password 1',
    });
    const reservedToken = r.json.token;
    r = await call('GET', '/api/invites/me', undefined, authH(reservedToken));
    check('reserved slug gets member- prefix, never a bare jesus code',
      r.status === 200 && /^member-jesus-[a-z2-9]{4}$/.test(r.json.code),
      JSON.stringify(r.json));
    r = await call('GET', '/api/invites/stats');
    check('invite stats without founder/key -> 401', r.status === 401);
    r = await call('GET', '/api/invites/stats', undefined, authH(aliceToken));
    check('invite stats for non-founder account -> 403',
      r.status === 403 && r.json.code === 'founder_required');
    r = await call('GET', '/api/invites/stats', undefined, authH(founderToken));
    check('invite stats for founder session -> totals + top inviters',
      r.status === 200 && r.json.totals.invites >= 4 &&
      r.json.totals.clicks >= 1 && r.json.totals.registrations === 2 &&
      r.json.top_inviters.some((t) => t.code === aliceInvite.code &&
        t.inviter_name === 'Alice Faith' && t.registrations === 1 && t.clicks === 1),
      JSON.stringify(r.json));
    check('invite stats expose no emails/private data',
      !JSON.stringify(r.json).includes('@') &&
      !JSON.stringify(r.json).includes('password'));
    r = await call('GET', '/api/invites/stats', undefined, { 'x-admin-key': 'test-admin-key' });
    check('invite stats with x-admin-key -> 200', r.status === 200 && r.json.totals.registrations === 2);
    r = await call('GET', '/api/invites/stats', undefined, { 'x-admin-key': 'wrong-key' });
    check('invite stats with wrong key -> 401', r.status === 401);


    console.log('Founder Studio builder power');
    r = await call('POST', '/api/founder/publish', { title: 'Guest attempt', text: 'Faith in Jesus' });
    check('founder publish guest -> 401 login required', r.status === 401 && r.json.code === 'founder_login_required');
    r = await call('POST', '/api/founder/publish', { title: 'Member attempt', text: 'Faith in Jesus' }, authH(aliceToken));
    check('founder publish non-founder -> 403', r.status === 403 && r.json.code === 'founder_required');
    r = await call('POST', '/api/founder/publish',
      { title: 'Key attempt', text: 'Faith in Jesus' }, { 'x-admin-key': 'test-admin-key' });
    check('founder publish admin key alone -> 401 (login only)', r.status === 401);
    r = await call('POST', '/api/founder/publish', {
      kind: 'post', category: 'documentaries', title: 'Founder documentary',
      text: 'A documentary of faith and hope in Jesus',
      media_url: 'https://www.youtube.com/watch?v=abc123XYZ',
      destinations: ['feed', 'media'], pinned: true, featured: true,
    }, authH(founderToken));
    check('founder publish documentary pinned/featured -> 201',
      r.status === 201 && r.json.post.source === 'founder' &&
      r.json.post.category === 'documentaries' && r.json.post.pinned === true &&
      r.json.post.featured === true && r.json.post.destinations.join(',') === 'feed,media',
      JSON.stringify(r.json));
    const studioPostId = r.json.post.id;
    r = await call('GET', '/api/posts?destination=media&category=documentaries');
    check('founder media visible in Media destination, pinned first',
      r.status === 200 && r.json.posts[0] && r.json.posts[0].id === studioPostId);
    r = await call('GET', '/api/posts?destination=community');
    check('founder media not in Community when not chosen',
      r.status === 200 && !r.json.posts.some((x) => x.id === studioPostId));
    r = await call('POST', '/api/founder/publish', {
      kind: 'blog', title: 'Founder blog blessing', text: 'Jesus is Lord, walk in faith and love.',
      destinations: ['feed'],
    }, authH(founderToken));
    check('founder publish blog -> 201 kind blog', r.status === 201 && r.json.post.kind === 'blog');
    r = await call('POST', '/api/founder/publish', {
      kind: 'verse', title: 'Psalm 19:1', text: 'The heavens declare the glory of God.',
    }, authH(founderToken));
    check('founder publish verse -> 201 kind verse', r.status === 201 && r.json.post.kind === 'verse');
    r = await call('POST', '/api/founder/publish', {
      title: 'War violence explicit', media_url: 'https://www.youtube.com/watch?v=abc123XYZ',
    }, authH(founderToken));
    check('founder publish blocked content -> 422', r.status === 422);
    r = await call('PATCH', `/api/founder/posts/${studioPostId}`,
      { pinned: false, destinations: ['feed', 'community', 'media'] }, authH(aliceToken));
    check('founder patch non-founder -> 403', r.status === 403);
    r = await call('PATCH', `/api/founder/posts/${studioPostId}`,
      { pinned: false, destinations: ['feed', 'community', 'media'] }, authH(founderToken));
    check('founder patch pin/destinations -> 200',
      r.status === 200 && Number(r.json.item.pinned) === 0 &&
      r.json.item.destinations === 'feed,community,media', JSON.stringify(r.json));
    r = await call('PUT', '/api/founder/settings',
      { welcome: 'Welcome home' }, authH(aliceToken));
    check('founder settings non-founder -> 403', r.status === 403);
    r = await call('PUT', '/api/founder/settings', {
      welcome: 'Welcome to the House of JESUS',
      about_mission: 'Jesus exalted, faith hope and love.',
      section_titles: { media: 'Christian Media', blog: 'Blog' },
    }, authH(founderToken));
    check('founder settings save -> 200', r.status === 200 &&
      r.json.settings.welcome.includes('House of JESUS') &&
      r.json.settings.section_titles.media === 'Christian Media', JSON.stringify(r.json));
    r = await call('GET', '/api/settings');
    check('settings public read', r.status === 200 && r.json.settings.about_mission.includes('Jesus'));
    r = await call('GET', '/api/founder/overview', undefined, authH(founderToken));
    check('founder overview posts/churches/portfolios/settings',
      r.status === 200 && r.json.counts.posts >= 3 && Array.isArray(r.json.churches) &&
      Array.isArray(r.json.portfolios) && r.json.settings.welcome);
    r = await call('POST', '/api/founder/churches',
      { name: 'Studio Church', city: 'Joliette' }, authH(founderToken));
    check('founder add church -> 201', r.status === 201 && r.json.church.name === 'Studio Church');
    const studioChurchId = r.json.church.id;
    r = await call('POST', '/api/founder/portfolios',
      { name: 'Studio Portfolio', bio: 'Faith in Jesus', youtube: '@endel_christian' }, authH(founderToken));
    check('founder add portfolio -> 201', r.status === 201 && r.json.portfolio.name === 'Studio Portfolio');
    const studioPortfolioId = r.json.portfolio.id;
    r = await call('DELETE', `/api/admin/churches/${studioChurchId}`, undefined, authH(founderToken));
    check('founder delete church via admin -> 200', r.status === 200);
    r = await call('DELETE', `/api/admin/portfolios/${studioPortfolioId}`, undefined, authH(founderToken));
    check('founder delete portfolio via admin -> 200', r.status === 200);
    r = await call('DELETE', `/api/founder/posts/${studioPostId}`, undefined, authH(founderToken));
    check('founder delete studio post -> 200', r.status === 200 && r.json.ok === true);

    console.log('JesusMind builder AI (ChristMind alias)');
    r = await call('POST', '/api/founder/christmind', { message: 'help' });
    check('christmind guest -> 401', r.status === 401);
    r = await call('POST', '/api/founder/christmind', { message: 'help' }, authH(aliceToken));
    check('christmind non-founder -> 403', r.status === 403);
    r = await call('POST', '/api/founder/christmind', { message: 'help' }, authH(founderToken));
    check('jesusmind help lists builder powers + honest limit', r.status === 200 && /JesusMind/.test(r.json.reply) && /algorithm/i.test(r.json.reply) && /guided builder/i.test(r.json.reply), r.json.reply);
    r = await call('POST', '/api/founder/christmind',
      { message: 'Publish this documentary: https://www.youtube.com/watch?v=christmind1' }, authH(founderToken));
    check('christmind publishes documentary for everyone', r.status === 200 && r.json.action === 'publish' && r.json.data.post.category === 'documentaries', JSON.stringify(r.json));
    const cmPostId = r.json.data.post.id;
    r = await call('POST', '/api/founder/christmind', { message: 'pin latest' }, authH(founderToken));
    check('christmind pin latest', r.status === 200 && r.json.action === 'pin' && r.json.data.pinned === true);
    r = await call('POST', '/api/founder/christmind', { message: 'Change accent to blue' }, authH(founderToken));
    check('christmind design accent blue', r.status === 200 && r.json.data.design.accent === 'blue');
    r = await call('GET', '/api/settings');
    check('christmind design public in settings', r.json.settings.design.accent === 'blue');
    r = await call('POST', '/api/founder/christmind', { message: 'Media algorithm every 5 minutes' }, authH(founderToken));
    check('christmind algorithm media 5 min', r.status === 200 && r.json.data.algorithm.media_minutes === 5);
    r = await call('POST', '/api/founder/christmind', { message: 'Spotify off' }, authH(founderToken));
    check('christmind spotify off', r.status === 200 && r.json.data.algorithm.spotify_enabled === false);
    r = await call('POST', '/api/founder/christmind', { message: 'documentaries category off' }, authH(founderToken));
    check('christmind category off', r.status === 200 && r.json.data.algorithm.disabled_categories.includes('documentaries'));
    r = await call('POST', '/api/founder/christmind',
      { message: 'Add YouTube source @christmindtest UC1234567890abcdefghij' }, authH(founderToken));
    check('christmind adds trusted youtube source', r.status === 200 && r.json.action === 'algorithm_source' && r.json.data.source.enabled === true, JSON.stringify(r.json));
    r = await call('POST', '/api/founder/christmind', { message: 'Show stats' }, authH(founderToken));
    check('christmind stats', r.status === 200 && r.json.action === 'analytics' && r.json.data.analytics.posts.total >= 1 && /Members:/.test(r.json.reply));
    r = await call('POST', '/api/analytics/pageview', { path: '#feed', referrer: 'https://www.google.com/search?q=x' });
    check('pageview recorded -> 200', r.status === 200 && r.json.ok === true);
    r = await call('POST', '/api/analytics/pageview', { path: '#media/books?token=secret' });
    check('pageview with query normalized, never stored raw', r.status === 200);
    r = await call('GET', '/api/founder/analytics');
    check('founder analytics guest -> 401', r.status === 401);
    r = await call('GET', '/api/founder/analytics', undefined, authH(aliceToken));
    check('founder analytics non-founder -> 403', r.status === 403);
    r = await call('GET', '/api/founder/analytics', undefined, authH(founderToken));
    check('founder analytics views/uniques/top pages/growth', r.status === 200 && r.json.analytics.views.total >= 2 && r.json.analytics.views.unique_24h >= 1 && Array.isArray(r.json.analytics.views.daily) && Array.isArray(r.json.analytics.views.top_pages) && Array.isArray(r.json.analytics.growth.users_daily) && !JSON.stringify(r.json).includes('secret'), JSON.stringify(r.json.analytics && r.json.analytics.views));
    r = await call('POST', '/api/founder/christmind', { message: 'Are people clicking the platform?' }, authH(founderToken));
    check('christmind clicks question direct numbers', r.status === 200 && r.json.action === 'analytics_clicks' && /page views/.test(r.json.reply) && /unique visitors/.test(r.json.reply) && r.json.data.analytics.views.total >= 2, r.json.reply);
    r = await call('POST', '/api/founder/christmind', { message: 'Les gens cliquent-ils sur la plateforme ?' }, authH(founderToken));
    check('christmind clicks FR direct numbers', r.status === 200 && r.json.language === 'fr' && /vues de pages/.test(r.json.reply), r.json.reply);
    r = await call('POST', '/api/founder/christmind', { message: 'How many members?' }, authH(founderToken));
    check('christmind members direct', r.status === 200 && r.json.action === 'analytics_users' && /member accounts/.test(r.json.reply));
    r = await call('POST', '/api/founder/christmind', { message: 'Top posts' }, authH(founderToken));
    check('christmind top posts', r.status === 200 && r.json.action === 'analytics_top');
    r = await call('POST', '/api/founder/christmind', { message: 'Discovery status?' }, authH(founderToken));
    check('christmind discovery status', r.status === 200 && r.json.action === 'analytics_discovery' && /sources enabled/.test(r.json.reply));
    r = await call('POST', '/api/founder/christmind', { message: 'How many messages?' }, authH(founderToken));
    check('christmind messages count only, no contents', r.status === 200 && r.json.action === 'analytics_messages' && /never read private/.test(r.json.reply));
    r = await call('POST', '/api/founder/christmind',
      { message: 'Change welcome to: Welcome home family' }, authH(founderToken));
    check('christmind welcome text', r.status === 200 && r.json.action === 'settings');
    r = await call('POST', '/api/founder/christmind', { message: `delete #${cmPostId}` }, authH(founderToken));
    check('christmind delete asks confirmation first', r.status === 200 && r.json.needs_confirmation === true);
    r = await call('POST', '/api/founder/christmind',
      { message: `delete #${cmPostId}`, confirm: true }, authH(founderToken));
    check('christmind delete after confirm', r.status === 200 && r.json.action === 'delete');
    r = await call('POST', '/api/founder/christmind',
      { message: 'Publie ce reel: https://www.youtube.com/watch?v=christmind2', language: 'fr' }, authH(founderToken));
    check('christmind French publish', r.status === 200 && r.json.action === 'publish' && /Publié/.test(r.json.reply), JSON.stringify(r.json));

    console.log('JesusMind expanded builder');
    r = await call('POST', '/api/founder/jesusmind', { message: 'help' });
    check('jesusmind guest -> 401', r.status === 401);
    r = await call('POST', '/api/founder/jesusmind',
      { message: 'Create a page called Prayer Wall: Share your prayer requests here, Jesus hears you.' }, authH(founderToken));
    check('jesusmind creates custom page', r.status === 200 && r.json.action === 'page_create' && r.json.data.page.slug === 'prayer-wall', JSON.stringify(r.json));
    r = await call('GET', '/api/settings');
    check('custom page public in settings', Array.isArray(r.json.settings.custom_pages) &&
      r.json.settings.custom_pages.some((x) => x.slug === 'prayer-wall' && x.visible === true));
    r = await call('POST', '/api/founder/jesusmind',
      { message: 'Edit page prayer-wall: New text, God is good and His love endures.' }, authH(founderToken));
    check('jesusmind edits custom page', r.status === 200 && r.json.action === 'page_edit' && /God is good/.test(r.json.data.page.text));
    r = await call('POST', '/api/founder/jesusmind', { message: 'List my pages' }, authH(founderToken));
    check('jesusmind lists pages', r.status === 200 && r.json.action === 'page_list' && /Prayer Wall/.test(r.json.reply));
    r = await call('POST', '/api/founder/jesusmind',
      { message: 'Crée une page appelée Jeunesse : Les jeunes pour Jésus, foi et joie.', language: 'fr' }, authH(founderToken));
    check('jesusmind French create page', r.status === 200 && r.json.action === 'page_create' && r.json.data.page.slug === 'jeunesse', JSON.stringify(r.json));
    r = await call('POST', '/api/founder/jesusmind', { message: 'Delete page jeunesse' }, authH(founderToken));
    check('jesusmind page delete asks confirmation', r.status === 200 && r.json.needs_confirmation === true);
    r = await call('POST', '/api/founder/jesusmind', { message: 'Delete page jeunesse', confirm: true }, authH(founderToken));
    check('jesusmind page delete after confirm', r.status === 200 && r.json.action === 'page_delete');
    r = await call('POST', '/api/founder/jesusmind',
      { message: 'Create a page called Youth Night: Worship and faith for youth then pin latest then show stats' }, authH(founderToken));
    check('jesusmind multi-step then commands', r.status === 200 && r.json.action === 'multi_step' &&
      r.json.data.steps.length === 3 && /Page built/.test(r.json.reply) && /Members:/.test(r.json.reply), r.json.reply);
    r = await call('POST', '/api/founder/jesusmind', { message: 'Make text bigger' }, authH(founderToken));
    check('jesusmind design font large', r.status === 200 && r.json.data.design.font_scale === 'large');
    r = await call('POST', '/api/founder/jesusmind', { message: 'Square corners design' }, authH(founderToken));
    check('jesusmind design square corners', r.status === 200 && r.json.data.design.corner_style === 'square');
    r = await call('POST', '/api/founder/jesusmind', { message: 'Create media category: Testimonies' }, authH(founderToken));
    check('jesusmind creates media category', r.status === 200 && r.json.action === 'media_category');
    r = await call('POST', '/api/founder/jesusmind', { message: 'List users' }, authH(founderToken));
    check('jesusmind lists users no emails', r.status === 200 && r.json.action === 'users' && !/@/.test(r.json.reply), r.json.reply);
    r = await call('POST', '/api/founder/jesusmind', { message: 'Make Alice Faith moderator' }, authH(founderToken));
    check('jesusmind user role moderator', r.status === 200 && r.json.action === 'user_role' && r.json.data.role === 'moderator', JSON.stringify(r.json));
    r = await call('POST', '/api/founder/jesusmind', { message: 'Make Alice Faith member' }, authH(founderToken));
    check('jesusmind user role back to member', r.status === 200 && r.json.data.role === 'member');
    r = await call('POST', '/api/founder/jesusmind',
      { message: 'Add portfolio: Marie Grace: Singer for Jesus, worship and faith' }, authH(founderToken));
    check('jesusmind adds portfolio', r.status === 200 && r.json.action === 'portfolio' && r.json.data.portfolio.name === 'Marie Grace', JSON.stringify(r.json));
    const jmPortfolioId = r.json.data.portfolio.id;
    r = await call('POST', '/api/founder/jesusmind', { message: 'List portfolios' }, authH(founderToken));
    check('jesusmind lists portfolios', r.status === 200 && /Marie Grace/.test(r.json.reply));
    r = await call('POST', '/api/founder/jesusmind', { message: `Delete portfolio #${jmPortfolioId}` }, authH(founderToken));
    check('jesusmind portfolio delete confirmation', r.json.needs_confirmation === true);
    r = await call('POST', '/api/founder/jesusmind', { message: `Delete portfolio #${jmPortfolioId}`, confirm: true }, authH(founderToken));
    check('jesusmind portfolio deleted', r.status === 200 && r.json.action === 'portfolio_delete');
    r = await call('POST', '/api/founder/jesusmind', { message: 'Add church: Grace Chapel in Joliette' }, authH(founderToken));
    check('jesusmind adds church', r.status === 200 && r.json.action === 'church');
    r = await call('POST', '/api/founder/jesusmind', { message: 'List churches' }, authH(founderToken));
    check('jesusmind lists churches', r.status === 200 && /Grace Chapel/.test(r.json.reply));

    console.log('Churches live / near / register');
    r = await call('POST', '/api/churches', {
      name: 'Église Espoir', city: 'Joliette', country: 'Canada', language: 'fr',
      live_url: 'https://www.youtube.com/@endel_christian/live',
      latitude: 46.02, longitude: -73.44, service_times: 'Dimanche 10h',
    });
    check('church register with language+live+coords -> 201', r.status === 201 &&
      r.json.church.language === 'fr' && /live/.test(r.json.church.live_url), JSON.stringify(r.json));
    const espoirId = r.json.church.id;
    r = await call('GET', '/api/churches?language=fr');
    check('churches language filter fr', r.status === 200 &&
      r.json.churches.some((c) => c.id === espoirId) &&
      r.json.churches.every((c) => (c.language || 'en') === 'fr'));
    r = await call('GET', '/api/churches?near=46.03,-73.45');
    check('churches near me distance sorted', r.status === 200 &&
      r.json.churches[0].id === espoirId && r.json.churches[0].distance_km < 5,
      JSON.stringify(r.json.churches[0]));
    r = await call('GET', '/api/churches?city=joliette');
    check('churches manual city search', r.status === 200 &&
      r.json.churches.some((c) => c.id === espoirId));
    r = await call('GET', '/api/churches/live');
    check('live churches curated + registered + searches', r.status === 200 &&
      r.json.live.some((c) => c.name === 'Elevation Church' && /\/live$/.test(c.live_url)) &&
      r.json.live.some((c) => c.registered && c.name === 'Église Espoir') &&
      r.json.searches.length === 4);
    r = await call('GET', '/api/churches/live?language=es');
    check('live churches language filter + es search', r.status === 200 &&
      r.json.live.every((c) => c.language === 'es') &&
      r.json.searches.length === 1 && /culto en vivo/.test(r.json.searches[0].query));
    r = await call('POST', '/api/churches/register-interest',
      { church_id: espoirId, church_name: 'Église Espoir', city: 'Joliette', language: 'fr' });
    check('register interest guest -> 201 not saved to account', r.status === 201 &&
      r.json.saved_to_account === false);
    r = await call('POST', '/api/churches/register-interest',
      { church_name: 'Église Espoir', city: 'Joliette', language: 'fr',
        interest: 'I want to visit Sunday.' }, authH(aliceToken));
    check('register interest logged in saved to account', r.status === 201 &&
      r.json.saved_to_account === true && r.json.registration.user_id === aliceId);
    r = await call('GET', '/api/churches/my-registrations');
    check('my registrations guest -> 401', r.status === 401);
    r = await call('GET', '/api/churches/my-registrations', undefined, authH(aliceToken));
    check('my registrations lists saved interest', r.status === 200 &&
      r.json.registrations.some((x) => x.church_name === 'Église Espoir'));
    r = await call('GET', '/api/founder/church-registrations', undefined, authH(aliceToken));
    check('founder registrations non-founder -> 403', r.status === 403);
    r = await call('GET', '/api/founder/church-registrations', undefined, authH(founderToken));
    check('founder sees church registrations', r.status === 200 && r.json.registrations.length >= 2);
    r = await call('POST', '/api/founder/jesusmind', { message: 'Move latest to media only' }, authH(founderToken));
    check('jesusmind post destinations edit', r.status === 200 && r.json.action === 'edit' && r.json.data.destinations === 'media', JSON.stringify(r.json));
    r = await call('POST', '/api/founder/jesusmind', { message: 'Can you build everything?' }, authH(founderToken));
    check('jesusmind honest everything answer', r.status === 200 && /JesusMind/.test(r.json.reply) && /guided builder/i.test(r.json.reply));

    console.log('Founder taste learning + linked socials');
    r = await call('GET', '/api/founder/taste');
    check('taste guest -> 401', r.status === 401);
    r = await call('GET', '/api/founder/taste', undefined, authH(aliceToken));
    check('taste non-founder -> 403', r.status === 403);
    r = await call('POST', '/api/founder/publish', {
      kind: 'post', category: 'worship',
      title: 'Louange et priere pour le coeur',
      text: 'Louange, priere, amour et esperance pour le coeur dans la vie avec Dieu',
      destinations: ['feed', 'community', 'media'],
    }, authH(founderToken));
    const tastePostId = r.json.post.id;
    r = await call('POST', '/api/reactions',
      { post_key: `post-${tastePostId}`, kind: 'like', action: 'add' }, authH(founderToken));
    check('founder like recorded for taste', r.status === 200);
    r = await call('POST', '/api/reactions',
      { post_key: `post-${tastePostId}`, kind: 'save', action: 'add' }, authH(founderToken));
    r = await call('POST', '/api/comments',
      { post_key: `post-${tastePostId}`, text: 'Beautiful healing worship, more like this' }, authH(founderToken));
    check('founder comment recorded for taste', r.status === 201, JSON.stringify(r.json));
    r = await call('GET', '/api/founder/taste', undefined, authH(founderToken));
    check('taste learns category/source/keyword/language from like+comment',
      r.status === 200 && r.json.taste.totals.likes >= 1 && r.json.taste.totals.saves >= 1 &&
      r.json.taste.totals.comments >= 1 &&
      r.json.taste.top_categories.some((x) => x.name === 'worship') &&
      r.json.taste.top_keywords.some((x) => x.name === 'louange') &&
      r.json.taste.top_languages.some((x) => x.name === 'fr'),
      JSON.stringify(r.json.taste));
    const tasteSignals = await db.founderTasteSignals('endelchristian7@gmail.com');
    const tasteProfile = discovery.buildFounderTaste(tasteSignals, { strength: 1 });
    const similarScore = discovery.scoreTasteCandidate(tasteProfile, {
      entry: { title: 'Louange priere coeur esperance', author: 'Endel E Christian Achelus' },
      source: { handle: '@endel_christian', platform: 'youtube' }, category: 'worship',
    });
    const differentScore = discovery.scoreTasteCandidate(tasteProfile, {
      entry: { title: 'Cooking basics for beginners', author: 'Other' },
      source: { handle: '@other', platform: 'youtube' }, category: 'faith',
    });
    check('taste boosts similar discovery candidate', similarScore > differentScore && similarScore > 2,
      `${similarScore} vs ${differentScore}`);
    r = await call('PUT', '/api/founder/taste',
      { strength: 2, boost_categories: { prophetic: 1 }, muted_keywords: ['gadget'] }, authH(founderToken));
    check('taste adjustable strength/boost/mute', r.status === 200 && r.json.taste.strength === 2 &&
      r.json.taste.settings.boost_categories.prophetic === 1);
    r = await call('POST', '/api/founder/christmind',
      { message: 'What have you learned from my likes?' }, authH(founderToken));
    check('christmind taste answer', r.status === 200 && r.json.action === 'taste' && /Likes/.test(r.json.reply), r.json.reply);
    r = await call('POST', '/api/founder/christmind',
      { message: 'Learn more worship' }, authH(founderToken));
    check('christmind learn more category', r.status === 200 && r.json.action === 'taste_boost');
    r = await call('POST', '/api/founder/taste/reset', { clear_boosts: true }, authH(founderToken));
    check('taste reset relearns from zero without deleting likes',
      r.status === 200 && r.json.taste.totals.signals === 0 && r.json.taste.totals.likes >= 1,
      JSON.stringify(r.json.taste.totals));
    await call('PUT', '/api/founder/taste', { enabled: true, strength: 1 }, authH(founderToken));

    r = await call('GET', '/api/bible/notes');
    check('bible notes guest -> 401', r.status === 401);
    r = await call('POST', '/api/bible/notes', { book:'John', chapter:3, verse:16, version:'kjv',
      verse_text:'For God so loved the world', color:'yellow', note:'God loves me' }, authH(aliceToken));
    check('bible highlight+note saved', r.status === 201 && r.json.note.color === 'yellow', JSON.stringify(r.json));
    const bibleNoteId = r.json.note.id;
    r = await call('POST', '/api/bible/notes', { book:'John', chapter:3, verse:16, version:'kjv',
      verse_text:'For God so loved the world', color:'green', note:'Updated' }, authH(aliceToken));
    check('bible note upserts same verse', r.status === 201 && r.json.note.id === bibleNoteId && r.json.note.color === 'green');
    r = await call('GET', '/api/bible/notes', undefined, authH(aliceToken));
    check('my bible notes list', r.status === 200 && r.json.notes.length >= 1);
    r = await call('POST', '/api/bible/verse-post', { book:'Psalms', chapter:118, verse:24, version:'kjv',
      verse_text:'This is the day which the LORD hath made' }, authH(aliceToken));
    check('verse post created', r.status === 201 && r.json.post.source === 'bible-verse' && /Psalms 118:24/.test(r.json.post.title));
    r = await call('DELETE', '/api/bible/notes/' + bibleNoteId, undefined, authH(founderToken));
    check('cannot delete another user bible note', r.status === 404);

    r = await call('GET', '/api/founder/socials');
    check('socials guest -> 401', r.status === 401);
    r = await call('GET', '/api/founder/socials', undefined, authH(aliceToken));
    check('socials non-founder -> 403', r.status === 403);
    r = await call('GET', '/api/founder/socials', undefined, authH(founderToken));
    const socialByPlatform = Object.fromEntries((r.json.accounts || []).map((a) => [a.platform, a]));
    check('socials seeded all six with existing channels',
      r.status === 200 && r.json.accounts.length === 6 &&
      socialByPlatform.youtube.handle === '@endel_christian' &&
      socialByPlatform.youtube.capability.auto_sync === true &&
      socialByPlatform.instagram.handle === '@endelchris' &&
      socialByPlatform.tiktok.handle === '@endel.christian.a' &&
      socialByPlatform.facebook.handle === 'Endel Achelus' &&
      socialByPlatform.spotify.status === 'needs_link' &&
      socialByPlatform['amazon-music'].capability.manual_share === true,
      JSON.stringify(r.json.accounts));
    r = await call('PUT', '/api/founder/socials/spotify', {
      handle: 'Endel Christian',
      profile_url: 'https://open.spotify.com/artist/1234567890abcdefghijkl',
      auto_share: true, category: 'worship',
    }, authH(founderToken));
    check('spotify link derives artist id, honest api setup note',
      r.status === 200 && r.json.account.external_id === 'artist:1234567890abcdefghijkl' &&
      r.json.account.auto_share === true && /SPOTIFY_CLIENT_ID/.test(r.json.account.capability.note),
      JSON.stringify(r.json.account));
    r = await call('PUT', '/api/founder/socials/instagram', {
      profile_url: 'https://example.com/endelchris',
    }, authH(founderToken));
    check('social profile host validated', r.status === 400);
    r = await call('POST', '/api/founder/socials/instagram/sync', {
      url: 'https://www.instagram.com/reel/EndelTaste123/',
      title: 'My worship reel for Jesus',
    }, authH(founderToken));
    check('manual instagram share now', r.status === 200 && r.json.result.added === 1 &&
      r.json.result.posts[0].source === 'founder-social', JSON.stringify(r.json));
    r = await call('POST', '/api/founder/socials/instagram/sync', {
      url: 'https://www.instagram.com/reel/EndelTaste123/',
      title: 'My worship reel for Jesus',
    }, authH(founderToken));
    check('manual social share deduped', r.status === 200 && r.json.result.added === 0 && r.json.result.skipped === 1);
    r = await call('POST', '/api/founder/socials/tiktok/sync', {
      url: 'https://www.tiktok.com/@endel.christian.a/video/1234567890123456789',
      title: 'War violence explicit special',
    }, authH(founderToken));
    check('manual social share content rule blocks', r.status === 200 && r.json.result.added === 0 && /content rule/.test(r.json.result.error));
    r = await call('POST', '/api/founder/socials/facebook/sync', {}, authH(founderToken));
    check('facebook manual-only honest needs setup', r.status === 200 && r.json.result.needs_setup === true &&
      /personal profile/.test(r.json.result.note), JSON.stringify(r.json.result));
    const ytAccount = await db.getFounderSocialAccount('youtube');
    const ytSync = await discovery.syncFounderSocialAccount(db, ytAccount, {
      fetchImpl: async () => ({
        ok: true,
        text: async () => `<?xml version="1.0"?><feed><entry><yt:videoId>endelSocial1</yt:videoId><title>My New Worship Song</title><author><name>Endel Christian</name></author><published>2026-12-19T12:00:00+00:00</published><media:group><media:description>Worship Jesus</media:description><media:thumbnail url="https://i.ytimg.com/vi/endelSocial1/hqdefault.jpg"/></media:group></entry></feed>`,
      }),
    });
    check('youtube RSS auto-sync shares founder video', ytSync.added === 1 && ytSync.posts[0].source === 'founder-social', JSON.stringify(ytSync));
    r = await call('PUT', '/api/founder/socials/facebook', {
      handle: 'Endel Achelus', profile_url: 'https://www.facebook.com/endel.achelus',
      auto_share: true, category: 'faith',
    }, authH(founderToken));
    check('founder links facebook page himself', r.status === 200 && r.json.account.status === 'linked');
    r = await call('POST', '/api/founder/socials/facebook/share', {
      title: 'My Facebook teaching', text: 'Jesus is Lord, be blessed.',
      url: 'https://www.facebook.com/endel.achelus/videos/123456789',
      category: 'faith', destinations: ['feed', 'community', 'media'], pinned: true,
    }, authH(founderToken));
    check('create and share from facebook card', r.status === 201 && r.json.added === 1 &&
      r.json.post.source === 'founder-social' && r.json.post.media_platform === 'facebook' && r.json.post.pinned,
      JSON.stringify(r.json));
    r = await call('POST', '/api/founder/socials/spotify/share', {
      title: 'My worship song', url: 'https://open.spotify.com/track/1234567890abcdefghijkl',
      category: 'worship',
    }, authH(founderToken));
    check('create and share from spotify card', r.status === 201 && r.json.post.media_platform === 'spotify');
    r = await call('POST', '/api/founder/socials/amazon-music/share', {
      title: 'My Amazon Music song', text: 'Praise Jesus',
      url: 'https://music.amazon.ca/albums/B012345678', category: 'music',
    }, authH(founderToken));
    check('create and share from amazon music card', r.status === 201 && r.json.post.media_platform === 'amazon-music');
    r = await call('POST', '/api/founder/socials/facebook/share', {
      title: 'Wrong card', url: 'https://open.spotify.com/track/1234567890abcdefghijkl',
    }, authH(founderToken));
    check('social share wrong platform link rejected', r.status === 400);
    r = await call('POST', '/api/founder/socials/facebook/share', { title: 'Guest' });
    check('social share guest -> 401', r.status === 401);

    r = await call('POST', '/api/founder/christmind', { message: 'Show my social accounts' }, authH(founderToken));
    check('christmind social accounts', r.status === 200 && r.json.action === 'socials' && /youtube/.test(r.json.reply));
    r = await call('POST', '/api/founder/christmind', { message: 'Turn Instagram auto-share on' }, authH(founderToken));
    check('christmind social auto-share toggle', r.status === 200 && r.json.action === 'social_auto' && r.json.data.account.auto_share === true);
    r = await call('POST', '/api/founder/christmind', { message: 'Sync my Facebook' }, authH(founderToken));
    check('christmind facebook sync honest setup', r.status === 200 && r.json.action === 'social_sync' && /needs setup/.test(r.json.reply), r.json.reply);

    console.log('User Media submissions + moderation');
    r = await call('POST', '/api/media/submissions', {
      title: 'Worship Jesus Healing Prayer', text: 'Praise and worship, prayer and hope in Jesus',
      category: 'worship', media_url: 'https://www.youtube.com/watch?v=userMedia01',
    }, authH(aliceToken));
    check('clear Christian media auto-approved + published',
      r.status === 201 && r.json.status === 'auto_approved' && r.json.auto_approved === true &&
      r.json.post && r.json.post.source === 'user-media' && r.json.post.category === 'worship',
      JSON.stringify(r.json));
    const autoPostId = r.json.post.id;
    r = await call('GET', '/api/posts?media=1&category=worship');
    check('auto-approved media visible in Media library API',
      r.status === 200 && (r.json.posts || []).some((x) => x.id === autoPostId));
    r = await call('POST', '/api/media/submissions', {
      title: 'Worship Jesus Healing Prayer', category: 'worship',
      media_url: 'https://www.youtube.com/watch?v=userMedia01',
    }, authH(aliceToken));
    check('duplicate media submission rejected by dedupe',
      r.status === 422 && r.json.status === 'rejected' && /already/.test(r.json.message),
      JSON.stringify(r.json));
    r = await call('POST', '/api/media/submissions', {
      title: 'Interesting video', text: 'Watch this', category: 'videos',
      media_url: 'https://www.instagram.com/reel/UncertainVid1/',
    }, authH(aliceToken));
    check('uncertain media goes to founder queue, not published',
      r.status === 201 && r.json.status === 'pending' && r.json.needs_founder_review === true &&
      !r.json.post && r.json.pending_count >= 1,
      JSON.stringify(r.json));
    const pendingId = r.json.submission.id;
    r = await call('GET', '/api/media/submissions/mine', undefined, authH(aliceToken));
    check('user sees own submissions + statuses',
      r.status === 200 && r.json.submissions.some((x) => x.id === pendingId && x.status === 'pending') &&
      r.json.submissions.some((x) => x.status === 'auto_approved'));
    r = await call('GET', '/api/founder/moderation');
    check('moderation guest -> 401', r.status === 401);
    r = await call('GET', '/api/founder/moderation', undefined, authH(aliceToken));
    check('moderation non-founder -> 403', r.status === 403);
    r = await call('GET', '/api/founder/moderation?status=pending', undefined, authH(founderToken));
    check('founder moderation queue lists uncertain submission with checks',
      r.status === 200 && r.json.pending_count >= 1 &&
      r.json.submissions.some((x) => x.id === pendingId && Array.isArray(x.checks)),
      JSON.stringify(r.json));
    r = await call('POST', '/api/founder/christmind',
      { message: 'Show my moderation queue' }, authH(founderToken));
    check('christmind notifies founder of pending submissions',
      r.status === 200 && r.json.action === 'moderation' && /waiting for your review/.test(r.json.reply),
      r.json.reply);
    r = await call('PATCH', `/api/founder/moderation/${pendingId}`, {
      action: 'edit', title: 'Jesus Encouragement Video',
      text: 'Encouragement, hope and faith in Jesus', category: 'encouragement',
    }, authH(founderToken));
    check('founder can edit pending submission before deciding',
      r.status === 200 && r.json.submission.title === 'Jesus Encouragement Video' &&
      r.json.submission.status === 'pending', JSON.stringify(r.json));
    r = await call('POST', `/api/founder/moderation/${pendingId}/approve`, {}, authH(founderToken));
    check('founder approve publishes pending media for everyone',
      r.status === 200 && r.json.submission.status === 'approved' &&
      r.json.post && r.json.post.source === 'user-media' &&
      r.json.post.title === 'Jesus Encouragement Video',
      JSON.stringify(r.json));
    r = await call('POST', '/api/media/submissions', {
      title: 'Another uncertain clip', category: 'videos',
      media_url: 'https://www.instagram.com/reel/Uncertain123/',
    }, authH(aliceToken));
    const rejectId = r.json.submission.id;
    check('second uncertain submission pending', r.json.status === 'pending');
    r = await call('POST', '/api/founder/christmind',
      { message: `reject submission #${rejectId}` }, authH(founderToken));
    check('christmind reject submission', r.status === 200 && r.json.action === 'moderation_reject');
    r = await call('POST', '/api/media/submissions', {
      title: 'War violence explicit special', category: 'videos',
      media_url: 'https://www.youtube.com/watch?v=blockedMedia1',
    }, authH(aliceToken));
    check('blocked media auto-rejected, never pending',
      r.status === 422 && r.json.status === 'rejected' && !r.json.needs_founder_review,
      JSON.stringify(r.json));
    r = await call('POST', '/api/media/submissions', {
      title: 'Praise Jesus Worship Song', category: 'music',
      media_url: 'https://open.spotify.com/track/abcdefghijklmnopqrstuv',
    }, authH(aliceToken));
    check('spotify Christian song auto-approved (trusted after approvals)',
      r.status === 201 && r.json.status === 'auto_approved' && r.json.post.media_platform === 'spotify',
      JSON.stringify(r.json));
    r = await call('POST', '/api/media/submissions', {
      name: 'Guest Marie', title: 'Bible faith teaching', category: 'faith',
      media_url: 'https://example.com/random-video',
    });
    check('guest generic link goes to founder review',
      r.status === 201 && r.json.status === 'pending', JSON.stringify(r.json));
    const guestPendingId = r.json.submission.id;
    await call('POST', `/api/founder/moderation/${guestPendingId}/reject`, {}, authH(founderToken));

    console.log('Notifications + contacts/friends/followers');
    r = await call('GET', '/api/auth/me', undefined, authH(aliceToken));
    const socialAliceId = r.json.user.id;
    r = await call('GET', '/api/auth/me', undefined, authH(bobToken));
    const socialBobId = r.json.user.id;
    r = await call('GET', '/api/notifications', undefined, authH(aliceToken));
    check('media auto-approved + forwarded notifications reach submitter',
      r.status === 200 && r.json.notifications.some((n) => n.type === 'media_auto_approved') &&
      r.json.notifications.some((n) => n.type === 'media_pending') &&
      r.json.notifications.some((n) => n.type === 'media_approved') &&
      r.json.notifications.some((n) => n.type === 'media_rejected'),
      JSON.stringify(r.json.notifications.map((n) => n.type)));
    r = await call('GET', '/api/notifications', undefined, authH(founderToken));
    check('founder notified of media awaiting review',
      r.status === 200 && r.json.notifications.some((n) => n.type === 'media_moderation'));
    r = await call('POST', '/api/notifications/read', {}, authH(aliceToken));
    check('notifications mark all read', r.status === 200 && r.json.unread_count === 0);
    r = await call('PATCH', '/api/auth/me', {
      bio: 'Following Jesus', public_email: 'alice-public@example.com', email_public: false,
      instagram: '@alicefaith', youtube: 'https://www.youtube.com/@alicefaith',
      spotify: 'https://open.spotify.com/artist/1234567890abcdefghijkl',
    }, authH(aliceToken));
    check('profile links own socials/email saved',
      r.status === 200 && r.json.user.instagram.includes('alicefaith') &&
      r.json.user.public_email === 'alice-public@example.com');
    r = await call('GET', '/api/members?q=Alice', undefined, authH(bobToken));
    const socialAliceMember = (r.json.members || []).find((m) => m.id === socialAliceId);
    check('member directory hides private email + account email',
      r.status === 200 && socialAliceMember && !socialAliceMember.public_email && !socialAliceMember.email &&
      socialAliceMember.instagram.includes('alicefaith'), JSON.stringify(socialAliceMember));
    await call('PATCH', '/api/auth/me', { email_public: true }, authH(aliceToken));
    r = await call('GET', '/api/members?q=Alice', undefined, authH(bobToken));
    check('public email shown only after explicit opt-in',
      (r.json.members || []).some((m) => m.id === socialAliceId &&
        m.public_email === 'alice-public@example.com'));
    r = await call('POST', `/api/social/follow/${socialAliceId}`, {}, authH(bobToken));
    check('follow member', r.status === 200 && r.json.following === true);
    r = await call('GET', '/api/social/me', undefined, authH(aliceToken));
    check('followers list + counts',
      r.status === 200 && r.json.followers.some((m) => m.id === socialBobId) &&
      r.json.counts.followers >= 1);
    r = await call('GET', '/api/notifications', undefined, authH(aliceToken));
    check('follow notification', r.json.notifications.some((n) => n.type === 'follow'));
    r = await call('POST', `/api/social/friends/${socialAliceId}`, {}, authH(bobToken));
    check('friend request sent', r.status === 201 && r.json.status === 'pending');
    r = await call('GET', '/api/social/me', undefined, authH(aliceToken));
    check('incoming friend request listed',
      r.json.incoming_requests.some((m) => m.id === socialBobId));
    r = await call('POST', `/api/social/friends/${socialBobId}/accept`, {}, authH(aliceToken));
    check('friend request accepted', r.status === 200 && r.json.status === 'accepted');
    r = await call('GET', '/api/social/me', undefined, authH(bobToken));
    check('friends + following lists for requester',
      r.json.friends.some((m) => m.id === socialAliceId) &&
      r.json.following.some((m) => m.id === socialAliceId));
    r = await call('GET', '/api/notifications', undefined, authH(bobToken));
    check('friend accepted notification',
      r.json.notifications.some((n) => n.type === 'friend_accepted'));
    r = await call('GET', '/api/social/me');
    check('social guest -> 401', r.status === 401);
    r = await call('GET', '/api/members?q=Endel', undefined, authH(aliceToken));
    check('founder appears as member with same follow/friend system',
      r.status === 200 && (r.json.members || []).some((m) => m.founder === true));

    r = await call('POST', '/api/bible/notes', {
      book: 'John', chapter: 1, verse: 1, version: 'kjv', color: 'yellow',
      verse_text: 'In the beginning was the Word', note: 'Founder note persists',
    }, authH(founderToken));
    check('founder bible note+highlight saves', r.status === 201 && r.json.note.note === 'Founder note persists');
    r = await call('GET', '/api/bible/notes', undefined, authH(founderToken));
    check('founder bible note persists on reload (API)',
      r.status === 200 && r.json.notes.some((n) => n.book === 'John' && n.color === 'yellow'));
    r = await call('GET', '/api/auth/activity', undefined, authH(founderToken));
    check('bible notes included in My activity',
      r.status === 200 && (r.json.bible_notes || []).some((n) => n.note === 'Founder note persists'));
    r = await call('POST', '/api/bible/notes', {
      book: 'John', chapter: 1, verse: 2, version: 'kjv', color: null,
      verse_text: 'The same was in the beginning with God', note: 'Note without highlight',
    }, authH(founderToken));
    check('note without highlight saves', r.status === 201);

    // restore defaults for later checks / clean state
    await call('PUT', '/api/founder/settings',
      { design: { accent: 'red' }, algorithm: { media_minutes: 10, feed_minutes: 60, spotify_enabled: true, disabled_categories: [] } },
      authH(founderToken));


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
    const preflightRes = await fetch(base + '/api/auth/me', {
      method: 'OPTIONS',
      headers: {
        Origin: 'https://jesuschristcanada.com',
        'Access-Control-Request-Method': 'GET',
        'Access-Control-Request-Headers': 'authorization',
      },
    });
    check('CORS preflight allows Authorization header', (preflightRes.headers.get('access-control-allow-headers') || '').includes('Authorization'));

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
