'use strict';

/**
 * Christian content discovery engine.
 *
 * Lawful sources only:
 * - YouTube: public channel RSS feeds (no API key, no scraping) for
 *   verified ministry / worship / rights-holder channels.
 * - Spotify: official oEmbed validation + embed intake, plus a
 *   curated pool of verified Christian songs/playlists/albums (and
 *   one Bible Recap podcast episode) rotating into the platform.
 * - Amazon Music: no public oEmbed endpoint exists (probed 2026-12-16,
 *   404), so links are pattern-validated and shared as link cards.
 * - Instagram/Facebook/TikTok: no open search API exists, so discovery
 *   works from a curated registry of approved accounts plus an admin
 *   queue of approved reel links, validated through official oEmbed
 *   endpoints where available.
 *
 * Discovered items become normal platform posts (source = 'discovery')
 * with a category (faith, encouragement, prophetic, worship, podcast,
 * movies, documentaries), so they appear in the Feed and Christian
 * Media with the existing autoplay embed rendering and can be filtered
 * with GET /api/posts?category=. Dedupe is by (platform, external_id)
 * and by media_url, so content is never shared twice.
 *
 * Cadence (Endel, 2026-12-16): the Feed (first page) is fed every
 * 1 hour with a small run (up to 4 new inspiring posts), and the
 * Media library grows steadily every 10 minutes with a tiny run
 * (up to 2 new posts, at most 1 per source, all categories incl.
 * podcast/movies/documentaries; books rotate on the
 * same 10-minute bucket in books.js). Media runs rotate through the
 * sources (Endel's channel plus a rotating window of the others, so
 * every source is checked roughly every 50 minutes) and prefer
 * category diversity, so the library grows without flooding. A media
 * run also happens shortly after startup. Overrides:
 * DISCOVERY_MEDIA_INTERVAL_MINUTES (default 10) wins over the legacy
 * DISCOVERY_MEDIA_INTERVAL_HOURS / DISCOVERY_INTERVAL_HOURS;
 * DISCOVERY_FEED_INTERVAL_HOURS (default 1) sets the Feed cadence;
 * DISCOVERY_ENABLED=0 disables. Runs never overlap.
 */

const DEFAULT_MEDIA_INTERVAL_MINUTES = 10;
const DEFAULT_FEED_INTERVAL_HOURS = 1;
// Legacy name kept for compatibility: the old 4-hour media cadence.
const DEFAULT_INTERVAL_HOURS = 4;
const DEFAULT_MEDIA_INTERVAL_HOURS = DEFAULT_MEDIA_INTERVAL_MINUTES / 60;

// Hourly Feed run: newest inspiring content only (no long-form
// podcast/movies/documentaries — those feed Media). Media run every
// 10 minutes: at most 2 new posts, 1 per source, rotating sources.
const FEED_CATEGORIES = ['faith', 'encouragement', 'prophetic', 'worship'];
const MEDIA_SOURCE_WINDOW = 6; // owner + 5 rotating others per run
// Spotify rotation (Endel, 2026-12-16: always put Spotify Christian
// songs on the platform): every run reserves 1 slot of its cap for
// the next unposted item from SPOTIFY_POOL — media every 10 minutes
// (1 Spotify + up to 1 video = cap 2) and the hourly Feed (1 Spotify
// + up to 3 videos = cap 4). When the pool is exhausted the slot
// returns to videos and no Spotify item is ever duplicated; the
// Music section keeps every pooled song/playlist already shared.
const RUN_MODES = {
  feed: { capPerSource: 1, capTotal: 4, categories: FEED_CATEGORIES, spotifyPerRun: 1, rotateSources: false },
  media: { capPerSource: 1, capTotal: 2, categories: null, spotifyPerRun: 1, rotateSources: true, sourceWindow: MEDIA_SOURCE_WINDOW },
};

function positiveNumber(value) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : null;
}

/**
 * Resolved cadences. Media precedence (first valid positive wins):
 * DISCOVERY_MEDIA_INTERVAL_MINUTES, then legacy
 * DISCOVERY_MEDIA_INTERVAL_HOURS, then legacy
 * DISCOVERY_INTERVAL_HOURS, then the 10-minute default. Feed:
 * DISCOVERY_FEED_INTERVAL_MINUTES, then
 * DISCOVERY_FEED_INTERVAL_HOURS, then 1 hour.
 */
function discoverySchedule(env = process.env) {
  const mediaMinutes =
    positiveNumber(env.DISCOVERY_MEDIA_INTERVAL_MINUTES) ??
    (positiveNumber(env.DISCOVERY_MEDIA_INTERVAL_HOURS) !== null
      ? positiveNumber(env.DISCOVERY_MEDIA_INTERVAL_HOURS) * 60
      : null) ??
    (positiveNumber(env.DISCOVERY_INTERVAL_HOURS) !== null
      ? positiveNumber(env.DISCOVERY_INTERVAL_HOURS) * 60
      : null) ??
    DEFAULT_MEDIA_INTERVAL_MINUTES;
  const feedMinutes =
    positiveNumber(env.DISCOVERY_FEED_INTERVAL_MINUTES) ??
    (positiveNumber(env.DISCOVERY_FEED_INTERVAL_HOURS) !== null
      ? positiveNumber(env.DISCOVERY_FEED_INTERVAL_HOURS) * 60
      : null) ??
    DEFAULT_FEED_INTERVAL_HOURS * 60;
  return {
    feedMinutes,
    feedHours: feedMinutes / 60,
    mediaMinutes,
    mediaHours: mediaMinutes / 60,
  };
}

// Back-compat helpers (hours).
function discoveryIntervalHours(env = process.env) {
  return discoverySchedule(env).mediaHours;
}

function discoveryScheduleHours(env = process.env) {
  const schedule = discoverySchedule(env);
  return { feed: schedule.feedHours, media: schedule.mediaHours };
}

const CATEGORIES = [
  'faith',
  'encouragement',
  'prophetic',
  'worship',
  'podcast',
  'movies',
  'documentaries',
];

// Library sections (Endel, 2026-12-16): GET /api/posts?category=
// accepts every library section. Canonical categories filter on the
// stored category; aliases map onto stored categories and/or media
// platforms, so existing posts need no migration:
//   music  -> category worship OR Spotify/Amazon Music posts
//   videos -> any video-platform post (YouTube/Instagram/Facebook/
//             TikTok) or any canonical category (general videos)
//   books  -> category books (the shelf itself is GET /api/books;
//             book posts, if ever shared, appear here)
// Singular forms (movie, documentary, podcast(s), video, book,
// song(s)) are accepted too.
const LIBRARY_CATEGORIES = [...CATEGORIES, 'music', 'videos', 'books'];
const CATEGORY_ALIASES = {
  music: { categories: ['worship'], platforms: ['spotify', 'amazon-music'] },
  song: { categories: ['worship'], platforms: ['spotify', 'amazon-music'] },
  songs: { categories: ['worship'], platforms: ['spotify', 'amazon-music'] },
  videos: {
    categories: [...CATEGORIES],
    platforms: ['youtube', 'instagram', 'facebook', 'tiktok'],
  },
  video: {
    categories: [...CATEGORIES],
    platforms: ['youtube', 'instagram', 'facebook', 'tiktok'],
  },
  books: { categories: ['books'], platforms: [] },
  book: { categories: ['books'], platforms: [] },
  movie: { categories: ['movies'], platforms: [] },
  documentary: { categories: ['documentaries'], platforms: [] },
  podcasts: { categories: ['podcast'], platforms: [] },
};

/**
 * Resolve a ?category= value to a post filter
 * { name, categories, platforms }, or null when unknown.
 */
function resolveCategoryFilter(raw) {
  const name = String(raw || '').trim().toLowerCase();
  if (!name) return null;
  if (CATEGORIES.includes(name)) return { name, categories: [name], platforms: [] };
  if (CATEGORY_ALIASES[name]) return { name, ...CATEGORY_ALIASES[name] };
  return null;
}

/**
 * Normalize a category being stored on a post/source: canonical
 * categories and 'books' are kept, 'music' stores as 'worship',
 * 'videos' stores as null (caller classifies), unknown -> undefined.
 */
function normalizeStoredCategory(raw) {
  const name = String(raw || '').trim().toLowerCase();
  if (!name) return null;
  if (CATEGORIES.includes(name) || name === 'books') return name;
  if (name === 'music' || name === 'song' || name === 'songs') return 'worship';
  if (name === 'videos' || name === 'video') return null;
  const alias = CATEGORY_ALIASES[name];
  if (alias && alias.categories.length === 1) return alias.categories[0];
  return undefined;
}

