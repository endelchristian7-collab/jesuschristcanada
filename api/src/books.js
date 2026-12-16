'use strict';

/**
 * Curated Christian books for GET /api/books.
 *
 * Endel's book is always first and is never removed. The rest are
 * public-domain classics with lawful free read links (Project Gutenberg /
 * Christian Classics Ethereal Library), each verified live (HTTP 200 with
 * the expected title) on 2026-12-16. Covers are typographic data only
 * (title/author/colours) — no copyrighted cover art.
 *
 * Rotation: the featured order of the classics rotates deterministically
 * on the same 10-minute cycle as media discovery (time bucket =
 * floor(now / 10min), following DISCOVERY_MEDIA_INTERVAL_MINUTES /
 * legacy hour overrides via discovery.discoverySchedule), so every
 * visitor sees the same order within a cycle and the shelf feels
 * fresh each cycle. Endel's book is always first. Dedupe is by id.
 */

const { discoverySchedule } = require('./discovery');

const ROTATION_MINUTES = 10;
const ROTATION_HOURS = ROTATION_MINUTES / 60;

function rotationMinutes(env = process.env) {
  return discoverySchedule(env).mediaMinutes;
}

const BOOKS = [
  {
    id: 'endel-jesus-revelation',
    title: 'Jésus, révélation de la connaissance de Dieu',
    author: 'Endel E Christian Achelus',
    description:
      'Le livre du fondateur de la plateforme JESUS : découvrir Jésus, la révélation de la connaissance de Dieu.',
    category: 'faith',
    language: 'fr',
    read_url: 'https://share.google/WkhPDD7YIzfEFUOED',
    source: 'Endel E Christian Achelus',
    cover: { color: '#9E0A1F', accent: '#FFFFFF' },
    founder: true,
  },
  {
    id: 'pilgrims-progress',
    title: "The Pilgrim's Progress",
    author: 'John Bunyan',
    description:
      'The beloved allegory of Christian\'s journey from the City of Destruction to the Celestial City.',
    category: 'faith',
    language: 'en',
    read_url: 'https://www.gutenberg.org/ebooks/131',
    source: 'Project Gutenberg',
    cover: { color: '#1F4E5F', accent: '#F5E9C9' },
  },
  {
    id: 'imitation-of-christ',
    title: 'The Imitation of Christ',
    author: 'Thomas à Kempis',
    description:
      'A timeless devotional classic on following Jesus with humility, prayer and a surrendered heart.',
    category: 'worship',
    language: 'en',
    read_url: 'https://www.gutenberg.org/ebooks/1653',
    source: 'Project Gutenberg',
    cover: { color: '#5B2A86', accent: '#F2E6FF' },
  },
  {
    id: 'imitation-de-jesus-christ',
    title: "L'imitation de Jésus-Christ",
    author: 'Thomas à Kempis',
    description:
      'Le classique de la dévotion chrétienne, en français : suivre Jésus dans l\'humilité et la prière.',
    category: 'worship',
    language: 'fr',
    read_url: 'https://www.gutenberg.org/ebooks/57824',
    source: 'Project Gutenberg',
    cover: { color: '#7A3B2E', accent: '#FFE9D6' },
  },
  {
    id: 'morning-and-evening',
    title: 'Morning and Evening: Daily Readings',
    author: 'Charles H. Spurgeon',
    description:
      'Spurgeon\'s daily devotions for morning and evening — encouragement from the Word for every day.',
    category: 'encouragement',
    language: 'en',
    read_url: 'https://www.ccel.org/ccel/spurgeon/morneve.html',
    source: 'Christian Classics Ethereal Library',
    cover: { color: '#B7791F', accent: '#FFF3D6' },
  },
  {
    id: 'practice-of-the-presence-of-god',
    title: 'The Practice of the Presence of God',
    author: 'Brother Lawrence',
    description:
      'Learning to walk with God in every moment of ordinary life, from a humble kitchen monk.',
    category: 'worship',
    language: 'en',
    read_url: 'https://www.gutenberg.org/ebooks/5657',
    source: 'Project Gutenberg',
    cover: { color: '#2E6B4F', accent: '#E2F4E8' },
  },
  {
    id: 'confessions-augustine',
    title: 'The Confessions of St. Augustine',
    author: 'Augustine of Hippo',
    description:
      'Augustine\'s searching autobiography of restlessness, conversion and praise: "Our heart is restless until it rests in You."',
    category: 'faith',
    language: 'en',
    read_url: 'https://www.gutenberg.org/ebooks/3296',
    source: 'Project Gutenberg',
    cover: { color: '#34495E', accent: '#E8EEF4' },
  },
  {
    id: 'foxes-book-of-martyrs',
    title: "Foxe's Book of Martyrs",
    author: 'John Foxe',
    description:
      'Stories of faithful witnesses who stood for Christ through persecution across the centuries.',
    category: 'faith',
    language: 'en',
    read_url: 'https://www.gutenberg.org/ebooks/22400',
    source: 'Project Gutenberg',
    cover: { color: '#6E1423', accent: '#FBE3E8' },
  },
  {
    id: 'institutes-calvin',
    title: 'Institutes of the Christian Religion (Vol. 1)',
    author: 'John Calvin',
    description:
      'Calvin\'s landmark work on the knowledge of God and of ourselves, and the life of faith.',
    category: 'faith',
    language: 'en',
    read_url: 'https://www.gutenberg.org/ebooks/45001',
    source: 'Project Gutenberg',
    cover: { color: '#3D348B', accent: '#E6E3FF' },
  },
  {
    id: 'ministry-of-intercession',
    title: 'The Ministry of Intercession: A Plea for More Prayer',
    author: 'Andrew Murray',
    description:
      'Andrew Murray\'s call to a life of intercessory prayer for the Church and the world.',
    category: 'encouragement',
    language: 'en',
    read_url: 'https://www.gutenberg.org/ebooks/29296',
    source: 'Project Gutenberg',
    cover: { color: '#0F766E', accent: '#D9F2EE' },
  },
  {
    // Verified live 2026-12-16: Gutenberg page HTTP 200 with this
    // exact title/author.
    id: 'humility-murray',
    title: 'Humility: The Beauty of Holiness',
    author: 'Andrew Murray',
    description:
      'Andrew Murray on humility as the beauty of holiness — the lowly heart where Jesus is exalted.',
    category: 'worship',
    language: 'en',
    read_url: 'https://www.gutenberg.org/ebooks/57121',
    source: 'Project Gutenberg',
    cover: { color: '#4A6741', accent: '#EAF3E4' },
  },
  {
    id: 'absolute-surrender-murray',
    title: 'Absolute Surrender and Other Addresses',
    author: 'Andrew Murray',
    description:
      'Addresses on absolute surrender to God and the fullness of the Holy Spirit, full of faith and hope.',
    category: 'encouragement',
    language: 'en',
    read_url: 'https://www.gutenberg.org/ebooks/19572',
    source: 'Project Gutenberg',
    cover: { color: '#7C4A03', accent: '#FFF1D6' },
  },
];

