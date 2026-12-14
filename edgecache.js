'use strict';

// Cloudflare edge cache for public pages. Visitors who have no login or saved choice (search engines, bots, a crowd arriving from a
// video) all get the same page, so one copy kept for a few minutes answers them without any database read.
// Only the Worker uses this (worker.mjs); the Node server does not cache.

const TTL_SECONDS = 180;

// Pages that look the same for every anonymous visitor.
const PAGE_RE = /^\/($|network\/[a-z0-9_-]+(\/[a-z0-9_-]+)?$|city\/[a-z0-9_-]+$|new$|type\/[a-z0-9_-]+$|under\/\d+$|u\/\d+$|articles(\/[a-z0-9_-]+)?$|about$|faq$|privacy$|terms$|contact$|sitemap\.xml$)/;
// Only these address parameters change what a page shows; any other (ttclid, fbclid, utm_*) is dropped so one page is one cache entry.
const PARAMS = ['q', 'network', 'city', 'page', 'sort', 'starts', 'ends', 'min', 'max', 'pattern'];
// Cookies that do not change a public page's content. Any other cookie (login, language choice) skips the cache.
const FREE_COOKIES = new Set(['lp', 'did']);
const VARY_COOKIES = ['theme', 'ack']; // these two do change the page, so each combination is its own entry

function cookieNames(header) {
  const out = {};
  for (const part of String(header || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = part.slice(i + 1).trim();
  }
  return out;
}

// The cache key for a request, or '' when the request must not be cached.
function keyFor(request) {
  if (request.method !== 'GET') return '';
  const url = new URL(request.url);
  if (!PAGE_RE.test(url.pathname)) return '';
  const cookies = cookieNames(request.headers.get('cookie'));
  const names = Object.keys(cookies);
  if (names.some((n) => !FREE_COOKIES.has(n) && !VARY_COOKIES.includes(n))) return '';
  const kept = PARAMS.filter((p) => url.searchParams.has(p)).map((p) => `${p}=${encodeURIComponent(String(url.searchParams.get(p)).slice(0, 40))}`);
  // The two cookies that change the page go into the path (Cloudflare ignores anything after a #).
  const vary = `${cookies.theme === 'dark' ? 'dark' : 'light'}-${cookies.ack === '1' ? 'ack' : 'new'}`;
  return `${url.origin}/__edge/${vary}${url.pathname}?${kept.join('&')}`;
}

// Whether a finished response may be stored: a plain 200 page that sets no cookie and shows nothing personal.
function storable(response) {
  if (response.status !== 200) return false;
  if (response.headers.get('set-cookie')) return false;
  const type = response.headers.get('content-type') || '';
  return /text\/html|application\/xml/.test(type);
}

module.exports = { keyFor, storable, TTL_SECONDS, PAGE_RE, PARAMS };
