// Numbers Market on Cloudflare Workers (free plan). The whole site lives in app.js;
// this file only connects Cloudflare's request/env to it. Database: D1 (binding "DB").
// Static files (style.css, favicon) come from ./public through the "assets" setting.

import config from './config.js';
import app from './app.js';
import d1 from './d1.js';
import sheetfeed from './sheetfeed.js';
import edge from './edgecache.js';

export default {
  // Cloudflare cron (see wrangler.jsonc, every hour): refresh verified advertisers' ads, one old owner ad, and remove year-old ads.
  async scheduled(event, env, execCtx) {
    config.apply(env);
    const store = d1.storeFor(env.DB);
    execCtx.waitUntil(store.maintenance({ force: true }).catch((e) => console.error('scheduled maintenance failed:', e && e.message)));
    execCtx.waitUntil(app.weekly(store).catch((e) => console.error('weekly report failed:', e && e.message)));
    // Twice a day (09:00 and 21:00 Riyadh = SHEET_FEED_HOURS_UTC, default 6,18): pull the owner's sheet list (does nothing unless SHEET_FEED_URL is set; changes ads only when SHEET_FEED_APPLY is true).
    const hour = new Date(event && event.scheduledTime ? event.scheduledTime : Date.now()).getUTCHours();
    if (config.sheetFeedHoursUtc.includes(hour)) execCtx.waitUntil(sheetfeed.run(store, config).catch((e) => console.error('sheet feed failed:', e && e.message)));
  },

  async fetch(request, env, execCtx) {
    config.apply(env);
    // Public pages for visitors with no login: answered from Cloudflare's cache when a copy is less than a few minutes old.
    const cache = typeof caches !== 'undefined' && caches.default ? caches.default : null;
    const key = cache ? edge.keyFor(request) : '';
    let cacheReq = null;
    if (key) {
      try {
        cacheReq = new Request(key);
        const hit = await cache.match(cacheReq);
        if (hit) {
          const out = new Response(hit.body, hit);
          out.headers.set('Cache-Control', 'private, no-cache'); // browsers must not keep it; only Cloudflare's copy is reused
          out.headers.set('X-Edge', 'hit');
          return out;
        }
      } catch {
        cacheReq = null;
      }
    }
    const store = d1.storeFor(env.DB);
    const response = await app.handle(request, {
      store,
      ip: request.headers.get('cf-connecting-ip') || 'unknown',
      waitUntil: execCtx && execCtx.waitUntil ? (p) => execCtx.waitUntil(p) : undefined,
    });
    if (cacheReq && edge.storable(response)) {
      try {
        const copy = new Response(response.clone().body, response);
        copy.headers.set('Cache-Control', `public, max-age=${edge.TTL_SECONDS}`);
        copy.headers.delete('Vary'); // the key already separates the cookies that matter
        if (execCtx && execCtx.waitUntil) execCtx.waitUntil(cache.put(cacheReq, copy).catch(() => {}));
      } catch {
        /* caching is only an optimisation */
      }
    }
    return response;
  },
};