function rotationBucket(now = Date.now(), env = process.env) {
  return Math.floor(now / (rotationMinutes(env) * 60 * 1000));
}

/**
 * Books in display order for a moment in time: Endel's book first
 * (always), then the classics rotated by the 10-minute bucket.
 * Optional category (or categories list, for library aliases like
 * music -> worship) filter keeps the same rotation in the subset.
 */
function listBooks({ now = Date.now(), category = null, categories = null } = {}) {
  const seen = new Set();
  const deduped = BOOKS.filter((book) => {
    if (seen.has(book.id)) return false;
    seen.add(book.id);
    return true;
  });
  const founder = deduped.filter((b) => b.founder);
  let classics = deduped.filter((b) => !b.founder);
  if (classics.length > 1) {
    const shift = ((rotationBucket(now) % classics.length) + classics.length) % classics.length;
    classics = classics.slice(shift).concat(classics.slice(0, shift));
  }
  let ordered = founder.concat(classics);
  const wanted = categories || (category ? [category] : null);
  if (wanted) ordered = ordered.filter((b) => wanted.includes(b.category));
  return ordered.map((book, index) => ({
    ...book,
    cover: { title: book.title, author: book.author, ...book.cover },
    featured: index === 0,
    order: index + 1,
  }));
}

module.exports = { BOOKS, ROTATION_HOURS, ROTATION_MINUTES, rotationMinutes, rotationBucket, listBooks };