// Verified live 2026-12-16: each YouTube channel_id below returned
// HTTP 200 RSS with entries, and the channel identity was confirmed
// from the channel page canonical URL. `category` is the source's
// default category when a title carries no stronger keyword signal.
// Rejected after verification (not seeded): CBN and The 700 Club
// (RSS is news/politics-led), ElijahStreams (political prophetic
// titles), Lakewood Church (duplicates Joel Osteen sermons), Pure Flix
// (@pureflix 404; trailers only), "Christian Movies" (rights holder
// unverified), @AngelStudios (an unrelated person), life.church
// (RSS returned no entries), Maverick City Music (RSS empty).
const SEED_SOURCES = [
  { platform: 'youtube', handle: '@endel_christian', name: 'Endel Christian', external_id: 'UCbO8XtGLWwOrsy8yc5Hb1Rg', url: 'https://www.youtube.com/@endel_christian', trust: 'owner', category: 'faith' },
  { platform: 'youtube', handle: '@hillsongworship', name: 'Hillsong Worship', external_id: 'UC4q12NoPNySbVqwpw4iO5Vg', url: 'https://www.youtube.com/@hillsongworship', trust: 'trusted', category: 'worship' },
  { platform: 'youtube', handle: '@elevationworship', name: 'Elevation Worship', external_id: 'UCSf-NCzjwcnXErUBW_qeFvA', url: 'https://www.youtube.com/@elevationworship', trust: 'trusted', category: 'worship' },
  { platform: 'youtube', handle: '@bethelmusic', name: 'Bethel Music', external_id: 'UCbertc-gMbkkHuSmg0qwnxw', url: 'https://www.youtube.com/@bethelmusic', trust: 'trusted', category: 'worship' },
  { platform: 'youtube', handle: '@tbn', name: 'TBN', external_id: 'UCq1BLq3MpYj0-77WKQPu5Cg', url: 'https://www.youtube.com/@tbn', trust: 'trusted', category: 'faith' },
  { platform: 'youtube', handle: '@ElevationChurch', name: 'Elevation Church', external_id: 'UCIQqvZbHSwX0yKNVK1MyYjQ', url: 'https://www.youtube.com/@ElevationChurch', trust: 'trusted', category: 'faith' },
  { platform: 'youtube', handle: '@StevenFurtick', name: 'Steven Furtick', external_id: 'UCDDSmXjv5vXqXo6OYuu83CA', url: 'https://www.youtube.com/@StevenFurtick', trust: 'trusted', category: 'encouragement' },
  // Encouragement / faith / prophetic ministries (added 2026-12-16).
  { platform: 'youtube', handle: '@joycemeyer', name: 'Joyce Meyer Ministries', external_id: 'UCER2LBsm4hB_Kxte63RoftQ', url: 'https://www.youtube.com/@joycemeyer', trust: 'trusted', category: 'encouragement' },
  { platform: 'youtube', handle: '@JoelOsteen', name: 'Joel Osteen', external_id: 'UCvxWyn4rfcI2H9APhfUIB1Q', url: 'https://www.youtube.com/@JoelOsteen', trust: 'trusted', category: 'encouragement' },
  { platform: 'youtube', handle: '@tphdallas', name: "The Potter's House of Dallas", external_id: 'UCjQbTcszB-gRhDByY9WhySw', url: 'https://www.youtube.com/@tphdallas', trust: 'trusted', category: 'encouragement' },
  { platform: 'youtube', handle: '@bibleproject', name: 'BibleProject', external_id: 'UCVfwlh9XpX2Y_tQfjeln9QA', url: 'https://www.youtube.com/@bibleproject', trust: 'trusted', category: 'faith' },
  { platform: 'youtube', handle: '@desiringGod', name: 'Desiring God', external_id: 'UCnrFlpro0xfYjz6s5Xa8WWw', url: 'https://www.youtube.com/@desiringGod', trust: 'trusted', category: 'faith' },
  { platform: 'youtube', handle: '@gotquestions', name: 'Got Questions Ministries', external_id: 'UCrHADU8H0P2Q_79sAhYjlGA', url: 'https://www.youtube.com/@gotquestions', trust: 'trusted', category: 'faith' },
  { platform: 'youtube', handle: '@SidRoth', name: "Sid Roth's It's Supernatural!", external_id: 'UCczq0lf4nd5GHG-2Pjoz4Vw', url: 'https://www.youtube.com/@SidRoth', trust: 'trusted', category: 'prophetic' },
  // Christian movies from rights holders / distributors (2026-12-16).
  { platform: 'youtube', handle: '@visionvideo', name: 'Vision Video', external_id: 'UCAq4l4wxdM-9NfUfJ9b3RiA', url: 'https://www.youtube.com/@visionvideo', trust: 'trusted', category: 'movies' },
  { platform: 'youtube', handle: '@EncourageTV', name: 'EncourageTV', external_id: 'UCZEQZQ8HhFbyFjXUT46XH8g', url: 'https://www.youtube.com/@EncourageTV', trust: 'trusted', category: 'movies' },
  // Christian documentaries / apologetics ministries (2026-12-16).
  { platform: 'youtube', handle: '@answersingenesis', name: 'Answers in Genesis', external_id: 'UCicvc24eAbFp-thRrBnSP2A', url: 'https://www.youtube.com/@answersingenesis', trust: 'trusted', category: 'documentaries' },
  { platform: 'youtube', handle: '@LivingWaters', name: 'Living Waters', external_id: 'UCmrVJGUS1u5-Hsm_BFS_1YA', url: 'https://www.youtube.com/@LivingWaters', trust: 'trusted', category: 'documentaries' },
  // Christian podcasts (2026-12-16).
  { platform: 'youtube', handle: '@TheBibleRecap', name: 'The Bible Recap', external_id: 'UCtCEoFMIllD5aOYneLrP4Vw', url: 'https://www.youtube.com/@TheBibleRecap', trust: 'trusted', category: 'podcast' },
  { platform: 'youtube', handle: '@CraigGroeschel', name: 'Craig Groeschel', external_id: 'UCIIdiIO-Y20hRW9niR0CA8A', url: 'https://www.youtube.com/@CraigGroeschel', trust: 'trusted', category: 'podcast' },
  // Library expansion (verified live 2026-12-16, canonical channel
  // URL + RSS HTTP 200 with entries): worship music, a Christian
  // film distributor, and faith teaching. Rejected after checking:
  // @christomlin / @planetshakers / @tobymac (RSS entries carry no
  // Christian signal), @thechosentv / @kendrickbrothers (identity /
  // stale personal uploads), @angelstudiosinc (resolves to the
  // LATAM channel), @crowder (resolves to an unrelated channel),
  // @mercyme (RSS empty), @karijobe / @jesusculture /
  // @castingcrowns / @laurendaigle / @askpastorjohn (handle 404).
  { platform: 'youtube', handle: '@philwickham', name: 'Phil Wickham', external_id: 'UC-XSYe_TuXZX1iIBVbUG7sg', url: 'https://www.youtube.com/@philwickham', trust: 'trusted', category: 'worship' },
  { platform: 'youtube', handle: '@passionmusic', name: 'Passion Music', external_id: 'UCsh-HOmo0Fk_5uq1kut8dWw', url: 'https://www.youtube.com/@passionmusic', trust: 'trusted', category: 'worship' },
  { platform: 'youtube', handle: '@gatewayworship', name: 'Gateway Worship', external_id: 'UCeu-nBG7189QmZmiVVE1oUg', url: 'https://www.youtube.com/@gatewayworship', trust: 'trusted', category: 'worship' },
  { platform: 'youtube', handle: '@affirmfilms', name: 'AFFIRM Films', external_id: 'UCVpvnXNL2AzBcu6GZX0oDtw', url: 'https://www.youtube.com/@affirmfilms', trust: 'trusted', category: 'movies' },
  { platform: 'youtube', handle: '@spokengospel', name: 'Spoken Gospel', external_id: 'UCFOwIsXQ-MN3MkYIagbfPNw', url: 'https://www.youtube.com/@spokengospel', trust: 'trusted', category: 'faith' },
  { platform: 'youtube', handle: '@ligonier', name: 'Ligonier Ministries', external_id: 'UCut8939DdQsJI3Gw1ziAc4w', url: 'https://www.youtube.com/@ligonier', trust: 'trusted', category: 'faith' },
  { platform: 'instagram', handle: '@endelchris', name: 'Endel (Instagram)', external_id: null, url: 'https://www.instagram.com/endelchris', trust: 'owner', category: 'faith' },
  { platform: 'tiktok', handle: '@endel.christian.a', name: 'Endel Chris (TikTok)', external_id: null, url: 'https://www.tiktok.com/@endel.christian.a', trust: 'owner', category: 'faith' },
  { platform: 'facebook', handle: 'Endel Achelus', name: 'Endel Achelus (Facebook)', external_id: null, url: null, trust: 'owner', category: 'faith' },
];

// Curated Spotify pool (Endel, 2026-12-16: always put Spotify
// Christian songs on the platform). Every item below was verified
// live on 2026-12-16 via the official oEmbed endpoint
// (https://open.spotify.com/oembed?url=... returned HTTP 200; the
// title and image_url are the oEmbed title/thumbnail, author_name
// is the artist/playlist owner from the Spotify listing). IDs came
// from the previous seed list or from Spotify search results fetched
// that day — never guessed. Rotation shares the next unposted item
// (pool order interleaves songs, playlists and an album for
// variety), deduped by (spotify, type:id) and by media_url, so an
// item is never shared twice; when the pool is exhausted rotation
// simply stops adding Spotify posts (the Music section, category
// alias music=worship/spotify/amazon-music, keeps them all).
// All items are worship except the Bible Recap podcast episode.
// SEED_SPOTIFY_ITEMS is kept as an alias for the assistant/search
// cards that already read it.
const SPOTIFY_POOL = [
  { type: 'playlist', id: '37i9dQZF1DWVYgpMbMPJMz', title: 'WorshipNow', author_name: 'Spotify', category: 'worship', image_url: 'https://i.scdn.co/image/ab67706f000000024a48993fb0a0d708f4e7cb73' },
  { type: 'playlist', id: '37i9dQZF1DX8091X7wyurB', title: 'Praise and Worship', author_name: 'Spotify', category: 'worship', image_url: 'https://i.scdn.co/image/ab67706f0000000202795aa9ef3e7a05105b7ee0' },
  { type: 'playlist', id: '37i9dQZF1DZ06evO2jUWJ2', title: 'This Is Elevation Worship', author_name: 'Spotify', category: 'worship', image_url: 'https://pickasso.spotifycdn.com/image/ab67c0de0000deef/dt/v1/img/thisisv3/3YCKuqpv9nCsIhJ2v8SMix/en' },
  { type: 'playlist', id: '5jY2omMq3HahObUDeuR4N0', title: 'Hillsong Worship - Best Of Everything', author_name: 'Spotify Worship', category: 'worship', image_url: 'https://mosaic.scdn.co/300/ab67616d00001e0204363e1a8905233eff71765eab67616d00001e024b745d1e1ab372b5639178d6ab67616d00001e02a8a117e06caf354752027c71ab67616d00001e02df973e4769b0fc2cddec69e3' },
  { type: 'playlist', id: '37i9dQZF1DXcb6CQIjdqKy', title: 'Top Christian & Gospel', author_name: 'Spotify', category: 'worship', image_url: 'https://i.scdn.co/image/ab67706f00000002226226d00015c1e14a25b081' },
  { type: 'episode', id: '7wSLC4fLbXzULwiIPikaq2', title: 'Day 349 (Colossians 1-4, Philemon 1) - Year 8', author_name: 'The Bible Recap', category: 'podcast', image_url: 'https://image-cdn-fa.spotifycdn.com/image/ab67656300005f1f0dd23ff0a3e304cf357f7563' },
  // Songs (tracks) and playlists added 2026-12-16, oEmbed-verified.
  { type: 'track', id: '5O306r2a9Nl7rm5ZlaTqka', title: 'The Blessing (Live)', author_name: 'Elevation Worship, Kari Jobe Carnes, Cody Carnes', category: 'worship', image_url: 'https://image-cdn-ak.spotifycdn.com/image/ab67616d00001e02a77e3a79960fdd90ca36e555' },
  { type: 'playlist', id: '37i9dQZF1DZ06evO3186ek', title: 'This Is Maverick City Music', author_name: 'Spotify', category: 'worship', image_url: 'https://pickasso.spotifycdn.com/image/ab67c0de0000deef/dt/v1/img/thisisv3/58r1rB5t3VF5X6yXGPequV/en' },
  { type: 'track', id: '3hcyWUdjYoBiKHn6Ou6cYT', title: 'What A Beautiful Name', author_name: 'Hillsong Worship', category: 'worship', image_url: 'https://image-cdn-ak.spotifycdn.com/image/ab67616d00001e022bc96eca5ee311ce86679324' },
  { type: 'playlist', id: '37i9dQZF1DZ06evO1ZeHVf', title: 'This Is CeCe Winans', author_name: 'Spotify', category: 'worship', image_url: 'https://pickasso.spotifycdn.com/image/ab67c0de0000deef/dt/v1/img/thisisv3/3qfrrrSO7utFdJkM2tvMRb/en' },
  { type: 'track', id: '1hDgFA6aEFjbSxab5krJOx', title: 'Goodness of God', author_name: 'Bethel Music, Jenn Johnson', category: 'worship', image_url: 'https://image-cdn-fa.spotifycdn.com/image/ab67616d00001e02ed86aa2442bed2322eac788d' },
  { type: 'playlist', id: '2Ju86S6pA5XgmH8xsX5eud', title: 'Top Worship', author_name: 'Essential Worship', category: 'worship', image_url: 'https://image-cdn-fa.spotifycdn.com/image/ab67706c0000da843a8ffbe915dd940a5c665854' },
  { type: 'track', id: '1bfRXeYRGJF8aCxUpQ4yOq', title: 'Holy Forever', author_name: 'Chris Tomlin', category: 'worship', image_url: 'https://image-cdn-ak.spotifycdn.com/image/ab67616d00001e02c47cb1224844024ae1787c31' },
  { type: 'playlist', id: '37i9dQZF1DZ06evO2EeUOR', title: 'This Is Praise Worship Songs', author_name: 'Spotify', category: 'worship', image_url: 'https://pickasso.spotifycdn.com/image/ab67c0de0000deef/dt/v1/img/thisisv3/4woMc7PGqrMy2jziv45YV8/en' },
  { type: 'album', id: '1lsf7hKaOd3r214nvwmtwg', title: 'Old Church Basement', author_name: 'Elevation Worship, Maverick City Music', category: 'worship', image_url: 'https://image-cdn-ak.spotifycdn.com/image/ab67616d00001e02a996b44f11f30c8bf37cf53e' },
  { type: 'playlist', id: '23f0nEON2rmMQTCsYPZ8sc', title: 'Top 100 Worship Songs of All Time', author_name: 'PraiseCharts', category: 'worship', image_url: 'https://image-cdn-ak.spotifycdn.com/image/ab67706c0000da84ecd2967ef1b27318767fb0f8' },
  { type: 'playlist', id: '37i9dQZF1EIULx7CkXn5cW', title: 'Maverick City Music Mix', author_name: 'Spotify', category: 'worship', image_url: 'https://pickasso.spotifycdn.com/image/ab67c0de0000deef/dt/v1/img/artistmix/58r1rB5t3VF5X6yXGPequV/en' },
  { type: 'playlist', id: '5nUlMUZmMw76QGEHWvcq9f', title: 'Pray & Worship', author_name: 'thir.st', category: 'worship', image_url: 'https://image-cdn-fa.spotifycdn.com/image/ab67706c0000da8441b69f4426627584ed511a86' },
  { type: 'playlist', id: '37i9dQZF1EIUOW9KjXkOiL', title: 'Anthem Lights Mix', author_name: 'Spotify', category: 'worship', image_url: 'https://pickasso.spotifycdn.com/image/ab67c0de0000deef/dt/v1/img/artistmix/7kwEvDE8e7EBGKh5bLczqQ/en' },
];
const SEED_SPOTIFY_ITEMS = SPOTIFY_POOL;

