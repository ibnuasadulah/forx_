// quickpro-feed.js — auto-update artikel dari QuickPro (Node.js 18+, tanpa Express)
// Dipakai di server.js: QP.getArticles() untuk endpoint /api/quickpro-articles, QP.start() saat server berjalan.
const fs = require('fs/promises');
const path = require('path');
const cheerio = require('cheerio');

const BASE = 'https://www.quickpro.co.id';
const LIST_URL = BASE + '/blog/newest';
const CACHE_FILE = path.join(__dirname, 'data', 'quickpro-articles.json');
const REFRESH_MS = 60 * 60 * 1000; // cek tiap 1 jam
const MAX_ARTICLES = 12;           // jumlah artikel yang ditampilkan
// Identitas fetcher (memakai SITE_URL dari .env bila ada)
const UA = `FOR-X-ArticleFeed/1.0 (+${process.env.SITE_URL || 'https://for-x.local'})`;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function fetchHtml(url) {
  const res = await fetch(url, {
    headers: { 'User-Agent': UA, Accept: 'text/html' },
    signal: AbortSignal.timeout(15000),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status} untuk ${url}`);
  return res.text();
}

// Ambil link artikel dari halaman daftar: /blog/<kategori>/<slug>
function parseListing(html) {
  const $ = cheerio.load(html);
  const seen = new Set();
  const links = [];
  $('a[href]').each((_, el) => {
    let u;
    try { u = new URL($(el).attr('href'), BASE); } catch { return; }
    if (u.origin !== BASE) return;
    const parts = u.pathname.split('/').filter(Boolean);
    if (parts[0] !== 'blog' || parts.length !== 3) return;
    if (['newest', 'page'].includes(parts[1])) return;
    const url = BASE + u.pathname;
    if (!seen.has(url)) { seen.add(url); links.push(url); }
  });
  return links;
}

// Ambil judul, ringkasan, gambar, tanggal dari meta tag halaman artikel
function parseArticle(html, url) {
  const $ = cheerio.load(html);
  const meta = (n) =>
    $(`meta[property="${n}"]`).attr('content') || $(`meta[name="${n}"]`).attr('content') || '';
  const title = (meta('og:title') || $('title').text()).replace(/\s*\|\s*QuickPro\s*$/i, '').trim();
  return {
    url,
    title,
    description: meta('og:description') || meta('description'),
    image: meta('og:image'),
    category: url.split('/')[4] || '',
    publishedAt: meta('article:published_time') || '',
  };
}

async function readCache() {
  try { return JSON.parse(await fs.readFile(CACHE_FILE, 'utf8')); }
  catch { return { updatedAt: null, articles: [] }; }
}

let running = false;
async function refresh() {
  if (running) return;
  running = true;
  try {
    const cache = await readCache();
    const known = new Map(cache.articles.map((a) => [a.url, a]));
    const links = parseListing(await fetchHtml(LIST_URL)).slice(0, MAX_ARTICLES);
    if (!links.length) throw new Error('Tidak ada link artikel ditemukan (struktur halaman berubah?)');

    const articles = [];
    for (const url of links) {
      if (known.has(url)) { articles.push(known.get(url)); continue; }
      try {
        articles.push(parseArticle(await fetchHtml(url), url));
        await sleep(700); // pelan-pelan, jangan membebani server QuickPro
      } catch (e) { console.warn('[quickpro-feed] lewati', url, e.message); }
    }
    if (articles.length) {
      await fs.mkdir(path.dirname(CACHE_FILE), { recursive: true });
      await fs.writeFile(CACHE_FILE, JSON.stringify({ updatedAt: new Date().toISOString(), articles }, null, 2));
      console.log(`[quickpro-feed] ${articles.length} artikel tersimpan`);
    }
  } catch (e) {
    console.error('[quickpro-feed] gagal update, cache lama tetap dipakai:', e.message);
  } finally {
    running = false;
  }
}

async function getArticles() { return readCache(); }

let timer = null;
function start() {
  if (timer) return;
  refresh();                                   // saat server start
  timer = setInterval(refresh, REFRESH_MS);    // lalu otomatis tiap jam
  timer.unref();
}

module.exports = { start, getArticles, refresh, parseListing, parseArticle };
