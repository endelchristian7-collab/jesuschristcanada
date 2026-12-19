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
async function nextSpotifyPoolItem(db, pool = SPOTIFY_POOL) {
  for (const item of pool) {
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
async function rotateSpotifyPool(db, limit = 1, pool = SPOTIFY_POOL) {
  const shared = [];
  while (shared.length < limit) {
    const item = await nextSpotifyPoolItem(db, pool);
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
  const sorted = [...candidates].sort((a, b) =>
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
    ? await nextSpotifyPoolItem(db).catch(() => null)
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
        candidates.push({ entry, source, category: entryCategory });
        taken += 1;
        if (taken >= capPerSource) break;
      }
      await db.recordDiscoveryRun(source.id, null);
    } catch (err) {
      summary.errors.push({ source: source.handle, error: err.message });
      await db.recordDiscoveryRun(source.id, err.message).catch(() => {});
    }
  }
  // Newest first with category diversity, capped; insert oldest
  // first so the newest discovered video lands on top of the Feed.
  for (const { entry, source, category } of selectCandidates(candidates, youtubeCap).reverse()) {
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
    const shared = await rotateSpotifyPool(db, spotifySlots).catch(() => []);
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
      .then((summary) => {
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
};