// Christian relevance keywords (EN/FR/ES/PT). Matched case-insensitively
// against title + description, accent-insensitive.
const KEYWORDS = [
  // English
  'jesus', 'christ', 'god', 'lord', 'bible', 'gospel', 'worship', 'praise',
  'prayer', 'pray', 'sermon', 'church', 'holy spirit', 'testimony',
  'hallelujah', 'amen', 'faith', 'grace', 'mercy', 'salvation', 'savior',
  'saviour', 'psalm', 'scripture', 'ministry', 'pastor', 'preach',
  'blessing', 'blessed', 'heaven', 'kingdom', 'revival', 'anoint',
  'glory', 'almighty', 'redeemer', 'emmanuel', 'hosanna', 'prophet',
  'evangel', 'disciple', 'communion', 'baptis', 'resurrection', 'cross',
  'christian', 'christmas', 'full movie', 'documentary', 'podcast',
  // French
  'dieu', 'seigneur', 'eglise', 'priere', 'louange', 'adoration',
  'evangile', 'saint-esprit', 'temoignage', 'gloire', 'benediction',
  'sauveur', 'foi', 'grace', 'parole de dieu', 'cantique', 'alleluia',
  'chretien', 'noel', 'documentaire',
  // Spanish
  'dios', 'senor', 'iglesia', 'oracion', 'alabanza', 'adoracion',
  'evangelio', 'espiritu santo', 'testimonio', 'gloria', 'bendicion',
  'salvador', 'fe', 'gracia', 'biblia', 'cristo', 'cristiano', 'navidad',
  'documental',
  // Portuguese
  'deus', 'senhor', 'igreja', 'oracao', 'louvor', 'adoracao',
  'evangelho', 'espirito santo', 'testemunho', 'gloria', 'bencao',
  'salvador', 'fe', 'graca', 'biblia', 'cristo', 'cristao', 'natal',
  'documentario',
];

// STANDING CONTENT RULE (Endel, 2026-12-16): anything with violence or
// political issues is taken off and never shared. Content must be
// Christian faith, Jesus exalted, full of hope, faith and the love of
// God. The blocklist always wins, even over a trusted source and even
// when positive keywords are present (e.g. "Holocaust, Faith &
// Antisemitism" trailer). Matched accent-insensitively on word
// boundaries (so "warm" is not "war").
const BLOCKLIST = [
  // Occult / gambling / explicit
  'horoscope', 'astrology', 'tarot', 'psychic', 'casino', 'betting',
  'lottery', 'explicit', 'nsfw',
  // Sexual / explicit content (Endel, 2026-12-16: no sexual or
  // explicit content enters or is shared on the platform)
  'sexual', 'sex', 'porn', 'pornography', 'pornographic', 'erotic',
  'erotica', 'nudity', 'nude', 'naked', 'sensual', 'seductive',
  'seduction', 'adult film', 'adult movie', 'adult content',
  'onlyfans', 'hookup', 'dating app', 'striptease', 'stripper',
  'lingerie', 'bikini model', 'sexy', 'lustful', 'fornication',
  'adultery movie',
  // FR
  'sexuel', 'sexuelle', 'pornographie', 'pornographique', 'erotique',
  'nudite', 'nu', 'nue', 'sensuel', 'sensuelle', 'seducteur',
  'seductrice', 'seduction', 'contenu adulte', 'film adulte',
  // ES
  'sexual', 'pornografia', 'pornografico', 'erotico', 'erotica',
  'desnudez', 'desnudo', 'desnuda', 'sensual', 'seductor',
  'seductora', 'seduccion', 'contenido adulto', 'pelicula adulta',
  // PT
  'sexual', 'pornografia', 'pornografico', 'erotico', 'erotica',
  'nudez', 'nu', 'nua', 'sensual', 'sedutor', 'sedutora', 'seducao',
  'conteudo adulto', 'filme adulto',
  // Violence / war / hate (EN)
  'holocaust', 'antisemitism', 'antisemitic', 'genocide', 'war',
  'warfare', 'violence', 'violent', 'murder', 'killing', 'terrorism',
  'terrorist', 'terror attack', 'hate', 'hatred', 'racism', 'racist',
  'bombing', 'massacre', 'torture', 'shooting', 'shooter', 'gun',
  'guns', 'weapon', 'weapons', 'crime', 'criminal', 'abuse',
  // Politics / controversy (EN)
  'political', 'politics', 'election', 'elections', 'president',
  'government', 'protest', 'scandal', 'controversy', 'controversial',
  'abortion', 'trump', 'biden', 'campaign rally',
  // FR
  'guerre', 'violence', 'meurtre', 'terrorisme', 'terroriste',
  'haine', 'racisme', 'raciste', 'politique', 'election',
  'president', 'gouvernement', 'manifestation', 'arme', 'armes',
  'crime', 'abus', 'scandale', 'controverse', 'avortement',
  'attentat', 'fusillade', 'genocide', 'antisemitisme',
  // ES
  'guerra', 'violencia', 'asesinato', 'terrorismo', 'terrorista',
  'odio', 'racismo', 'racista', 'politica', 'elecciones',
  'presidente', 'gobierno', 'protesta', 'arma', 'armas', 'crimen',
  'abuso', 'escandalo', 'controversia', 'aborto', 'atentado',
  'tiroteo', 'genocidio', 'antisemitismo', 'holocausto',
  // PT
  'guerra', 'violencia', 'assassinato', 'terrorismo', 'terrorista',
  'odio', 'racismo', 'racista', 'politica', 'eleicao', 'eleicoes',
  'presidente', 'governo', 'protesto', 'arma', 'armas', 'crime',
  'abuso', 'escandalo', 'controversia', 'aborto', 'atentado',
  'genocidio', 'antissemitismo', 'holocausto',
];

// Positive Christian criteria (Endel, 2026-12-16): discovered content
// must exalt Jesus and be full of hope, faith and the love of God.
// At least one of these must be present (title/description/author),
// unless the source is Endel's own channel or a trusted worship
// source (song titles often carry no keyword). Blocklist still wins.
const POSITIVE_KEYWORDS = [
  'jesus', 'christ', 'cristo', 'god', 'dieu', 'dios', 'deus', 'lord',
  'seigneur', 'senor', 'senhor', 'faith', 'foi', 'fe', 'hope',
  'esperance', 'esperanza', 'esperanca', 'love', 'amour', 'amor',
  'worship', 'louange', 'alabanza', 'louvor', 'adoration',
  'adoracao', 'prayer', 'priere', 'oracion', 'oracao', 'gospel',
  'evangile', 'evangelio', 'evangelho', 'encouragement', 'encourage',
  'prophetic', 'prophetie', 'profecia', 'profetico', 'bible',
  'biblia', 'praise', 'hallelujah', 'alleluia', 'amen', 'grace',
  'gracia', 'graca', 'holy spirit', 'saint-esprit', 'espiritu santo',
  'espirito santo', 'testimony', 'temoignage', 'testimonio',
  'testemunho', 'christmas', 'noel', 'navidad', 'natal', 'christian',
  'chretien', 'cristiano', 'cristao', 'sermon', 'church', 'eglise',
  'iglesia', 'igreja', 'psalm', 'scripture', 'blessing',
  'benediction', 'bendicion', 'bencao', 'healing', 'guerison',
  'sanidad', 'cura', 'peace', 'paix', 'paz', 'joy', 'joie',
  'alegria', 'mercy', 'salvation', 'salut', 'salvacion', 'salvacao',
  'devotion', 'devotional', 'worshipnow',
];

// Sources disabled under the standing content rule (evidence-based):
// Vision Video shared "Jacob's Tears | Short Official Trailer |
// Holocaust, Faith & Antisemitism" (removed 2026-12-16 at Endel's
// direction) — its catalog includes war/violence-topic trailers, so
// it no longer feeds the platform. Christian movies still come from
// EncourageTV. Disabled on every run (seed keeps the row for history).
const DISABLED_SOURCE_HANDLES = ['@visionvideo'];

function isBlockedContent({ title, description, author_name } = {}) {
  const haystack = normalize(
    `${title || ''} ${description || ''} ${author_name || ''}`
  );
  return BLOCKLIST.some((word) => matchesKeyword(haystack, word));
}

function hasPositiveChristianSignal({ title, description, author_name } = {}) {
  const haystack = normalize(
    `${title || ''} ${description || ''} ${author_name || ''}`
  );
  return POSITIVE_KEYWORDS.some((word) => matchesKeyword(haystack, word));
}

