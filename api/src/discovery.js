'use strict';

/**
 * Christian content discovery engine.
 *
 * Lawful sources only:
 * - YouTube: public channel RSS feeds (no API key, no scraping).
 * - Instagram/Facebook/TikTok: no open search API exists, so discovery works
 *   from a curated registry of approved accounts plus an admin queue of
 *   approved reel links, validated through official oEmbed endpoints where
 *   available (TikTok oEmbed is public; Meta oEmbed needs a token, supplied
 *   via META_OEMBED_TOKEN when available; otherwise the link pattern is
 *   validated and the embed itself is the display mechanism).
 *
 * Discovered items become normal platform posts (source = 'discovery'), so
 * they appear in the Feed and Christian Media gallery with the existing
 * autoplay embed rendering. Dedupe is by (platform, external_id) and by
 * media_url, so a video is never shared twice.
 */

// Verified live 2026-12-16: each YouTube channel_id below returned HTTP 200
// RSS with entries. Maverick City Music's feed returned no entries and is
// therefore not seeded.
const SEED_SOURCES = [
  { platform: 'youtube', handle: '@endel_christian', name: 'Endel Christian', external_id: 'UCbO8XtGLWwOrsy8yc5Hb1Rg', url: 'https://www.youtube.com/@endel_christian', trust: 'owner' },
  { platform: 'youtube', handle: '@hillsongworship', name: 'Hillsong Worship', external_id: 'UC4q12NoPNySbVqwpw4iO5Vg', url: 'https://www.youtube.com/@hillsongworship', trust: 'trusted' },
  { platform: 'youtube', handle: '@elevationworship', name: 'Elevation Worship', external_id: 'UCSf-NCzjwcnXErUBW_qeFvA', url: 'https://www.youtube.com/@elevationworship', trust: 'trusted' },
  { platform: 'youtube', handle: '@bethelmusic', name: 'Bethel Music', external_id: 'UCbertc-gMbkkHuSmg0qwnxw', url: 'https://www.youtube.com/@bethelmusic', trust: 'trusted' },
  { platform: 'youtube', handle: '@tbn', name: 'TBN', external_id: 'UCq1BLq3MpYj0-77WKQPu5Cg', url: 'https://www.youtube.com/@tbn', trust: 'trusted' },
  { platform: 'youtube', handle: '@ElevationChurch', name: 'Elevation Church', external_id: 'UCIQqvZbHSwX0yKNVK1MyYjQ', url: 'https://www.youtube.com/@ElevationChurch', trust: 'trusted' },
  { platform: 'youtube', handle: '@StevenFurtick', name: 'Steven Furtick', external_id: 'UCDDSmXjv5vXqXo6OYuu83CA', url: 'https://www.youtube.com/@StevenFurtick', trust: 'trusted' },
  { platform: 'instagram', handle: '@endelchris', name: 'Endel (Instagram)', external_id: null, url: 'https://www.instagram.com/endelchris', trust: 'owner' },
  { platform: 'tiktok', handle: '@endel.christian.a', name: 'Endel Chris (TikTok)', external_id: null, url: 'https://www.tiktok.com/@endel.christian.a', trust: 'owner' },
  { platform: 'facebook', handle: 'Endel Achelus', name: 'Endel Achelus (Facebook)', external_id: null, url: null, trust: 'owner' },
];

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
  // French
  'dieu', 'seigneur', 'eglise', 'priere', 'louange', 'adoration',
  'evangile', 'saint-esprit', 'temoignage', 'gloire', 'benediction',
  'sauveur', 'foi', 'grace', 'parole de dieu', 'cantique', 'alleluia',
  // Spanish
  'dios', 'senor', 'iglesia', 'oracion', 'alabanza', 'adoracion',
  'evangelio', 'espiritu santo', 'testimonio', 'gloria', 'bendicion',
  'salvador', 'fe', 'gracia', 'biblia', 'cristo',
  // Portuguese
  'deus', 'senhor', 'igreja', 'oracao', 'louvor', 'adoracao',
  'evangelho', 'espirito santo', 'testemunho', 'gloria', 'bencao',
  'salvador', 'fe', 'graca', 'biblia', 'cristo',
];

// Content that never belongs on the platform, even from a trusted source.
const BLOCKLIST = [
  'horoscope', 'astrology', 'tarot', 'psychic', 'casino', 'betting',
  'lottery', 'explicit', 'nsfw',
];

function normalize(text) {
  return String(text || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '');
}

function isChristianContent({ title, description, trust } = {}) {
  const haystack = normalize(`${title || ''} ${description || ''}`);
  if (BLOCKLIST.some((word) => haystack.includes(word))) return false;
  if (KEYWORDS.some((word) => haystack.includes(normalize(word)))) return true;
  // Owner/trusted ministry channels: their uploads are Christian content by
  // source (e.g. a worship song title with no keyword). Untrusted sources
  // must match a keyword.
  return trust === 'owner' || trust === 'trusted';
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

/**
 * One discovery run over enabled YouTube sources.
 * Caps: per source and total, so the Feed grows gently, newest first.
 */
async function runDiscovery(db, options = {}) {
  const fetchImpl = options.fetchImpl || fetch;
  const capPerSource = options.capPerSource ?? 3;
  const capTotal = options.capTotal ?? 12;
  await db.seedDiscoverySources(SEED_SOURCES);
  const sources = (await db.listDiscoverySources()).filter(
    (s) => s.platform === 'youtube' && s.enabled && s.external_id
  );
  const summary = { sources: sources.length, checked: 0, added: 0, skipped: 0, errors: [] };

  const candidates = [];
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
        if (!isChristianContent({ ...entry, trust: source.trust })) {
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
        candidates.push({ entry, source });
        taken += 1;
        if (taken >= capPerSource) break;
      }
      await db.recordDiscoveryRun(source.id, null);
    } catch (err) {
      summary.errors.push({ source: source.handle, error: err.message });
      await db.recordDiscoveryRun(source.id, err.message).catch(() => {});
    }
  }
  // Newest first overall, capped; insert oldest first so the newest
  // discovered video lands on top of the Feed.
  candidates.sort((a, b) =>
    String(b.entry.published_at || '').localeCompare(String(a.entry.published_at || ''))
  );
  for (const { entry, source } of candidates.slice(0, capTotal).reverse()) {
    await db.createDiscoveryPost({
      platform: 'youtube',
      external_id: entry.external_id,
      url: entry.url,
      title: entry.title,
      author_name: entry.author || source.name,
      image_url: entry.thumbnail,
      source_id: source.id,
    });
    summary.added += 1;
  }
  return summary;
}

// ---- Instagram / Facebook / TikTok curated intake ----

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
 * Validate an approved social link through the official oEmbed endpoint
 * where one is publicly available. Returns { ok, validation, title,
 * author_name, thumbnail } — validation is 'oembed' when the platform
 * confirmed the post, 'pattern' when only the link shape could be checked
 * (Meta oEmbed requires a token; set META_OEMBED_TOKEN to enable it).
 */
async function validateSocialLink(link, options = {}) {
  const fetchImpl = options.fetchImpl || fetch;
  const base = { ok: false, validation: 'pattern', title: null, author_name: null, thumbnail: null };
  try {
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
        // Meta oEmbed requires an app token; the public embed script is the
        // display mechanism, so a well-formed public post link is accepted
        // and honestly reported as pattern-validated.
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
  SEED_SOURCES,
  KEYWORDS,
  isChristianContent,
  parseYouTubeRss,
  runDiscovery,
  detectSocialLink,
  validateSocialLink,
};