// Category keywords (EN/FR/ES/PT), accent-insensitive. Checked in
// CATEGORY_PRIORITY order; the first category with a match wins, so a
// "documentary film" is a documentary and a "full movie" with worship
// in the title is a movie. No match falls back to the source default
// (worship channels -> worship, movie channels -> movies, ...), then
// to 'faith'.
const CATEGORY_KEYWORDS = {
  documentaries: [
    'documentary', 'documentaries', 'documentaire', 'documental',
    'documentario', 'docuseries', 'serie documentaire',
    'serie documental', 'documentary series',
  ],
  movies: [
    'full movie', 'christian movie', 'full film', 'feature film',
    'movie', 'film complet', 'pelicula completa', 'filme completo',
    'pelicula', 'filme', 'film', 'cinema',
  ],
  podcast: [
    'podcast', 'balado', 'episode', 'episodio', 'interview',
    'entretien', 'entrevista', 'conversation with',
  ],
  worship: [
    'worship', 'praise', 'louange', 'adoration', 'alabanza', 'louvor',
    'adoracao', 'hymn', 'cantique', 'himno', 'hino', 'cantico',
    'gospel music', 'chorus', 'choir', 'coro', 'song', 'chant',
    'hallelujah', 'alleluia', 'hosanna', 'adorer', 'alabar', 'louvar',
  ],
  prophetic: [
    'prophetic', 'prophecy', 'prophet', 'prophetie', 'profecia',
    'profeta', 'profetico', 'prophesying', 'word of the lord',
    'thus saith', 'parole du seigneur', 'palabra del senor',
    'palavra do senhor', 'prophetic word', 'parole prophetique',
    'palabra profetica', 'palavra profetica',
  ],
  encouragement: [
    'encouragement', 'encourage', 'hope', 'esperance', 'esperanza',
    'esperanca', 'strength', 'force', 'fuerza', 'forca', 'comfort',
    'reconfort', 'consuelo', 'consolo', 'animo', 'exhortation',
    'uplift', 'devotion', 'devotional', 'daily devotion', 'healing',
    'guerison', 'sanidad', 'cura', 'breakthrough', 'do not fear',
    'ne crains pas', 'no temas', 'nao temas', 'peace', 'paix', 'paz',
    'joy', 'joie', 'alegria', 'contentment', 'prayer', 'priere',
    'oracion', 'oracao',
  ],
  faith: [
    'faith', 'foi', 'fe', 'believe', 'croire', 'creer', 'crer',
    'trust', 'confiance', 'confianza', 'confianca', 'bible', 'biblia',
    'sermon', 'preaching', 'predication', 'predicacion', 'pregacao',
    'teaching', 'enseignement', 'ensenanza', 'ensino', 'gospel',
    'evangile', 'evangelio', 'evangelho', 'jesus', 'christ', 'cristo',
    'scripture', 'ecriture', 'escritura', 'church', 'eglise',
    'iglesia', 'igreja', 'holy spirit', 'saint-esprit',
    'espiritu santo', 'espirito santo', 'testimony', 'temoignage',
    'testimonio', 'testemunho', 'salvation', 'salut', 'salvacion',
    'salvacao', 'grace', 'gracia', 'graca', 'god', 'dieu', 'dios',
    'deus', 'prayer', 'priere', 'oracion', 'oracao',
  ],
};

const CATEGORY_PRIORITY = [
  'documentaries',
  'movies',
  'podcast',
  'worship',
  'prophetic',
  'encouragement',
  'faith',
];

function normalize(text) {
  return String(text || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '');
}

// Accent-insensitive keyword match. Short/single words match on word
// boundaries (so 'fe' does not match "life"); phrases match as
// substrings.
function matchesKeyword(haystack, keyword) {
  const needle = normalize(keyword);
  if (!needle.includes(' ') && needle.length <= 12) {
    const escaped = needle.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return new RegExp(`(^|[^a-z0-9])${escaped}([^a-z0-9]|$)`).test(haystack);
  }
  return haystack.includes(needle);
}

function isChristianContent({ title, description, author_name, trust, category } = {}) {
  // Standing rule: violence/politics blocklist always wins.
  if (isBlockedContent({ title, description, author_name })) return false;
  // Positive criteria: Jesus exalted, hope, faith, love of God.
  if (hasPositiveChristianSignal({ title, description, author_name })) return true;
  const haystack = normalize(`${title || ''} ${description || ''} ${author_name || ''}`);
  if (KEYWORDS.some((word) => matchesKeyword(haystack, word))) return true;
  // Endel's own channels always pass (blocklist above still applies).
  if (trust === 'owner') return true;
  // Trusted worship sources pass by source+category (song titles often
  // carry no keyword); other trusted sources must show a positive
  // Christian signal in the title/description.
  return trust === 'trusted' && category === 'worship';
}

// Purge already-shared discovery posts that match the blocklist
// (standing rule applies retroactively). Only source='discovery'
// posts are touched — verses, blog and user posts are never purged.
// The discovery_items dedupe row is kept, so a purged item can never
// be re-shared by a later run.
async function purgeBlockedDiscoveryPosts(db) {
  if (!db.listDiscoveryPosts || !db.deleteDiscoveryPost) return { purged: 0, titles: [] };
  const posts = await db.listDiscoveryPosts(1000);
  const titles = [];
  for (const post of posts) {
    if (isBlockedContent({ title: post.text, author_name: post.author_name })) {
      await db.deleteDiscoveryPost(post.id);
      titles.push(post.text);
    }
  }
  return { purged: titles.length, titles };
}

/**
 * Classify a discovered/queued post into one of CATEGORIES.
 * `defaultCategory` is the source's default (e.g. worship channels);
 * `platform` gives a sensible fallback (Spotify audio -> worship,
 * Spotify show/episode -> podcast). Final fallback is 'faith'.
 */
function classifyCategory({ title, description, author_name, defaultCategory, platform } = {}) {
  // Title + author first: descriptions are often boilerplate (podcast
  // links, channel promos) that would misclassify the actual content.
  // 'faith' keywords are generic, so a source default (podcast/movie/
  // worship channel) wins over a bare faith match in the title.
  const titleHaystack = normalize(`${title || ''} ${author_name || ''}`);
  let titleFaith = false;
  for (const category of CATEGORY_PRIORITY) {
    if (CATEGORY_KEYWORDS[category].some((word) => matchesKeyword(titleHaystack, word))) {
      if (category === 'faith') { titleFaith = true; break; }
      return category;
    }
  }
  if (defaultCategory && CATEGORIES.includes(defaultCategory)) return defaultCategory;
  if (titleFaith) return 'faith';
  const descHaystack = normalize(description || '');
  for (const category of CATEGORY_PRIORITY) {
    if (CATEGORY_KEYWORDS[category].some((word) => matchesKeyword(descHaystack, word))) {
      return category;
    }
  }
  if (platform === 'spotify') return 'worship';
  return 'faith';
}

function decodeXml(text) {
  return String(text || '')
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&amp;/g, '&')
    .trim();
}

function tagValue(block, tag) {
  const match = new RegExp(`<${tag}[^>]*>([\\s\\S]*?)</${tag}>`).exec(block);
  return match ? decodeXml(match[1]) : '';
}

// Parse a YouTube channel Atom feed into video entries, newest first.
function parseYouTubeRss(xml) {
  const entries = [];
  const blocks = String(xml || '').split(/<entry>/).slice(1);
  for (const block of blocks) {
    const videoId = tagValue(block, 'yt:videoId');
    if (!videoId) continue;
    const authorBlock = /<author>([\s\S]*?)<\/author>/.exec(block);
    const thumbMatch = /<media:thumbnail[^>]*url="([^"]+)"/.exec(block);
    entries.push({
      external_id: videoId,
      title: tagValue(block, 'title'),
      author: authorBlock ? tagValue(authorBlock[1], 'name') : '',
      published_at: tagValue(block, 'published') || null,
      description: tagValue(block, 'media:description'),
      thumbnail: thumbMatch ? decodeXml(thumbMatch[1]) : null,
      url: `https://www.youtube.com/watch?v=${videoId}`,
    });
  }
  return entries;
}

async function fetchText(fetchImpl, url) {
  const res = await fetchImpl(url, {
    headers: { 'User-Agent': 'JESUS-platform-discovery/1.0 (+https://jesuschristcanada.com)' },
    signal: AbortSignal.timeout(15000),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
  return res.text();
}

// Backfill categories for discovery posts created before categories
// existed (category IS NULL). Runs on startup (via the first discovery
// run) and is idempotent — classified posts are never touched again.
async function backfillCategories(db) {
  if (!db.listDiscoveryPostsMissingCategory) return 0;
  const sources = await db.listDiscoverySources().catch(() => []);
  const byId = new Map(sources.map((s) => [s.id, s]));
  const posts = await db.listDiscoveryPostsMissingCategory(500);
  let updated = 0;
  for (const post of posts) {
    const source = post.source_id ? byId.get(post.source_id) : null;
    const category = classifyCategory({
      title: post.text,
      author_name: post.author_name,
      defaultCategory: source ? source.category : null,
      platform: post.media_platform,
    });
    await db.updatePostCategory(post.id, category);
    updated += 1;
  }
  return updated;
}

function spotifyPoolUrl(item) {
  return `https://open.spotify.com/${item.type}/${item.id}`;
}
function spotifyEmbedUrl(item) {
  return `https://open.spotify.com/embed/${item.type}/${item.id}`;
}

/**
 * Next unposted pool item in rotation order, or null when the pool
 * is exhausted. An item counts as posted when a discovery_items row
 * exists for (spotify, type:id) or any post already carries its
 * media_url (e.g. a member shared it first) — either way it is
 * never duplicated. Blocked titles (standing content rule) are
 * skipped forever; the curated pool is trusted worship, so song
 * titles without a keyword (e.g. "Holy Forever") still pass.
 */
async function nextSpotifyPoolItem(db, pool = SPOTIFY_POOL, tasteProfile = null) {
  const ordered = tasteProfile && tasteProfile.enabled
    ? [...pool].map((item, index) => ({ item, index, score: scoreTasteCandidate(tasteProfile, { entry: { title: item.title, author: item.author_name }, source: { handle: item.author_name, name: item.author_name, platform: 'spotify' }, category: item.category }) }))
      .sort((a, b) => b.score - a.score || a.index - b.index).map((x) => x.item)
    : pool;
  for (const item of ordered) {
    if (isBlockedContent({ title: item.title, author_name: item.author_name })) continue;
    if (await db.findDiscoveryItem('spotify', `${item.type}:${item.id}`)) continue;
    if (await db.findPostByMediaUrl(spotifyPoolUrl(item))) continue;
    return item;
  }
  return null;
}

/** Share one pool item as a discovery post (embed via media_url). */
async function shareSpotifyPoolItem(db, item) {
  return db.createDiscoveryPost({
    platform: 'spotify',
    external_id: `${item.type}:${item.id}`,
    url: spotifyPoolUrl(item),
    title: item.title,
    author_name: item.author_name,
    image_url: item.image_url,
    source_id: null,
    category: item.category,
  });
}

/**
 * Rotate up to `limit` next unposted Spotify pool items onto the
 * platform. Returns the shared items (empty when pool exhausted —
 * honest no-duplicate behaviour; Music keeps everything shared).
 */
async function rotateSpotifyPool(db, limit = 1, pool = SPOTIFY_POOL, tasteProfile = null) {
  const shared = [];
  while (shared.length < limit) {
    const item = await nextSpotifyPoolItem(db, pool, tasteProfile);
    if (!item) break;
    await shareSpotifyPoolItem(db, item);
    shared.push(item);
  }
  return shared;
}

// Back-compat name: previously seeded every item at once; now it
// rotates the next `limit` (default 1) unposted pool items and
// returns how many were shared.
async function seedSpotifyItems(db, limit = 1) {
  return (await rotateSpotifyPool(db, limit)).length;
}

/**
 * Rotating source window for the 10-minute media runs: Endel's own
 * channel is checked every run, plus a rotating window of the other
 * enabled sources (seed order groups categories, so the window also
 * rotates categories). With ~24 other sources and a window of 5,
 * every source is checked about every 50 minutes. Deterministic for
 * a given rotationIndex (= time bucket), so runs are reproducible.
 */
function rotateSources(sources, rotationIndex = 0, windowSize = MEDIA_SOURCE_WINDOW) {
  if (!sources.length || windowSize >= sources.length) return [...sources];
  const owners = sources.filter((src) => src.trust === 'owner');
  const others = sources.filter((src) => src.trust !== 'owner');
  const slots = Math.max(0, windowSize - owners.length);
  if (!others.length || slots >= others.length) return [...owners, ...others];
  const startAt = ((rotationIndex * slots) % others.length + others.length) % others.length;
  const window = [];
  for (let i = 0; i < slots; i += 1) window.push(others[(startAt + i) % others.length]);
  return [...owners, ...window];
}

/**
 * Pick up to capTotal candidates, newest first, preferring category
 * diversity (first pass takes at most one per category, second pass
 * fills any remaining slots newest-first).
 */
function selectCandidates(candidates, capTotal) {
  const newest = Math.max(0, ...candidates.map((c) => Date.parse(c.entry.published_at || '') || 0));
  const rank = (c) => {
    const published = Date.parse(c.entry.published_at || '') || 0;
    const ageDays = newest && published ? Math.max(0, (newest - published) / 86400000) : 30;
    const recency = Math.max(0, 2 - ageDays / 15);
    return Number(c.taste_score || 0) + recency + (c.source && c.source.trust === 'owner' ? 0.75 : 0);
  };
  const sorted = [...candidates].sort((a, b) =>
    rank(b) - rank(a) ||
    String(b.entry.published_at || '').localeCompare(String(a.entry.published_at || ''))
  );
  const picked = [];
  const seenCategories = new Set();
  for (const candidate of sorted) {
    if (picked.length >= capTotal) break;
    if (seenCategories.has(candidate.category)) continue;
    seenCategories.add(candidate.category);
    picked.push(candidate);
  }
  for (const candidate of sorted) {
    if (picked.length >= capTotal) break;
    if (!picked.includes(candidate)) picked.push(candidate);
  }
  return picked;
}

// Shared overlap guard: scheduler ticks and manual admin runs go
// through runDiscovery, so no two runs ever overlap.
let discoveryInFlight = false;

/**
 * One discovery run over enabled YouTube sources.
 * Caps: per source and total, so the library grows gently.
 * Media mode rotates sources by 10-minute time bucket
 * (options.rotationIndex / options.now override for tests).
 */
async function runDiscovery(db, options = {}) {
  const mode = RUN_MODES[options.mode] ? options.mode : 'media';
  if (discoveryInFlight) {
    return {
      mode, already_running: true, cap_total: RUN_MODES[mode].capTotal,
      sources: 0, sources_total: 0, sources_checked: [], rotation_index: null,
      checked: 0, added: 0, youtube_added: 0, skipped: 0, spotify_seeded: 0, spotify_added: 0, spotify_items: [], spotify_pool_total: SPOTIFY_POOL.length, purged: 0,
      purged_titles: [], errors: [],
    };
  }
  discoveryInFlight = true;
  try {
    return await runDiscoveryInner(db, options, mode);
  } finally {
    discoveryInFlight = false;
  }
}

async function runDiscoveryInner(db, options, mode) {
  const preset = RUN_MODES[mode];
  const fetchImpl = options.fetchImpl || fetch;
  const capPerSource = options.capPerSource ?? preset.capPerSource;
  const capTotal = options.capTotal ?? preset.capTotal;
  const algorithm = options.algorithm || (db.getSettings ? ((await db.getSettings().catch(() => ({}))).algorithm || {}) : {});
  let tasteProfile = options.tasteProfile || null;
  if (!tasteProfile && db.founderTasteSignals) {
    const signals = await db.founderTasteSignals(
      options.founderEmail || process.env.FOUNDER_EMAIL || 'endelchristian7@gmail.com'
    ).catch(() => null);
    if (signals) tasteProfile = buildFounderTaste(signals, algorithm.taste || {}, options.now);
  }
  const disabledCategories = new Set(Array.isArray(algorithm.disabled_categories) ? algorithm.disabled_categories : []);
  let allowedCategories = options.categories ?? preset.categories;
  if (disabledCategories.size) {
    allowedCategories = (allowedCategories || CATEGORIES).filter((c) => !disabledCategories.has(c));
  }
  await db.seedDiscoverySources(SEED_SOURCES);
  if (db.disableDiscoverySourcesByHandle) {
    await db.disableDiscoverySourcesByHandle(DISABLED_SOURCE_HANDLES).catch(() => {});
  }
  const purge = await purgeBlockedDiscoveryPosts(db).catch(() => ({ purged: 0, titles: [] }));
  await backfillCategories(db).catch(() => 0);
  // Reserve this run's Spotify slot only when an unposted pool item
  // exists; an exhausted pool returns the full cap to videos.
  const spotifyPerRun = algorithm.spotify_enabled === false ? 0
    : Math.max(0, options.spotifyPerRun ?? preset.spotifyPerRun ?? 0);
  const spotifyNext = spotifyPerRun > 0 && capTotal > 0
    ? await nextSpotifyPoolItem(db, SPOTIFY_POOL, tasteProfile).catch(() => null)
    : null;
  const spotifySlots = spotifyNext ? Math.min(spotifyPerRun, capTotal) : 0;
  const youtubeCap = Math.max(0, capTotal - spotifySlots);
  const allSources = (await db.listDiscoverySources()).filter(
    (src) => src.platform === 'youtube' && src.enabled && src.external_id
  );
  const schedule = discoverySchedule(options.env || process.env);
  const rotationIndex =
    options.rotationIndex ??
    Math.floor((options.now ?? Date.now()) / (schedule.mediaMinutes * 60 * 1000));
  const rotate = options.rotateSources ?? preset.rotateSources;
  const sources = rotate
    ? rotateSources(allSources, rotationIndex, options.sourceWindow ?? preset.sourceWindow)
    : allSources;
  const summary = {
    mode, cap_total: capTotal, cap_per_source: capPerSource,
    sources: sources.length, sources_total: allSources.length,
    sources_checked: sources.map((src) => src.handle),
    rotation_index: rotate ? rotationIndex : null,
    checked: 0, added: 0, youtube_added: 0, skipped: 0,
    spotify_seeded: 0, spotify_added: 0, spotify_items: [],
    spotify_pool_total: SPOTIFY_POOL.length,
    spotify_pool_exhausted: spotifyPerRun > 0 && !spotifyNext,
    purged: purge.purged, purged_titles: purge.titles, errors: [],
    taste: tasteProfile ? {
      enabled: tasteProfile.enabled, strength: tasteProfile.strength,
      signals: tasteProfile.totals.signals,
      top_categories: tasteProfile.top_categories.slice(0, 3),
      top_sources: tasteProfile.top_sources.slice(0, 3),
      top_keywords: tasteProfile.top_keywords.slice(0, 5),
      top_languages: tasteProfile.top_languages.slice(0, 3),
    } : null,
  };

  const candidates = [];
  const candidateKeys = new Set();
  for (const source of sources) {
    try {
      const xml = await fetchText(
        fetchImpl,
        `https://www.youtube.com/feeds/videos.xml?channel_id=${encodeURIComponent(source.external_id)}`
      );
      const entries = parseYouTubeRss(xml);
      let taken = 0;
      for (const entry of entries) {
        summary.checked += 1;
        if (!isChristianContent({ ...entry, author_name: entry.author, trust: source.trust, category: source.category })) {
          summary.skipped += 1;
          continue;
        }
        const entryCategory = classifyCategory({
          title: entry.title,
          description: entry.description,
          author_name: entry.author || source.name,
          defaultCategory: source.category,
          platform: 'youtube',
        });
        if (allowedCategories && !allowedCategories.includes(entryCategory)) {
          summary.skipped += 1;
          continue;
        }
        // Dedupe within the run too (same video via two sources).
        if (candidateKeys.has(entry.external_id) || candidateKeys.has(entry.url)) {
          summary.skipped += 1;
          continue;
        }
        if (await db.findDiscoveryItem('youtube', entry.external_id)) {
          summary.skipped += 1;
          continue;
        }
        if (await db.findPostByMediaUrl(entry.url)) {
          summary.skipped += 1;
          continue;
        }
        candidateKeys.add(entry.external_id);
        candidateKeys.add(entry.url);
        const candidate = { entry, source, category: entryCategory };
        candidate.taste_score = tasteProfile ? scoreTasteCandidate(tasteProfile, candidate) : 0;
        candidates.push(candidate);
        taken += 1;
        if (taken >= Math.max(capPerSource, 8)) break;
      }
      await db.recordDiscoveryRun(source.id, null);
    } catch (err) {
      summary.errors.push({ source: source.handle, error: err.message });
      await db.recordDiscoveryRun(source.id, err.message).catch(() => {});
    }
  }
  // Newest first with category diversity, capped; insert oldest
  // first so the newest discovered video lands on top of the Feed.
  const perSource = [];
  const bySource = new Map();
  for (const candidate of candidates) {
    const key = candidate.source.id || candidate.source.handle;
    if (!bySource.has(key)) bySource.set(key, []);
    bySource.get(key).push(candidate);
  }
  for (const group of bySource.values()) {
    perSource.push(...selectCandidates(group, capPerSource));
  }
  for (const { entry, source, category } of selectCandidates(perSource, youtubeCap).reverse()) {
    await db.createDiscoveryPost({
      platform: 'youtube',
      external_id: entry.external_id,
      url: entry.url,
      title: entry.title,
      author_name: entry.author || source.name,
      image_url: entry.thumbnail,
      source_id: source.id,
      category,
    });
    summary.added += 1;
    summary.youtube_added += 1;
  }
  // Spotify rotation last, so the song/playlist lands on top of the
  // Feed/Media for this run. Counts inside capTotal (see RUN_MODES).
  if (spotifySlots > 0) {
    const shared = await rotateSpotifyPool(db, spotifySlots, SPOTIFY_POOL, tasteProfile).catch(() => []);
    summary.spotify_items = shared.map((item) => ({
      type: item.type, id: item.id, title: item.title,
      author_name: item.author_name, category: item.category,
      url: spotifyPoolUrl(item), embed_url: spotifyEmbedUrl(item),
    }));
    summary.spotify_added = shared.length;
    summary.spotify_seeded = shared.length;
    summary.added += shared.length;
  }
  return summary;
}

/**
 * Two-cadence scheduler (Endel, 2026-12-16): Feed every 1 hour
 * (small run), Media every 10 minutes (tiny rotating run). A media
 * run also happens shortly after startup so a redeploy shares fresh
 * content same day. Runs never overlap: a tick during a run is
 * skipped, and runDiscovery itself refuses concurrent runs.
 * Timers are injectable for tests. Returns { feedHours, mediaHours,
 * mediaMinutes, timers, tick }.
 */
function startDiscoveryScheduler(db, options = {}) {
  const env = options.env || process.env;
  const schedule = discoverySchedule(env);
  const run = options.run || ((mode) => runDiscovery(db, { mode }));
  const log = options.log || ((msg) => console.log(msg));
  const logError = options.logError || ((msg) => console.error(msg));
  const setTimeoutImpl = options.setTimeoutImpl || setTimeout;
  const setIntervalImpl = options.setIntervalImpl || setInterval;
  const startupDelayMs = options.startupDelayMs ?? 30 * 1000;
  let running = false;
  const lastRun = { feed: Date.now(), media: Date.now() };
  const tick = (mode) => { lastRun[mode] = Date.now();
    if (running) return Promise.resolve(null);
    running = true;
    return Promise.resolve()
      .then(() => run(mode))
      .then(async (summary) => {
        if (summary && !summary.already_running && options.syncSocials !== false && db.listFounderSocialAccounts) {
          const social = await syncFounderSocials(db, { autoOnly: true, limit: mode === 'feed' ? 2 : 1 }).catch(() => null);
          if (social && social.added) log(`Founder social sync: ${social.added} shared`);
        }
        if (summary && !summary.already_running) {
          log(
            `Discovery ${mode} run: ${summary.added} added, ${summary.skipped} skipped, ` +
              `${summary.errors.length} source errors`
          );
        }
        return summary;
      })
      .catch((err) => {
        logError(`Discovery ${mode} run failed: ${err.message}`);
        return null;
      })
      .finally(() => {
        running = false;
      });
  };
  // ChristMind algorithm settings (DB, env-independent): a minute
  // checker honors founder-set cadences without a redeploy; the
  // original env timers remain as the baseline cadence.
  const checkDue = async () => {
    try {
      const settings = db.getSettings ? await db.getSettings() : {};
      const algo = settings.algorithm || {};
      const feedMin = positiveNumber(algo.feed_minutes) || schedule.feedMinutes;
      const mediaMin = positiveNumber(algo.media_minutes) || schedule.mediaMinutes;
      const now = Date.now();
      if (now - lastRun.media >= mediaMin * 60 * 1000) await tick('media');
      else if (now - lastRun.feed >= feedMin * 60 * 1000) await tick('feed');
    } catch (err) { logError(`Discovery schedule check failed: ${err.message}`); }
  };
  const timers = [
    setTimeoutImpl(() => tick('media'), startupDelayMs),
    setIntervalImpl(() => tick('feed'), schedule.feedMinutes * 60 * 1000),
    setIntervalImpl(() => tick('media'), schedule.mediaMinutes * 60 * 1000),
    setIntervalImpl(checkDue, 60 * 1000),
  ];
  for (const timer of timers) {
    if (timer && typeof timer.unref === 'function') timer.unref();
  }
  return {
    feedHours: schedule.feedHours,
    mediaHours: schedule.mediaHours,
    mediaMinutes: schedule.mediaMinutes,
    timers,
    tick,
    checkDue,
  };
}

// ---- Curated intake: social reels, Spotify, Amazon Music ----

const SPOTIFY_TYPES = ['playlist', 'track', 'album', 'episode', 'show', 'artist'];

function detectSocialLink(rawUrl) {
  let url;
  try {
    url = new URL(rawUrl);
  } catch {
    return null;
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
  const host = url.hostname.toLowerCase().replace(/^(www\.|m\.)/, '');
  const path = url.pathname;
  let match;
  if (host === 'open.spotify.com' || host === 'spotify.com') {
    match = new RegExp(
      `^/(?:intl-[a-z]{2}(?:-[a-z]{2})?/)?(?:embed/)?(${SPOTIFY_TYPES.join('|')})/([A-Za-z0-9]{22})(?:/|$)`
    ).exec(path);
    if (match) {
      const type = match[1];
      const id = match[2];
      return {
        platform: 'spotify',
        external_id: `${type}:${id}`,
        url: `https://open.spotify.com/${type}/${id}`,
        embed_url: `https://open.spotify.com/embed/${type}/${id}`,
        spotify_type: type,
      };
    }
    return null;
  }
  if (/^music\.amazon\.(com|ca|co\.uk|de|fr|es|it|com\.br|com\.mx|in|co\.jp|com\.au)$/.test(host)) {
    match = /^\/(albums|tracks|playlists|artists|podcasts|episodes)\/([A-Za-z0-9_-]+)/.exec(path);
    if (match) {
      return {
        platform: 'amazon-music',
        external_id: `${match[1]}:${match[2]}`,
        url: `https://${host}/${match[1]}/${match[2]}`,
        embed_url: null,
      };
    }
    return null;
  }
  if (host === 'instagram.com' || host === 'instagr.am') {
    match = /^\/(?:reel|reels|p|tv)\/([A-Za-z0-9_-]+)/.exec(path);
    if (match) return { platform: 'instagram', external_id: match[1], url: url.toString() };
  }
  if (host === 'tiktok.com' || host === 'vm.tiktok.com' || host === 'vt.tiktok.com') {
    match = /\/video\/(\d+)/.exec(path);
    return {
      platform: 'tiktok',
      external_id: match ? match[1] : path.replace(/\//g, ''),
      url: url.toString(),
    };
  }
  if (host === 'facebook.com' || host === 'fb.watch' || host === 'fb.com') {
    if (host === 'fb.watch' || /\/(?:videos?|reel|watch|share\/v|posts|photo|permalink)\b/.test(path) || url.searchParams.get('v')) {
      return {
        platform: 'facebook',
        external_id: url.searchParams.get('v') || path.replace(/\//g, ''),
        url: url.toString(),
      };
    }
  }
  if (host === 'youtube.com' || host === 'youtu.be') {
    match = /[?&]v=([A-Za-z0-9_-]{6,})/.exec(url.search) || /^\/(?:shorts|live|embed)\/([A-Za-z0-9_-]{6,})/.exec(path) || (host === 'youtu.be' ? /^\/([A-Za-z0-9_-]{6,})/.exec(path) : null);
    if (match) return { platform: 'youtube', external_id: match[1], url: `https://www.youtube.com/watch?v=${match[1]}` };
  }
  return null;
}

/**
 * Validate an approved link through the official oEmbed endpoint where
 * one is publicly available (YouTube, TikTok, Spotify). Returns
 * { ok, validation, title, author_name, thumbnail } — validation is
 * 'oembed' when the platform confirmed the content, 'pattern' when
 * only the link shape could be checked (Meta oEmbed needs a token;
 * Amazon Music has no public oEmbed endpoint, probed 2026-12-16).
 */
async function validateSocialLink(link, options = {}) {
  const fetchImpl = options.fetchImpl || fetch;
  const base = { ok: false, validation: 'pattern', title: null, author_name: null, thumbnail: null };
  try {
    if (link.platform === 'spotify') {
      const res = await fetchImpl(
        `https://open.spotify.com/oembed?url=${encodeURIComponent(link.url)}`,
        { signal: AbortSignal.timeout(15000) }
      );
      if (!res.ok) return { ...base, error: `Spotify oEmbed HTTP ${res.status}` };
      const data = await res.json();
      return {
        ok: true,
        validation: 'oembed',
        title: data.title || null,
        author_name: null,
        thumbnail: data.thumbnail_url || null,
        embed_url: link.embed_url,
      };
    }
    if (link.platform === 'amazon-music') {
      // No public Amazon Music oEmbed endpoint exists; the link is
      // pattern-validated and shared as a link card, reported honestly.
      return { ...base, ok: true };
    }
    if (link.platform === 'tiktok') {
      const res = await fetchImpl(
        `https://www.tiktok.com/oembed?url=${encodeURIComponent(link.url)}`,
        { signal: AbortSignal.timeout(15000) }
      );
      if (!res.ok) return { ...base, error: `TikTok oEmbed HTTP ${res.status}` };
      const data = await res.json();
      return {
        ok: true,
        validation: 'oembed',
        title: data.title || null,
        author_name: data.author_name || null,
        thumbnail: data.thumbnail_url || null,
      };
    }
    if (link.platform === 'instagram' || link.platform === 'facebook') {
      const token = process.env.META_OEMBED_TOKEN;
      if (!token) {
        return { ...base, ok: true };
      }
      const kind = link.platform === 'instagram' ? 'instagram_oembed' : 'oembed';
      const res = await fetchImpl(
        `https://graph.facebook.com/v19.0/${kind}?url=${encodeURIComponent(link.url)}&access_token=${encodeURIComponent(token)}`,
        { signal: AbortSignal.timeout(15000) }
      );
      if (!res.ok) return { ...base, error: `Meta oEmbed HTTP ${res.status}` };
      const data = await res.json();
      return {
        ok: true,
        validation: 'oembed',
        title: data.title || null,
        author_name: data.author_name || null,
        thumbnail: data.thumbnail_url || null,
      };
    }
    if (link.platform === 'youtube') {
      const res = await fetchImpl(
        `https://www.youtube.com/oembed?url=${encodeURIComponent(link.url)}&format=json`,
        { signal: AbortSignal.timeout(15000) }
      );
      if (!res.ok) return { ...base, error: `YouTube oEmbed HTTP ${res.status}` };
      const data = await res.json();
      return {
        ok: true,
        validation: 'oembed',
        title: data.title || null,
        author_name: data.author_name || null,
        thumbnail: data.thumbnail_url || null,
      };
    }
  } catch (err) {
    return { ...base, error: err.message };
  }
  return base;
}


// ---- Founder taste learning (Endel, 2026-12-19) ----
// The algorithm learns from what Endel himself Likes / Amens /
// Saves / comments on. Signals are read live from his account, so
// removing a Like or deleting a comment relearns the profile.
// Manual boosts/mutes and reset live in settings.algorithm.taste.
const TASTE_STOPWORDS = new Set(('the and for with this that from your you are was were will would can could should have has had not but all any our out who whom what when where which while into over under more most other some such only own same than too very just about after before between through during each few both doing done because until per via www com https http youtube video videos watch live official channel ministry ministries church jesus christ god lord bible faith prayer worship praise gospel christian christians amen hallelujah glory holy spirit le la les des une un du de au aux et en dans pour avec sur qui que est sont pas plus par ce cette ces il elle nous vous ils elles mon ma mes ton ta tes son sa ses el los las una uno del en y o a con por para que es se su al lo como mas pero sus le ya este esta esto eu o a os as um uma do da dos das em no na nos nas por pelo pela para com sem que e se seu sua seus suas ao aos mais como mas foi ser sao').split(/\s+/));
const LANGUAGE_WORDS = {
  en: ['the','and','with','your','you','for','this','that','from','heart','life','love','hope','strength','prayer','worship','song'],
  fr: ['le','la','les','des','une','dans','pour','avec','dieu','seigneur','foi','priere','louange','amour','esperance','coeur','vie'],
  es: ['el','la','los','las','una','para','con','dios','senor','fe','oracion','alabanza','amor','esperanza','corazon','vida'],
  pt: ['o','a','os','as','uma','para','com','deus','senhor','fe','oracao','louvor','amor','esperanca','coracao','vida'],
};
function tasteTokens(text) {
  return normalize(text).replace(/[^a-z0-9 ]/g, ' ').split(/\s+/)
    .filter((w) => w.length >= 3 && !TASTE_STOPWORDS.has(w) && !/^\d+$/.test(w));
}
function detectTasteLanguage(text) {
  const words = new Set(normalize(text).replace(/[^a-z0-9 ]/g, ' ').split(/\s+/).filter(Boolean));
  let best = null; let bestScore = 0;
  for (const [lang, list] of Object.entries(LANGUAGE_WORDS)) {
    const score = list.reduce((n, w) => n + (words.has(w) ? 1 : 0), 0);
    if (score > bestScore) { best = lang; bestScore = score; }
  }
  return bestScore >= 2 ? best : null;
}
function tasteWeightMap(value) {
  const out = {};
  if (Array.isArray(value)) {
    for (const item of value) {
      const key = normalize(item).trim();
      if (key) out[key] = 1;
    }
  } else if (value && typeof value === 'object') {
    for (const [k, v] of Object.entries(value)) {
      const key = normalize(k).trim();
      const n = Number(v);
      if (key && Number.isFinite(n)) out[key] = Math.max(-3, Math.min(3, n));
    }
  }
  return out;
}
function normalizeTasteSettings(raw = {}) {
  const strength = Number(raw.strength);
  return {
    enabled: raw.enabled !== false,
    strength: Number.isFinite(strength) ? Math.max(0, Math.min(3, strength)) : 1,
    reset_at: raw.reset_at || null,
    boost_categories: tasteWeightMap(raw.boost_categories),
    boost_sources: tasteWeightMap(raw.boost_sources),
    boost_keywords: tasteWeightMap(raw.boost_keywords),
    boost_languages: tasteWeightMap(raw.boost_languages),
    muted_categories: Object.keys(tasteWeightMap(raw.muted_categories)),
    muted_sources: Object.keys(tasteWeightMap(raw.muted_sources)),
    muted_keywords: Object.keys(tasteWeightMap(raw.muted_keywords)),
  };
}
function buildFounderTaste(signals = {}, rawSettings = {}, now = Date.now()) {
  const settings = normalizeTasteSettings(rawSettings);
  const resetAt = settings.reset_at ? Date.parse(settings.reset_at) || 0 : 0;
  const maps = { categories: {}, sources: {}, platforms: {}, keywords: {}, languages: {} };
  const totals = { likes: 0, amens: 0, saves: 0, comments: 0, signals: 0, posts: 0 };
  const seenPosts = new Set();
  const add = (map, key, weight) => {
    const k = normalize(key).trim();
    if (k) maps[map][k] = (maps[map][k] || 0) + weight;
  };
  const learn = (row, baseWeight, extraText = '') => {
    if (!row || !row.post_id) return;
    const created = Date.parse(row.created_at || '') || now;
    if (resetAt && created <= resetAt) return;
    const ageDays = Math.max(0, (now - created) / 86400000);
    const weight = baseWeight * Math.pow(0.5, ageDays / 45);
    totals.signals += 1;
    seenPosts.add(row.post_id);
    if (row.category) add('categories', row.category, weight);
    const source = row.source_handle || row.author_name || row.source_name;
    if (source) add('sources', source, weight);
    if (row.author_name) add('sources', row.author_name, weight * 0.7);
    const platform = row.media_platform || row.source_platform;
    if (platform) add('platforms', platform, weight * 0.6);
    const text = `${row.title || ''} ${row.text || ''} ${extraText || ''}`;
    const lang = detectTasteLanguage(text);
    if (lang) add('languages', lang, weight);
    for (const token of new Set(tasteTokens(text)).values()) add('keywords', token, weight * 0.45);
  };
  for (const row of signals.reactions || []) {
    if (row.kind === 'like') totals.likes += 1;
    if (row.kind === 'amen') totals.amens += 1;
    if (row.kind === 'save') totals.saves += 1;
    learn(row, row.kind === 'save' ? 4 : row.kind === 'like' ? 3 : 2);
  }
  for (const row of signals.comments || []) {
    totals.comments += 1;
    learn(row, 2.5, row.comment_text || '');
  }
  totals.posts = seenPosts.size;
  const top = (map, limit = 12) => Object.entries(map)
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, limit).map(([name, weight]) => ({ name, weight: Math.round(weight * 100) / 100 }));
  return {
    enabled: settings.enabled,
    strength: settings.strength,
    settings,
    founder: signals.founder || null,
    totals,
    maps,
    top_categories: top(maps.categories),
    top_sources: top(maps.sources),
    top_platforms: top(maps.platforms),
    top_keywords: top(maps.keywords, 20),
    top_languages: top(maps.languages, 4),
    updated_at: new Date(now).toISOString(),
  };
}
function normalizedMapWeight(map, key) {
  const value = map[normalize(key).trim()] || 0;
  if (!value) return 0;
  const max = Math.max(1, ...Object.values(map));
  return value / max;
}
function scoreTasteCandidate(profile, candidate = {}) {
  if (!profile || !profile.enabled || !profile.strength) return 0;
  const settings = profile.settings || normalizeTasteSettings({});
  const entry = candidate.entry || candidate;
  const source = candidate.source || {};
  const category = normalize(candidate.category || entry.category || '');
  const sourceNames = [source.handle, source.name, entry.author, entry.author_name].filter(Boolean);
  const platform = normalize(source.platform || entry.platform || entry.media_platform || '');
  const text = `${entry.title || ''} ${entry.description || ''} ${entry.text || ''} ${sourceNames.join(' ')}`;
  if (settings.muted_categories.includes(category)) return -100;
  if (sourceNames.some((name) => settings.muted_sources.includes(normalize(name).trim()))) return -100;
  const tokens = new Set(tasteTokens(text));
  if (settings.muted_keywords.some((k) => tokens.has(k) || normalize(text).includes(k))) return -100;
  let score = 0;
  score += normalizedMapWeight(profile.maps.categories, category) * 3;
  score += Math.max(0, ...sourceNames.map((name) => normalizedMapWeight(profile.maps.sources, name))) * 4;
  score += normalizedMapWeight(profile.maps.platforms, platform) * 1.2;
  const lang = detectTasteLanguage(text);
  if (lang) score += normalizedMapWeight(profile.maps.languages, lang) * 1.5;
  let keywordScore = 0;
  for (const token of tokens) keywordScore += normalizedMapWeight(profile.maps.keywords, token);
  score += Math.min(3, keywordScore * 0.55);
  score += (settings.boost_categories[category] || 0) * 2;
  score += Math.max(0, ...sourceNames.map((name) => settings.boost_sources[normalize(name).trim()] || 0)) * 2.5;
  if (lang) score += (settings.boost_languages[lang] || 0) * 1.5;
  for (const [keyword, weight] of Object.entries(settings.boost_keywords)) {
    if (tokens.has(keyword) || normalize(text).includes(keyword)) score += weight;
  }
  return Math.round(score * profile.strength * 1000) / 1000;
}

// ---- Founder social accounts (Endel, 2026-12-19) ----
// Lawful sync only: YouTube public RSS; Spotify public catalog with
// server client credentials when configured; Meta/TikTok official
// APIs only with founder-authorized tokens in Railway variables;
// otherwise direct manual sharing of his own content links through
// official oEmbed/pattern validation. No scraping, no passwords.
const FOUNDER_SOCIAL_PLATFORMS = ['youtube', 'instagram', 'tiktok', 'facebook', 'spotify', 'amazon-music'];
const FOUNDER_SOCIAL_SEEDS = [
  { platform: 'youtube', handle: '@endel_christian', display_name: 'Endel Christian', profile_url: 'https://youtube.com/@endel_christian', external_id: 'UCbO8XtGLWwOrsy8yc5Hb1Rg', account_kind: 'channel', sync_mode: 'rss', auto_share: true, category: 'faith', status: 'linked' },
  { platform: 'instagram', handle: '@endelchris', display_name: 'Endel Chris', profile_url: 'https://www.instagram.com/endelchris', external_id: null, account_kind: 'creator', sync_mode: 'manual', auto_share: false, category: 'faith', status: 'linked' },
  { platform: 'tiktok', handle: '@endel.christian.a', display_name: 'Endel Christian', profile_url: 'https://www.tiktok.com/@endel.christian.a', external_id: null, account_kind: 'creator', sync_mode: 'manual', auto_share: false, category: 'faith', status: 'linked' },
  { platform: 'facebook', handle: 'Endel Achelus', display_name: 'Endel Achelus', profile_url: null, external_id: null, account_kind: 'profile_or_page', sync_mode: 'manual', auto_share: false, category: 'faith', status: 'needs_url' },
  { platform: 'spotify', handle: null, display_name: 'Spotify', profile_url: null, external_id: null, account_kind: 'artist_or_playlist', sync_mode: 'manual', auto_share: false, category: 'worship', status: 'needs_link' },
  { platform: 'amazon-music', handle: null, display_name: 'Amazon Music', profile_url: null, external_id: null, account_kind: 'artist_or_playlist', sync_mode: 'link_only', auto_share: false, category: 'worship', status: 'needs_link' },
];
function socialCapabilities(account, env = process.env) {
  const platform = account && account.platform;
  if (platform === 'youtube') return { auto_sync: Boolean(account.external_id), manual_share: true, mode: account.external_id ? 'rss' : 'manual', note: account.external_id ? 'Public channel RSS auto-sync.' : 'Add the UC channel ID for RSS auto-sync; links can be shared now.' };
  if (platform === 'spotify') {
    const api = Boolean(env.SPOTIFY_CLIENT_ID && env.SPOTIFY_CLIENT_SECRET && account.external_id);
    return { auto_sync: api, manual_share: true, mode: api ? 'public_api' : 'manual', note: api ? 'Spotify public catalog auto-sync.' : 'Share Spotify links now. Artist/playlist auto-sync needs the artist/playlist URL plus SPOTIFY_CLIENT_ID and SPOTIFY_CLIENT_SECRET in Railway.' };
  }
  if (platform === 'instagram') {
    const api = Boolean((env.INSTAGRAM_ACCESS_TOKEN || env.META_ACCESS_TOKEN) && account.external_id);
    return { auto_sync: api, manual_share: true, mode: api ? 'oauth' : 'manual', note: api ? 'Official Instagram API sync.' : 'Share Reel/post links now. Feed auto-sync needs a Creator/Business account and official Instagram authorization token in Railway.' };
  }
  if (platform === 'facebook') {
    const api = Boolean(env.META_ACCESS_TOKEN && account.external_id);
    return { auto_sync: api, manual_share: true, mode: api ? 'oauth' : 'manual', note: api ? 'Official Facebook Page API sync.' : 'Share post/video links now. Auto-sync needs a Facebook Page he manages plus official Meta authorization; a personal profile cannot feed-sync.' };
  }
  if (platform === 'tiktok') {
    const api = Boolean(env.TIKTOK_ACCESS_TOKEN);
    return { auto_sync: api, manual_share: true, mode: api ? 'oauth' : 'manual', note: api ? 'Official TikTok Display API sync.' : 'Share TikTok video links now. Auto-sync needs TikTok Login Kit/Display API approval and token in Railway.' };
  }
  return { auto_sync: false, manual_share: true, mode: 'link_only', note: 'Amazon Music is link-only today; share artist/album/track/playlist links as cards.' };
}
async function shareFounderSocialItem(db, account, item, options = {}) {
  const title = item.title || null;
  const author = item.author_name || account.display_name || account.handle || 'Endel Christian';
  if (isBlockedContent({ title, description: item.description, author_name: author })) {
    return { added: 0, skipped: 1, blocked: 1, error: 'Blocked by the platform content rule.' };
  }
  if (await db.findDiscoveryItem(item.platform, item.external_id)) return { added: 0, skipped: 1, duplicate: true };
  if (await db.findPostByMediaUrl(item.url)) return { added: 0, skipped: 1, duplicate: true };
  const category = normalizeStoredCategory(options.category || account.category) ||
    classifyCategory({ title, description: item.description, author_name: author, platform: item.platform, defaultCategory: account.category });
  const post = await db.createDiscoveryPost({
    platform: item.platform,
    external_id: item.external_id,
    url: item.url,
    title,
    author_name: author,
    image_url: item.image_url || item.thumbnail || null,
    source_id: null,
    category,
    source: 'founder-social',
    user_id: options.userId || null,
    destinations: account.destinations || ['feed', 'community', 'media'],
  });
  return { added: 1, skipped: 0, post };
}
async function shareFounderSocialLink(db, account, rawUrl, options = {}) {
  const link = detectSocialLink(rawUrl);
  if (!link) return { added: 0, skipped: 1, error: 'That link is not a supported social content link.' };
  if (link.platform !== account.platform) {
    return { added: 0, skipped: 1, error: `That is a ${link.platform} link, not ${account.platform}.` };
  }
  const validated = await validateSocialLink(link, options);
  if (!validated.ok) return { added: 0, skipped: 1, error: validated.error || 'The platform could not validate this link.' };
  return shareFounderSocialItem(db, account, {
    platform: link.platform,
    external_id: link.external_id,
    url: link.url,
    title: options.title || validated.title || null,
    author_name: validated.author_name || account.display_name || account.handle,
    image_url: validated.thumbnail || null,
  }, options);
}
async function fetchJson(fetchImpl, url, options = {}) {
  const res = await fetchImpl(url, { ...options, signal: AbortSignal.timeout(15000) });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}
async function syncFounderSocialAccount(db, account, options = {}) {
  const fetchImpl = options.fetchImpl || fetch;
  const env = options.env || process.env;
  const limit = Math.max(1, Math.min(20, Number(options.limit || 5)));
  const links = Array.isArray(options.links) ? options.links : (options.url ? [options.url] : []);
  let added = 0; let skipped = 0; const posts = []; const errors = [];
  for (const link of links.slice(0, 20)) {
    const result = await shareFounderSocialLink(db, account, link, options);
    added += result.added || 0; skipped += result.skipped || 0;
    if (result.post) posts.push(result.post);
    if (result.error) errors.push(result.error);
  }
  if (links.length) {
    const result = { platform: account.platform, mode: 'manual', added, skipped, posts, error: errors[0] || null, status: added || !errors.length ? 'linked' : account.status };
    if (db.recordFounderSocialSync) await db.recordFounderSocialSync(account.platform, result).catch(() => {});
    return result;
  }
  const capability = socialCapabilities(account, env);
  if (!capability.auto_sync) {
    const result = { platform: account.platform, mode: capability.mode, added: 0, skipped: 0, needs_setup: true, note: capability.note, error: null, status: account.status };
    if (db.recordFounderSocialSync) await db.recordFounderSocialSync(account.platform, result).catch(() => {});
    return result;
  }
  try {
    let items = [];
    if (account.platform === 'youtube') {
      const xml = await fetchText(fetchImpl, `https://www.youtube.com/feeds/videos.xml?channel_id=${encodeURIComponent(account.external_id)}`);
      items = parseYouTubeRss(xml).slice(0, limit).map((e) => ({
        platform: 'youtube', external_id: e.external_id, url: e.url,
        title: e.title, description: e.description,
        author_name: e.author || account.display_name,
        image_url: e.thumbnail,
      })).reverse();
    } else if (account.platform === 'spotify') {
      const basic = Buffer.from(`${env.SPOTIFY_CLIENT_ID}:${env.SPOTIFY_CLIENT_SECRET}`).toString('base64');
      const tokenData = await fetchJson(fetchImpl, 'https://accounts.spotify.com/api/token', {
        method: 'POST',
        headers: { Authorization: `Basic ${basic}`, 'Content-Type': 'application/x-www-form-urlencoded' },
        body: 'grant_type=client_credentials',
      });
      const headers = { Authorization: `Bearer ${tokenData.access_token}` };
      const [kind, id] = String(account.external_id).split(':');
      if (kind === 'artist') {
        const data = await fetchJson(fetchImpl, `https://api.spotify.com/v1/artists/${encodeURIComponent(id)}/albums?include_groups=album,single&limit=${limit}`, { headers });
        items = (data.items || []).map((a) => ({
          platform: 'spotify', external_id: `album:${a.id}`,
          url: a.external_urls && a.external_urls.spotify,
          title: a.name, author_name: (a.artists || []).map((x) => x.name).join(', ') || account.display_name,
          image_url: a.images && a.images[0] && a.images[0].url,
        })).filter((x) => x.url).reverse();
      } else if (kind === 'playlist') {
        const data = await fetchJson(fetchImpl, `https://api.spotify.com/v1/playlists/${encodeURIComponent(id)}/tracks?limit=${limit}`, { headers });
        items = (data.items || []).map((row) => row.track).filter(Boolean).map((t) => ({
          platform: 'spotify', external_id: `track:${t.id}`,
          url: t.external_urls && t.external_urls.spotify,
          title: t.name, author_name: (t.artists || []).map((x) => x.name).join(', ') || account.display_name,
          image_url: t.album && t.album.images && t.album.images[0] && t.album.images[0].url,
        })).filter((x) => x.url).reverse();
      } else {
        throw new Error('Spotify auto-sync needs an artist or playlist URL.');
      }
    } else if (account.platform === 'instagram') {
      const token = env.INSTAGRAM_ACCESS_TOKEN || env.META_ACCESS_TOKEN;
      const id = account.external_id || 'me';
      const data = await fetchJson(fetchImpl, `https://graph.instagram.com/${encodeURIComponent(id)}/media?fields=id,caption,media_type,permalink,media_url,thumbnail_url,timestamp&limit=${limit}&access_token=${encodeURIComponent(token)}`);
      items = (data.data || []).map((m) => ({
        platform: 'instagram', external_id: String(m.id), url: m.permalink,
        title: m.caption || null, author_name: account.display_name || account.handle,
        image_url: m.thumbnail_url || m.media_url || null,
      })).filter((x) => x.url).reverse();
    } else if (account.platform === 'facebook') {
      const data = await fetchJson(fetchImpl, `https://graph.facebook.com/v21.0/${encodeURIComponent(account.external_id)}/feed?fields=id,message,permalink_url,created_time,full_picture&limit=${limit}&access_token=${encodeURIComponent(env.META_ACCESS_TOKEN)}`);
      items = (data.data || []).map((m) => ({
        platform: 'facebook', external_id: String(m.id), url: m.permalink_url,
        title: m.message || null, author_name: account.display_name || account.handle,
        image_url: m.full_picture || null,
      })).filter((x) => x.url).reverse();
    } else if (account.platform === 'tiktok') {
      const data = await fetchJson(fetchImpl, 'https://open.tiktokapis.com/v2/video/list/?fields=id,title,video_description,duration,cover_image_url,share_url,embed_link,create_time', {
        method: 'POST',
        headers: { Authorization: `Bearer ${env.TIKTOK_ACCESS_TOKEN}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ max_count: limit }),
      });
      const videos = data.data && data.data.videos ? data.data.videos : [];
      items = videos.map((v) => ({
        platform: 'tiktok', external_id: String(v.id), url: v.share_url || v.embed_link,
        title: v.title || v.video_description || null,
        author_name: account.display_name || account.handle,
        image_url: v.cover_image_url || null,
      })).filter((x) => x.url).reverse();
    }
    for (const item of items) {
      const result = await shareFounderSocialItem(db, account, item, options);
      added += result.added || 0; skipped += result.skipped || 0;
      if (result.post) posts.push(result.post);
      if (result.error) errors.push(result.error);
    }
    const result = { platform: account.platform, mode: capability.mode, added, skipped, checked: items.length, posts, error: errors[0] || null, status: 'linked' };
    if (db.recordFounderSocialSync) await db.recordFounderSocialSync(account.platform, result).catch(() => {});
    return result;
  } catch (err) {
    const result = { platform: account.platform, mode: capability.mode, added, skipped, posts, error: err.message, status: 'error' };
    if (db.recordFounderSocialSync) await db.recordFounderSocialSync(account.platform, result).catch(() => {});
    return result;
  }
}
async function syncFounderSocials(db, options = {}) {
  if (!db.seedFounderSocialAccounts || !db.listFounderSocialAccounts) {
    return { added: 0, skipped: 0, results: [] };
  }
  await db.seedFounderSocialAccounts(FOUNDER_SOCIAL_SEEDS);
  let accounts = await db.listFounderSocialAccounts();
  if (options.autoOnly) accounts = accounts.filter((a) => a.auto_share);
  if (options.platform) accounts = accounts.filter((a) => a.platform === options.platform);
  const results = [];
  for (const account of accounts) {
    results.push(await syncFounderSocialAccount(db, account, options));
  }
  return {
    added: results.reduce((n, r) => n + Number(r.added || 0), 0),
    skipped: results.reduce((n, r) => n + Number(r.skipped || 0), 0),
    results,
  };
}


module.exports = {
  DEFAULT_INTERVAL_HOURS,
  DEFAULT_FEED_INTERVAL_HOURS,
  DEFAULT_MEDIA_INTERVAL_HOURS,
  DEFAULT_MEDIA_INTERVAL_MINUTES,
  FEED_CATEGORIES,
  MEDIA_SOURCE_WINDOW,
  RUN_MODES,
  discoverySchedule,
  discoveryIntervalHours,
  discoveryScheduleHours,
  startDiscoveryScheduler,
  rotateSources,
  selectCandidates,
  CATEGORIES,
  LIBRARY_CATEGORIES,
  CATEGORY_ALIASES,
  resolveCategoryFilter,
  normalizeStoredCategory,
  CATEGORY_KEYWORDS,
  SEED_SOURCES,
  SEED_SPOTIFY_ITEMS,
  SPOTIFY_POOL,
  spotifyPoolUrl,
  spotifyEmbedUrl,
  nextSpotifyPoolItem,
  rotateSpotifyPool,
  KEYWORDS,
  BLOCKLIST,
  POSITIVE_KEYWORDS,
  DISABLED_SOURCE_HANDLES,
  isBlockedContent,
  hasPositiveChristianSignal,
  normalize,
  matchesKeyword,
  purgeBlockedDiscoveryPosts,
  isChristianContent,
  classifyCategory,
  parseYouTubeRss,
  runDiscovery,
  backfillCategories,
  seedSpotifyItems,
  detectSocialLink,
  validateSocialLink,
  normalizeTasteSettings,
  buildFounderTaste,
  scoreTasteCandidate,
  detectTasteLanguage,
  tasteTokens,
  FOUNDER_SOCIAL_PLATFORMS,
  FOUNDER_SOCIAL_SEEDS,
  socialCapabilities,
  shareFounderSocialLink,
  syncFounderSocialAccount,
  syncFounderSocials,
};
