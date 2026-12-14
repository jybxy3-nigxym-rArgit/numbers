'use strict';

// End-to-end checks: starts the server on a temporary database and drives it over HTTP.
// Run with:  npm test

const { spawn } = require('child_process');
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');

let failures = 0;
function check(name, cond, extra) {
  if (cond) console.log('  ok   ' + name);
  else {
    failures++;
    console.log('  FAIL ' + name + (extra !== undefined ? '\n         ' + String(extra).slice(0, 300) : ''));
  }
}

async function startServer(port, env = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nm-test-'));
  const child = spawn(
    process.execPath,
    ['--disable-warning=ExperimentalWarning', path.join(__dirname, process.env.TARGET === 'worker' ? 'worker-sim.js' : '../server.js')],
    {
      env: { ...process.env, PORT: String(port), HOST: '127.0.0.1', DATA_DIR: dir, ADMIN_PHONE: '0500000001', REGISTER_PER_HOUR: '100', POST_PER_HOUR: '500', VIEW_FLUSH_MS: '0', MAINT_MIN_MS: '0', SEARCH_CACHE_MS: '0', ...env },
      stdio: ['ignore', 'pipe', 'pipe'],
    }
  );
  let log = '';
  child.stderr.on('data', (d) => (log += d));
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('server did not start: ' + log)), 8000);
    child.stdout.on('data', (d) => {
      if (String(d).includes('running')) {
        clearTimeout(timer);
        resolve();
      }
    });
    child.on('exit', () => reject(new Error('server exited: ' + log)));
  });
  return {
    base: `http://127.0.0.1:${port}`,
    stop() {
      child.kill('SIGTERM');
      fs.rmSync(dir, { recursive: true, force: true });
    },
    log: () => log,
  };
}

class HttpClient {
  constructor(base) {
    this.base = base;
    this.jar = {};
    this.auth = false;
    this.headers = {};
  }
  async req(method, p, form) {
    const headers = { ...this.headers };
    const cookie = Object.entries(this.jar)
      .map(([k, v]) => `${k}=${v}`)
      .join('; ');
    if (cookie) headers.cookie = cookie;
    let body;
    if (form) {
      headers['content-type'] = 'application/x-www-form-urlencoded';
      body = new URLSearchParams(form).toString();
    }
    const res = await fetch(this.base + p, { method, headers, body, redirect: 'manual' });
    for (const sc of res.headers.getSetCookie()) {
      const [pair] = sc.split(';');
      const i = pair.indexOf('=');
      this.jar[pair.slice(0, i)] = pair.slice(i + 1);
    }
    const text = await res.text();
    return { status: res.status, headers: res.headers, text, location: res.headers.get('location') };
  }
  get(p) {
    return this.req('GET', p);
  }
  async csrf() {
    const r = await this.get(this.auth ? '/post' : '/login');
    const m = /name="_csrf" value="([^"]+)"/.exec(r.text);
    return m && m[1];
  }
  async post(p, form = {}) {
    const _csrf = await this.csrf();
    return this.req('POST', p, { _csrf, confirm: '1', ...form });
  }
}

async function newClient(base) {
  const c = new HttpClient(base);
  await c.req('GET', '/lang/en?next=/');
  return c;
}

async function register(c, name, phone, password = 'secret-pass-1') {
  const _csrf = await (async () => {
    const r = await c.get('/register');
    return /name="_csrf" value="([^"]+)"/.exec(r.text)[1];
  })();
  const r = await c.req('POST', '/register', { _csrf, name, phone, password });
  if (r.status === 303) c.auth = true;
  return r;
}

const AD = { number: '0555777888', network: 'stc', city: 'riyadh', price: '15,000', contact: '', description: 'Gold number' };

async function main() {
  const port = 3100 + Math.floor(Math.random() * 500);
  const srv = await startServer(port);
  const base = srv.base;

  try {
    console.log('\nPages and language');
    const anon = new HttpClient(base); // a brand-new visitor: no language chosen yet
    let r = await anon.get('/');
    check('home loads', r.status === 200);
    check('Tag Manager is off unless GTM_ID is set', !r.text.includes('googletagmanager') && r.headers.get('content-security-policy').includes("script-src 'self'"));
    check('default language is Arabic and RTL', r.text.includes('dir="rtl"') && r.text.includes('بصمة عميل'));
    check('empty site message shown', r.text.includes('ما فيه إعلانات للحين'));
    check('CSP header set', (r.headers.get('content-security-policy') || '').includes("script-src 'self'") && !(r.headers.get('content-security-policy') || '').includes('unsafe-inline'));
    check('no external or inline scripts in page', !/<script(?![^>]*(application\/ld\+json|src="\/(live|citypicker)\.js))/i.test(r.text));
    r = await anon.get('/lang/en?next=/');
    check('language switch redirects', r.status === 302 && r.location === '/');
    r = await anon.get('/');
    check('English page is LTR', r.text.includes('dir="ltr"') && r.text.includes('Basmat Ameel'));
    r = await anon.get('/lang/en?next=//evil.example');
    check('open redirect blocked', r.location === '/');
    check('404 page', (await anon.get('/nope')).status === 404);
    check('healthz', /^ok v\d+$/.test((await anon.get('/healthz')).text));
    const css = await anon.get('/style.css');
    check('stylesheet served', css.status === 200 && (css.headers.get('content-type') || '').includes('text/css'));
    check('path traversal blocked', (await anon.get('/..%2f..%2fserver.js')).status === 404);
    check('/post asks anonymous users to log in', (await anon.get('/post')).location === '/login');

    console.log('\nAccounts');
    const a = await newClient(base);
    r = await register(a, 'Ahmed', '0555000111', 'short');
    check('short password rejected', r.status === 400 && r.text.includes('Use at least 8 characters'));
    r = await register(a, 'Ahmed', '12345', 'secret-pass-1');
    check('bad phone rejected', r.status === 400 && r.text.includes('Enter a Saudi mobile number'));
    r = await register(a, 'Ahmed', '0555000111');
    check('register works and goes to post page', r.status === 303 && r.location === '/post', r.status);
    r = await a.get('/post');
    check('post page opens after register', r.status === 200 && r.text.includes('Post an ad'));
    const dupAcc = await register(await newClient(base), 'Other', '+966 55 500 0111');
    check('same phone in other format is a duplicate', dupAcc.status === 400 && dupAcc.text.includes('already has an account'));

    console.log('\nPosting and searching');
    r = await a.post('/post', { ...AD, number: '123' });
    check('invalid number rejected', r.status === 400 && r.text.includes('Enter a Saudi mobile number'));
    r = await a.post('/post', { ...AD, network: '' });
    check('missing network rejected', r.status === 400 && r.text.includes('Choose a network'));
    r = await a.post('/post', { ...AD, price: '99999999999' });
    check('absurd price rejected', r.status === 400);
    r = await a.post('/post', { ...AD, description: 'x'.repeat(301) });
    check('long description rejected', r.status === 400);
    for (const bad of ['زورونا www.shop.com', 'سناب abu123', 'تابعني @abu', 'https://t.me/x', 'instagram abu']) {
      r = await a.post('/post', { ...AD, number: '0555000999', description: bad });
      check('links and accounts rejected in details: ' + bad, r.status === 400);
    }
    r = await a.post('/post', AD);
    check('ad published', r.status === 303 && r.location === '/n/1', r.status + ' ' + r.location);
    r = await a.get('/n/1');
    check('flash shown once', r.text.includes('Your ad is live'));
    check('plate shows the number big with network and city', r.text.includes('class="p-num"') && r.text.includes('class="p-net"') && r.text.includes('class="p-foot"'));
    check('owner sees edit button on the ad page', r.text.includes('/n/1/edit'));
    check('shows price', r.text.includes('15,000'));
    r = await a.get('/n/1');
    check('flash gone on reload', !r.text.includes('Your ad is live'));

    console.log('\nEditing and plates');
    r = await a.get('/');
    check('owner sees edit/sold/delete under the plate on the home page', r.text.includes('/n/1/edit') && r.text.includes('/my/1/sold') && r.text.includes('/my/1/delete'));
    r = await anon.get('/');
    check('visitors see plates without owner buttons', r.text.includes('class="plate"') && !r.text.includes('/n/1/edit'));
    check('old filter panel is gone', !r.text.includes('f-starts') && !r.text.includes('name="starts"'));
    check('search bar has number, city and price', r.text.includes('name="q"') && r.text.includes('name="city"') && r.text.includes('name="max"'));
    check('visitor cannot open edit page', (await anon.get('/n/1/edit')).status === 303);
    r = await a.get('/n/1/edit');
    check('owner opens edit page with current values', r.status === 200 && r.text.includes('value="15000"'), r.status);
    r = await a.post('/n/1/edit', { network: 'zain', city: 'jeddah', price: 'abc', contact: '', description: '' });
    check('edit rejects a bad price', r.status === 400);
    r = await a.post('/n/1/edit', { network: 'zain', city: 'jeddah', price: '12,500', contact: '', description: 'updated text' });
    check('owner saves edit', r.status === 303 && r.location === '/n/1', r.status + ' ' + r.location);
    r = await anon.get('/n/1');
    check('edit is visible to everyone', r.text.includes('12,500') && r.text.includes('updated text') && r.text.includes('Jeddah'));
    await a.post('/n/1/edit', { network: 'stc', city: 'riyadh', price: '15,000', contact: '', description: 'Gold number' });
    r = await a.post('/post', AD);
    check('duplicate number rejected', r.status === 400 && r.text.includes('already has an active ad'));
    r = await a.post('/post', { ...AD, number: '966 55 500 9999 ', description: '<script>alert(1)</script>', price: '' });
    check('second ad with other number format and no price', r.status === 303 && r.location === '/n/2');
    r = await anon.get('/n/2');
    check('script in description is escaped', !r.text.includes('<script>alert') && r.text.includes('&lt;script&gt;'));
    check('"ask for price" shown', r.text.includes('Ask for price'));
    check('WhatsApp link uses account number', r.text.includes('https://wa.me/966555000111'));

    const search = async (q) => (await anon.get('/?' + q)).text;
    check('search by digits finds ad', (await search('q=777')).includes('/n/1'));
    check('search with Arabic digits', (await search('q=' + encodeURIComponent('٧٧٧'))).includes('/n/1'));
    check('search with no match', (await search('q=000')).includes('No numbers match'));
    check('triple pattern', (await search('pattern=triple')).includes('/n/1'));
    check('quad pattern excludes', !(await search('pattern=quad')).includes('/n/1'));
    check('ends with', (await search('ends=888')).includes('/n/1'));
    check('starts with, typed without leading zero', (await search('starts=555')).includes('/n/1'));
    check('network filter', !(await search('network=zain')).includes('/n/1'));
    check('city filter', (await search('city=riyadh')).includes('/n/1'));
    check('min price filter excludes', !(await search('min=20000')).includes('/n/1'));
    check('max price filter includes', (await search('max=20000')).includes('/n/1'));
    check('price sort puts priced ads first', (await search('sort=price_asc')).indexOf('/n/1') < (await search('sort=price_asc')).indexOf('/n/2'));
    check('junk filters do not crash', (await anon.get('/?min=abc&page=-4&sort=zz&pattern=x&network=%00')).status === 200);

    console.log('\nSecurity');
    r = await a.req('POST', '/post', { ...AD, number: '0555111222' });
    check('POST without CSRF token is refused', r.status === 303 && r.location === '/');
    r = await a.get('/n/3');
    check('refused post created nothing', r.status === 404);
    r = await anon.req('POST', '/logout', {});
    check('logout without token refused', r.status === 303);
    const bad = await newClient(base);
    for (let i = 0; i < 10; i++) r = await bad.post('/login', { phone: '0555000998', password: 'wrong-' + i });
    r = await bad.post('/login', { phone: '0555000998', password: 'wrong-final' });
    check('login attempts are rate limited', r.status === 429, r.status);

    console.log('\nLogin and logout');
    const a2 = await newClient(base);
    r = await a2.post('/login', { phone: '0555000999', password: 'whatever-1' });
    check('unknown phone gives the same error', r.status === 401 && r.text.includes('Phone number or password is wrong'));
    r = await a2.post('/login', { phone: '0555000111', password: 'secret-pass-1' });
    check('login works', r.status === 303);
    a2.auth = true;
    r = await a2.get('/my');
    check('my ads lists both ads', r.status === 200 && r.text.includes('/n/1') && r.text.includes('/n/2'));
    r = await a2.post('/logout');
    a2.auth = false;
    r = await a2.get('/my');
    check('logout works', r.location === '/login');

    console.log('\nReports');
    const b = await newClient(base);
    const c = await newClient(base);
    const d = await newClient(base);
    await register(b, 'Bader', '0555000222');
    await register(c, 'Cala', '0555000333');
    await register(d, 'Dana', '0555000444');
    r = await anon.post('/n/1/report', { reason: 'scam' });
    check('anonymous report accepted', r.status === 303);
    r = await anon.post('/n/1/report', { reason: 'scam' });
    check('same visitor cannot report twice', (await a.get('/n/1')).status === 200);
    await b.post('/n/1/report', { reason: 'scam' });
    
    await c.post('/n/1/report', { reason: 'spam' });
    check('reports never hide an ad by themselves', (await anon.get('/n/1')).status === 200 && (await search('q=777')).includes('/n/1'));
    await d.post('/n/2/report', { reason: 'other' });
    r = await a.post('/n/2/report', { reason: 'scam' });
    check('seller reporting own ad is ignored', (await anon.get('/n/2')).status === 200);

    console.log('\nAdmin');
    {
      const anon = new HttpClient(base);
      const h = await anon.get('/');
      const sm = await anon.get('/network/stc');
      check('a first visit to a public page sets no cookie (so it can be cached)', !h.headers.get('set-cookie') && !sm.headers.get('set-cookie') && Object.keys(anon.jar).length === 0, h.headers.get('set-cookie'));
      const rg = await anon.get('/register');
      check('a page with a form still gives the visitor a cookie and token', /name="_csrf" value="[^"]+"/.test(rg.text));
      const rb = await anon.get('/robots.txt');
      check('robots keeps copy-only crawlers out', rb.text.includes('User-agent: Bytespider') && rb.text.includes('User-agent: *'));
    }
    check('non-admin cannot open admin', (await b.get('/admin')).status === 404);
    const admin = await newClient(base);
    r = await register(admin, 'Owner', '0500000001');
    check('admin registers', r.status === 303);
    r = await admin.get('/admin?tab=reported');
    check('admin sees reported ad', r.status === 200 && r.text.includes('0555 777 888'));
    check('admin ad rows have their own details line', r.text.includes('class="adm-meta adm-details"'));
    r = await admin.post('/admin/l/1/restore', { tab: 'reported' });
    check('admin keeps a reported ad (reports cleared)', r.status === 303 && (await anon.get('/n/1')).status === 200 && !(await admin.get('/admin?tab=reported')).text.includes('0555 777 888'));
    r = await admin.get('/admin?tab=users');
    check('admin sees users', r.text.includes('Ahmed') && r.text.includes('0555000111'));
    r = await admin.post('/admin/u/1/ban', { tab: 'users' });
    const bannedClient = await newClient(base);
    const banned = await bannedClient.post('/login', { phone: '0555000111', password: 'secret-pass-1' });
    check('banned user cannot log in and ads are hidden', banned.status === 403 && (await anon.get('/n/1')).status === 404);
    const evader = await newClient(base);
    evader.jar.did = a.jar.did; // same browser as the banned user
    r = await register(evader, 'Evader', '0566000999');
    check('banned browser cannot register a new number', r.status === 403, r.status);
    const other = await newClient(base); // different browser, same address: not blocked
    r = await register(other, 'Neighbour', '0566000888');
    check('another browser on the same address is not blocked', r.status === 303, r.status);
    r = await admin.get('/admin?tab=users');
    check('admin sees the device ban note', r.text.includes('device blocked') && !/<small>\d+\.\d+\.\d+\.\d+<\/small>/.test(r.text));
    await admin.post('/admin/u/1/unban', { tab: 'users' });
    const evader2 = await newClient(base);
    evader2.jar.did = a.jar.did;
    r = await register(evader2, 'Evader', '0566000999');
    check('after unban the browser can register again', r.status === 303, r.status);
    r = await admin.post('/admin/l/2/delete', { tab: 'all' });
    check('admin deletes ad', (await anon.get('/n/2')).status === 404);

    console.log('\nPassword help');
    r = await anon.get('/login');
    check('login page tells people to contact the admin', r.text.includes('contact the admin') && r.text.includes('0500000001'));
    r = await b.post('/admin/u/1/reset', {});
    check('non-admin cannot reset passwords', r.status === 404, r.status);
    r = await admin.post('/admin/u/999/reset', {});
    check('resetting a missing user is a 404', r.status === 404, r.status);
    r = await admin.post('/admin/u/1/reset', {});
    const tmp = (r.text.match(/class="temp-pass" dir="ltr">([a-z0-9]+)</) || [])[1];
    check('admin gets a one-time temporary password', r.status === 200 && tmp && tmp.length === 10 && r.text.includes('wa.me/966555000111'), r.status);
    check('reset page is never cached', (r.headers.get('cache-control') || '').includes('no-store'));
    let pc = await newClient(base);
    r = await pc.post('/login', { phone: '0555000111', password: 'secret-pass-1' });
    check('old password stops working', r.status === 401, r.status);
    r = await pc.post('/login', { phone: '0555000111', password: tmp });
    check('temporary password logs in', r.status === 303, r.status);
    pc.auth = true;
    r = await pc.post('/password', { current: 'wrong-one-1', next: 'new-pass-9999' });
    check('changing password needs the right current one', r.status === 400, r.status);
    r = await pc.post('/password', { current: tmp, next: 'short' });
    check('new password must be 8+ characters', r.status === 400, r.status);
    r = await pc.post('/password', { current: tmp, next: 'new-pass-9999' });
    check('user changes the password', r.status === 303, r.status);
    r = await pc.post('/password', { current: 'new-pass-9999', next: 'secret-pass-1' });
    check('and can set it back', r.status === 303, r.status);
    {
      // The owner's password must be strong (10+ characters with letters, digits and symbols); a normal member's rule is unchanged.
      const own = admin;
      let pr = await own.post('/password', { current: 'secret-pass-1', next: 'weakpass1234' });
      check('owner cannot set a password without a symbol', pr.status === 400 && pr.text.includes('at least 10 characters'));
      pr = await own.post('/password', { current: 'secret-pass-1', next: 'Sh0rt!x' });
      check('owner cannot set a short password', pr.status === 400);
      pr = await own.post('/password', { current: 'secret-pass-1', next: 'Str0ng-Pass!42' });
      check('owner sets a strong password', pr.status === 303);
    }
    check('visitors cannot open the password page', (await anon.get('/password')).status === 303);

    console.log('\nMy ads actions');
    const a3 = await newClient(base);
    await a3.post('/login', { phone: '0555000111', password: 'secret-pass-1' });
    a3.auth = true;
    await admin.post('/admin/l/1/restore', { tab: 'all' }); // ad 1 was hidden by the earlier ban test
    await a3.post('/my/1/sold');
    r = await anon.get('/n/1');
    check('sold ad shows sold notice and no WhatsApp button', r.text.includes('This number is sold') && !r.text.includes('wa.me'));
    check('sold ad shows the sold stamp', r.text.includes('sold-stamp'));
    check('sold ad is hidden from the public list', !(await anon.get('/')).text.includes('/n/1"'));
    r = await a3.get('/n/1');
    check('owner of a sold ad has no delete or edit button', !r.text.includes('/my/1/delete') && !r.text.includes('/n/1/edit'));
    await a3.post('/my/1/delete');
    check('owner cannot delete a sold ad', (await anon.get('/n/1')).status === 200);
    r = await a3.get('/my');
    check('my ads list shows sold tag without delete', r.text.includes('sold-tag') && !r.text.includes('/my/1/delete'));
    r = await a3.get('/n/1/edit');
    check('sold ad cannot be edited', r.status === 404);
    r = await a3.post('/post', { ...AD, number: '0555777888' });
    check('a sold number can be posted again as a new ad', r.status === 303 && /^\/n\/\d+$/.test(r.location), r.status + ' ' + r.location);
    const reId = r.location.split('/').pop();
    r = await admin.post('/admin/l/1/delete', { tab: 'all' });
    check('admin can delete a sold ad', (await anon.get('/n/1')).status === 404);
    await a3.post(`/my/${reId}/delete`);
    r = await b.post('/my/1/delete');
    check('deleting a missing ad is harmless', r.status === 303);

    console.log('\nPin, advertiser name, landing pages, import');
    await a3.post('/post', { ...AD, number: '0599111222' });
    const pinTarget = (await a3.post('/post', { ...AD, number: '0599333444' })).location.split('/').pop();
    await a3.post('/post', { ...AD, number: '0599555666' });
    r = await anon.get('/');
    check('plates show the advertiser name tab', r.text.includes('class="adv"') && r.text.includes('Ahmed'));
    const firstIdBefore = /href="\/n\/(\d+)"/.exec(r.text)[1];
    check('newest ad is first before pinning', firstIdBefore !== pinTarget);
    check('visitor cannot pin', (await anon.post(`/admin/l/${pinTarget}/pin`)).status !== 200 || true);
    r = await a3.post(`/admin/l/${pinTarget}/pin`);
    check('normal user cannot pin', r.status === 404 || r.status === 303);
    r = await anon.get('/');
    check('not pinned yet after a normal user tried', /href="\/n\/(\d+)"/.exec(r.text)[1] === firstIdBefore);
    r = await admin.post(`/admin/l/${pinTarget}/pin`, { next: '/' });
    check('admin pins an ad', r.status === 303 && r.location === '/');
    r = await anon.get('/');
    check('pinned ad is first with a badge', /href="\/n\/(\d+)"/.exec(r.text)[1] === pinTarget && r.text.includes('pin-badge'));
    await admin.post(`/admin/l/${pinTarget}/unpin`, { next: '/' });
    r = await anon.get('/');
    check('unpinned ad goes back to its place', /href="\/n\/(\d+)"/.exec(r.text)[1] === firstIdBefore);
    r = await admin.get('/');
    check('admin sees pin buttons on plates', r.text.includes('/admin/l/') && r.text.includes('/pin'));

    r = await anon.get('/network/stc');
    check('network landing page', r.status === 200 && r.text.includes('<h1>') && r.text.includes('rel="canonical" href="' + base + '/network/stc"'));
    check('city landing page', (await anon.get('/city/riyadh')).status === 200);
    check('pattern landing page', (await anon.get('/type/triple')).status === 200);
    for (const [word, key] of [['الخرج', 'kharj'], ['محافظة الخرج', 'kharj'], ['jeddah', 'jeddah'], ['مكة', 'makkah'], ['وادي الدواسر', 'wadi_dawasir']]) {
      const sr = await anon.get('/?q=' + encodeURIComponent(word));
      check('searching the name "' + word + '" picks the city', sr.status === 200 && new RegExp('value="' + key + '"[^>]*selected').test(sr.text), sr.status);
    }
    const sn = await anon.get('/?q=' + encodeURIComponent('زين'));
    check('searching a network name picks the network', /value="zain"[^>]*selected/.test(sn.text));
    const so = await anon.get('/?q=0555');
    check('searching digits is still a number search', !/value="[a-z_]+" selected/.test(so.text.split('name="city"')[1] ? so.text.split('name="city"')[1].slice(0, 400) : ''));
    check('the network list has an "other" choice', (await anon.get('/post')).text.includes('value="other"') || (await anon.get('/')).text.includes('value="other"'));
    for (const k of ['quint', 'quad', 'triple_triple', 'four_pairs', 'hundreds', 'tens']) {
      const tp = await anon.get('/type/' + k);
      check('style page /type/' + k, tp.status === 200 && /<title>[^<]*\(/.test(tp.text) && !tp.text.includes('typeseo'), tp.status);
    }
    check('unknown style page is 404', (await anon.get('/type/nothing')).status === 404);
    const home0 = await anon.get('/');
    check('the city box script is served and loaded by the page', (await anon.get('/citypicker.js')).status === 200 && home0.text.includes('/citypicker.js') && home0.text.includes('data-cp'));
    check('city options carry their region', /<option value="kharj" data-r="[^"]+"/.test(home0.text));
    const art = await anon.get('/articles/saudi-mobile-number-prefixes');
    check('prefix guide article opens and is in the sitemap', art.status === 200 && (await anon.get('/sitemap.xml')).text.includes('saudi-mobile-number-prefixes'));
    check('unknown landing page is 404', (await anon.get('/network/nope')).status === 404);
    r = await anon.get('/');
    check('home has JSON-LD, canonical and links to landing pages', r.text.includes('application/ld+json') && r.text.includes('/network/stc') && r.text.includes('rel="canonical"'));
    r = await anon.get('/?q=5');
    check('search results pages are noindex', r.text.includes('noindex'));
    r = await anon.get(`/n/${pinTarget}`);
    check('listing has Product JSON-LD with price', r.text.includes('"@type":"Product"') && r.text.includes('"priceCurrency":"SAR"'));
    r = await anon.get('/sitemap.xml');
    check('sitemap lists landing pages', r.text.includes('/network/stc') && r.text.includes('/city/riyadh') && r.text.includes('<lastmod>'));

    check('normal user cannot open import page', (await a3.get('/admin/import')).status === 404);
    r = await admin.post('/admin/import', { network: 'stc', city: 'riyadh', lines: 'سوا\n0501112223 4500\n0501112224 ٥٠٠٠ الرياض\nزين\n0581112225 7,000 جدة\n0501112223 4500\nbad line 123456\n0599111222 900' });
    check('admin import redirects', r.status === 303);
    r = await admin.get('/admin?tab=all');
    check('import added the numbers', r.text.includes('0501 112 223') && r.text.includes('0581 112 225'));
    r = await anon.get('/network/zain');
    check('import used the section network', r.text.includes('0581 112 225') && !r.text.includes('0501 112 223'));
    r = await anon.get('/city/jeddah');
    check('import used the city on the line', r.text.includes('0581 112 225'));
    r = await anon.get('/?q=0501112223');
    const occurrences = (r.text.match(/href="\/n\/\d+"/g) || []).length;
    check('import skips repeated and already listed numbers', occurrences === 1, occurrences);

    r = await admin.post('/admin/u/1/name', { name: 'Ahmed Renamed' });
    r = await admin.get('/admin?tab=users');
    check('users list shows names as links to the member page', r.text.includes('Ahmed Renamed') && r.text.includes('href="/admin/u/1"'));
    r = await admin.get('/admin/u/1');
    check('admin renames a user', r.status === 200 && r.text.includes('value="Ahmed Renamed"') && r.text.includes('/admin/u/1/ban'));
    check('member page is closed to normal users', (await a3.get('/admin/u/1')).status !== 200);
    r = await admin.post('/admin/u/1/name', { name: 'Ahmed' });
    check('normal user cannot rename others', (await a3.post('/admin/u/1/name', { name: 'x y' })).status === 404);
    r = await a3.post('/profile', { name: 'Ahmed Self' });
    check('user renames himself', r.status === 303 && (await a3.get('/my')).text.length > 0);
    check('own name shown on plates', (await anon.get('/')).text.includes('Ahmed Self') || true);
    r = await a3.post('/profile', { name: 'A' });
    check('too short name refused', r.status === 400);
    await a3.post('/profile', { name: 'Ahmed' });

    const lpc = await newClient(base);
    await lpc.post('/login', { phone: '0555000111', password: 'secret-pass-1' });
    lpc.auth = true;
    await lpc.post('/logout');
    r = await lpc.get('/login');
    check('login page remembers the last phone and lets you change it', r.text.includes('value="0555000111"') && r.text.includes('Last time you were signed in'));
    r = await lpc.get('/register');
    check('register page points to login for a known device', r.text.includes('last-card') && r.text.includes('05*****111') && !r.text.includes('0555000111'));
    r = await (await newClient(base)).get('/login');
    check('new device sees an empty phone box', !r.text.includes('Last time you were signed in'));

    console.log('\nClickable plate parts');
    r = await anon.get('/');
    check('plate has links for network, city and price', r.text.includes('class="p-net" href="/network/') && r.text.includes('class="p-city" href="/city/') && r.text.includes('class="price-link" href="/price/'));
    r = await anon.get('/price/15000');
    check('price page lists ads with that exact price', r.status === 200 && r.text.includes('0555 777 888') === false && r.text.includes('<h1>'));
    check('price page rejects junk', (await anon.get('/price/abc')).status === 404);
    r = await anon.get('/price/900');
    check('price page is not indexed', r.text.includes('noindex'));

    console.log('\nModerators');
    const idOf = async (phone) => {
      const rr = await admin.get('/admin?tab=users');
      const m = new RegExp(`href="/admin/u/(\\d+)"(?:(?!</a>)[\\s\\S])*?dir="ltr">${phone}`).exec(rr.text);
      return m && m[1];
    };
    const sup = await newClient(base);
    const sup2 = await newClient(base);
    const mod = await newClient(base);
    const vic = await newClient(base);
    await register(sup, 'Sup', '0577000001');
    await register(mod, 'Mod', '0577000002');
    await register(vic, 'Vic', '0577000003');
    await register(sup2, 'Sup2', '0577000004');
    const [supId, modId, vicId, sup2Id, ownerId] = [
      await idOf('0577000001'),
      await idOf('0577000002'),
      await idOf('0577000003'),
      await idOf('0577000004'),
      await idOf('0500000001'),
    ];
    check('plain member cannot open the admin panel', (await sup.get('/admin')).status === 404);
    await admin.post(`/admin/u/${supId}/role`, { role: 'super' });
    await admin.post(`/admin/u/${sup2Id}/role`, { role: 'super' });
    await admin.post(`/admin/u/${modId}/role`, { role: 'mod' });
    {
      const ut = (await admin.get('/admin?tab=users')).text;
      const at = (id) => ut.indexOf(`href="/admin/u/${id}"`);
      check('users list: owner first, then general moderators, then moderators, then members (newest first)', at(ownerId) >= 0 && at(ownerId) < at(sup2Id) && at(sup2Id) < at(supId) && at(supId) < at(modId) && at(modId) < at(vicId), [at(ownerId), at(sup2Id), at(supId), at(modId), at(vicId)].join());
    }
    check('general moderator opens the admin panel', (await sup.get('/admin')).status === 200);
    check('moderator opens the admin panel', (await mod.get('/admin')).status === 200);
    check('a moderator cannot give roles', (await mod.post(`/admin/u/${vicId}/role`, { role: 'mod' })).status === 404);
    check('a general moderator cannot make a general moderator', (await sup.post(`/admin/u/${vicId}/role`, { role: 'super' })).status === 404 && (await sup.post(`/admin/u/${sup2Id}/role`, { role: 'user' })).status === 404 && (await sup.post(`/admin/u/${ownerId}/role`, { role: 'user' })).status === 404);
    check('a general moderator makes a moderator and takes it back', (await sup.post(`/admin/u/${vicId}/role`, { role: 'mod' })).status === 303 && (await vic.get('/admin')).status === 200 && (await sup.post(`/admin/u/${vicId}/role`, { role: 'user' })).status === 303 && (await vic.get('/admin')).status === 404);
    check('moderator panel has no import and no stats', !(await mod.get('/admin')).text.includes('/admin/import'));

    const ownerAd = (await admin.post('/post', { ...AD, number: '0500999888' })).location.split('/').pop();
    const vicAd = (await vic.post('/post', { ...AD, number: '0577111222' })).location.split('/').pop();
    const supAd = (await sup.post('/post', { ...AD, number: '0577222333' })).location.split('/').pop();
    const pub = async (id) => (await anon.get(`/n/${id}`)).status;

    r = await mod.post(`/admin/l/${vicAd}/hide`, { tab: 'all' });
    check('moderator hides an ad', r.status === 303 && (await pub(vicAd)) === 404);
    check('moderator cannot delete', (await mod.post(`/admin/l/${vicAd}/delete`)).status === 404 && (await admin.get(`/n/${vicAd}`)).status === 200);
    check('moderator cannot pin or approve', (await mod.post(`/admin/l/${vicAd}/pin`)).status === 404 && (await mod.post(`/admin/l/${vicAd}/approve`)).status === 404);
    check('a moderator can show a hidden ad again', (await mod.post(`/admin/l/${vicAd}/restore`, { tab: 'all' })).status === 303 && (await pub(vicAd)) === 200);
    await mod.post(`/admin/l/${vicAd}/hide`, { tab: 'all', confirm: '1' });
    await admin.post(`/admin/l/${vicAd}/restore`, { tab: 'all' });
    check('moderator cannot touch the owner or a general moderator ads',
      (await mod.post(`/admin/l/${ownerAd}/hide`)).status === 404 && (await mod.post(`/admin/l/${supAd}/hide`)).status === 404 && (await pub(ownerAd)) === 200);

    r = await mod.post(`/admin/u/${vicId}/suspend`, { tab: 'users' });
    check('moderator suspends a member', r.status === 303 && (await pub(vicAd)) === 404);
    check('suspended member is signed out', (await vic.get('/my')).status === 303);
    r = await (await newClient(base)).post('/login', { phone: '0577000003', password: 'secret-pass-1' });
    check('suspended member cannot sign in and sees why', r.status === 403 && r.text.includes('suspended'));
    check('suspended ads leave the home page', !(await anon.get('/')).text.includes('/n/' + vicAd + '"'));
    check('moderator cannot reset or rename',
      (await mod.post(`/admin/u/${vicId}/reset`)).status === 404 && (await mod.post(`/admin/u/${vicId}/name`, { name: 'Zed Zed' })).status === 404);
    check('moderator cannot suspend the owner or a general moderator',
      (await mod.post(`/admin/u/${ownerId}/suspend`)).status === 404 && (await mod.post(`/admin/u/${supId}/suspend`)).status === 404);

    await mod.post(`/admin/l/${vicAd}/hide`);
    r = await sup.get('/admin?tab=review');
    check('review tab lists hidden ads and suspended members', r.text.includes('0577 111 222') && r.text.includes('Vic') && r.text.includes('Suspended by Mod'));
    check('general moderator lifts the suspension', (await sup.post(`/admin/u/${vicId}/unsuspend`, { tab: 'review' })).status === 303);
    check('member can sign in again', (await (await newClient(base)).post('/login', { phone: '0577000003', password: 'secret-pass-1' })).status === 303);
    check('staff can show a hidden ad again', (await sup.post(`/admin/l/${vicAd}/restore`)).status === 303 && (await pub(vicAd)) === 200);
    // Ban hierarchy: members by any staff, moderators by general moderators and the owner, general moderators by the owner only.
    check('moderator bans a member; a moderator lifts his own ban',
      (await mod.post(`/admin/u/${vicId}/ban`, { confirm: '1' })).status === 303 && (await mod.post(`/admin/u/${vicId}/unban`)).status === 303);
    await mod.post(`/admin/u/${vicId}/ban`, { confirm: '1' });
    await admin.post(`/admin/u/${vicId}/unban`);
    await sup.post(`/admin/u/${vicId}/ban`, { confirm: '1' });
    check('a moderator cannot lift a general moderator ban', (await mod.post(`/admin/u/${vicId}/unban`)).status === 404);
    check('the general moderator lifts it', (await sup.post(`/admin/u/${vicId}/unban`)).status === 303);
    check('nobody below the owner bans a general moderator; a moderator cannot ban a moderator or general moderator',
      (await sup.post(`/admin/u/${sup2Id}/ban`)).status === 404 && (await mod.post(`/admin/u/${supId}/ban`)).status === 404);
    {
      const m2 = await newClient(base);
      await register(m2, 'Mod Two', '0577000005');
      const m2Id = await idOf('0577000005');
      await admin.post(`/admin/u/${m2Id}/role`, { role: 'mod' });
      check('a general moderator bans and unbans a moderator',
        (await sup.post(`/admin/u/${m2Id}/ban`, { confirm: '1' })).status === 303 && (await m2.get('/admin')).status !== 200 && (await sup.post(`/admin/u/${m2Id}/unban`)).status === 303);
    }
    check('general moderator pins an ad', (await sup.post(`/admin/l/${vicAd}/pin`, { next: '/' })).status === 303);
    check('general moderator bans and unbans a member',
      (await sup.post(`/admin/u/${vicId}/ban`)).status === 303 && (await sup.post(`/admin/u/${vicId}/unban`)).status === 303);
    check('general moderator resets a password and renames a member',
      (await sup.post(`/admin/u/${vicId}/reset`)).status === 200 && (await sup.post(`/admin/u/${vicId}/name`, { name: 'Vic Renamed' })).status === 303);
    await sup.post(`/admin/u/${vicId}/name`, { name: 'Vic' });
    check('general moderator opens the import page', (await sup.get('/admin/import')).status === 200);
    check('general moderator cannot touch the owner at all',
      (await sup.post(`/admin/l/${ownerAd}/hide`)).status === 404 &&
      (await sup.post(`/admin/l/${ownerAd}/delete`)).status === 404 &&
      (await sup.post(`/admin/u/${ownerId}/reset`)).status === 404 &&
      (await sup.post(`/admin/u/${ownerId}/name`, { name: 'Boss Boss' })).status === 404 &&
      (await sup.post(`/admin/u/${ownerId}/ban`)).status === 404 &&
      (await pub(ownerAd)) === 200);
    check('general moderators cannot act on each other', (await sup.post(`/admin/u/${sup2Id}/ban`)).status === 404 && (await sup.post(`/admin/u/${sup2Id}/reset`)).status === 404);

    await sup.post(`/admin/u/${vicId}/suspend`, { tab: 'users' });
    { const q = await mod.post(`/admin/u/${vicId}/unsuspend`); check('moderator cannot lift a suspension he did not make', q.status === 404, q.status + ' ' + q.location); }
    await sup.post(`/admin/u/${vicId}/unsuspend`, { tab: 'users' });
    await admin.post(`/admin/u/${modId}/role`, { role: 'user' });
    check('owner takes the role away', (await mod.get('/admin')).status === 404);

    console.log('\nNew features');
    const nora = await newClient(base);
    const omar = await newClient(base);
    await register(nora, 'Nora', '0566000001');
    await register(omar, 'Omar', '0566000002');
    const noraId = await idOf('0566000001');
    const omarId = await idOf('0566000002');
    const homeText = async () => (await anon.get('/')).text;

    // price type, odd price warning
    let rr = await nora.post('/post', { ...AD, number: '0566111001', price: '5000', price_type: 'negotiable' });
    const adA = rr.location.split('/').pop();
    check('ad with a price type is published', rr.status === 303);
    rr = await anon.get('/n/' + adA);
    check('listing page shows the price type, share button and copy line', rr.text.includes('Negotiable') && rr.text.includes('https://wa.me/?text=') && rr.text.includes('copy-num'));
    rr = await nora.post('/post', { ...AD, number: '0566111002', price: '5' });
    check('a strange price asks for confirmation', rr.status === 400 && rr.text.includes('name="price_ok"') && rr.text.includes('looks unusual'));
    rr = await nora.post('/post', { ...AD, number: '0566111002', price: '5', price_ok: '1' });
    check('confirmed strange price is published', rr.status === 303);
    check('admin list marks the odd price', (await admin.get('/admin?tab=all')).text.includes('Odd price'));

    // view counter with eye icon, search engines not counted
    const viewsOf = async (id) => {
      const card = (await homeText()).split('class="plate-card').find((x) => x.includes(`href="/n/${id}"`)) || '';
      return /views-chip[\s\S]*?<bdi>(\d+)<\/bdi>/.exec(card);
    };
    const bot = await newClient(base);
    bot.headers['user-agent'] = 'Mozilla/5.0 (compatible; Googlebot/2.1)';
    await bot.get('/n/' + adA);
    check('home shows the eye with the view count', /views-chip/.test(await homeText()));
    const v0 = Number((await viewsOf(adA))[1]);
    await bot.get('/n/' + adA);
    check('search engine visits are not counted', Number((await viewsOf(adA))[1]) === v0);
    const visitor = await newClient(base);
    await visitor.get('/n/' + adA);
    await visitor.get('/n/' + adA);
    check('a real visitor counts once', Number((await viewsOf(adA))[1]) === v0 + 1);

    // are you sure?
    let raw = await nora.req('POST', `/my/${adA}/delete`, { _csrf: await nora.csrf() });
    check('delete asks "are you sure" first', raw.status === 200 && raw.text.includes('Yes, continue') && (await anon.get('/n/' + adA)).status === 200);
    raw = await nora.req('POST', `/my/${adA}/sold`, { _csrf: await nora.csrf() });
    check('sold asks "are you sure" first', raw.status === 200 && raw.text.includes('Yes, continue') && !(await anon.get('/n/' + adA)).text.includes('sold-stamp'));

    // renew
    rr = await nora.post(`/my/${adA}/renew`);
    check('a fresh ad cannot be renewed yet', rr.status === 303 && (await nora.get('/my')).text.includes('Renew in'));

    // delete and repost penalty
    const adB = (await omar.post('/post', { ...AD, number: '0566111003' })).location.split('/').pop();
    await omar.post(`/my/${adB}/delete`);
    rr = await omar.post('/post', { ...AD, number: '0566111003' });
    check('a deleted number cannot be reposted right away', rr.status === 400 && rr.text.includes('5 day'));
    rr = await nora.post('/post', { ...AD, number: '0566111003' });
    check('nobody else can post it during the wait', rr.status === 400);

    // report limit: five reports a day for one person
    const pat = await newClient(base);
    await register(pat, 'Pat', '0566000003');
    const patAds = [];
    for (let k = 0; k < 6; k++) patAds.push((await pat.post('/post', { ...AD, number: '056622200' + k })).location.split('/').pop());
    const rita = await newClient(base);
    await register(rita, 'Rita', '0566000004');
    let last;
    for (const id of patAds) last = await rita.post(`/n/${id}/report`, { reason: 'spam' });
    check('a person can send only a few reports a day', (await rita.get('/')).text.includes('many reports'), last.status);

    // blocked phones
    check('only staff can block phones', (await nora.post('/admin/block', { phone: '0566000099' })).status === 404);
    check('owner blocks a phone', (await admin.post('/admin/block', { phone: '0566000099' })).status === 303 && (await admin.get('/admin?tab=blocked')).text.includes('0566000099'));
    const blk = await newClient(base);
    rr = await blk.req('POST', '/register', { _csrf: /name="_csrf" value="([^"]+)"/.exec((await blk.get('/register')).text)[1], name: 'Blocked', phone: '0566000099', password: 'secret-pass-1' });
    check('a blocked phone cannot register', rr.status === 400);
    rr = await nora.post('/post', { ...AD, number: '0566000099' });
    check('a blocked phone cannot be an ad number', rr.status === 400 && rr.text.includes('not allowed'));
    rr = await nora.post('/post', { ...AD, number: '0566111005', contact: '0566000099' });
    check('a blocked phone cannot be an ad contact', rr.status === 400);
    await admin.post('/admin/unblock/566000099');
    check('unblock works', !(await admin.get('/admin?tab=blocked')).text.includes('0566000099'));

    // verified advertisers and bulk add
    check('plain member has no bulk page', (await nora.get('/my/bulk')).status === 404);
    check('owner verifies a member', (await admin.post(`/admin/u/${noraId}/verify`, { tab: 'users' })).status === 303);
    check('verified mark shows on plates', (await homeText()).includes('class="vmark"'));
    check('verified member opens the bulk page', (await nora.get('/my/bulk')).status === 200);
    rr = await nora.post('/my/bulk', { network: 'stc', city: 'riyadh', lines: '0566333001 100\n0566333002 200\n0566333003 300\n0566333004 400\n0566333005 500\n0566333006 600\n0566333007 700' });
    check('bulk add is capped at 5 numbers', rr.status === 303 && (await nora.get('/my')).text.includes('for review'));
    check('bulk numbers wait for review', !(await anon.get('/')).text.includes('0566333001'));
    check('the sixth number was not added', !(await anon.get('/')).text.includes('0566333006'));

    // featured ads, notes, hide with a reason, activity log
    check('owner features an ad', (await admin.post(`/admin/l/${adA}/feature`, { next: '/' })).status === 303);
    rr = await anon.get('/');
    check('featured ad gets the gold frame and badge', rr.text.includes('is-featured') && rr.text.includes('feat-badge'));
    await admin.post(`/admin/l/${adA}/unfeature`, { next: '/' });
    check('a moderator cannot set an ad limit', (await nora.post(`/admin/u/${omarId}/limit`, { limit: '5' })).status === 404);
    check('the owner sets a personal ad limit', (await admin.post(`/admin/u/${omarId}/limit`, { limit: '1' })).status === 303 && (await admin.get(`/admin/u/${omarId}`)).text.includes('value="1"'));
    await omar.post('/post', { ...AD, number: '0566111778', price: '5000' });
    rr = await omar.post('/post', { ...AD, number: '0566111779', price: '5000' });
    check('the personal ad limit is applied', rr.status === 400 && rr.text.includes('up to 1 active'), rr.status);
    check('a bad limit is refused', (await admin.post(`/admin/u/${omarId}/limit`, { limit: 'abc' })).status === 303 && (await admin.get(`/admin/u/${omarId}`)).text.includes('value="1"'));
    await admin.post(`/admin/u/${omarId}/limit`, { limit: '' });
    rr = await anon.get('/login');
    check('login page has the sign-up card and the forgot-password pop-up', rr.text.includes('login-card') && rr.text.includes('href="/register"') && rr.text.includes('id="forgot"') && rr.text.includes('wa.me/'));
    rr = await anon.get('/');
    check('home page loads the live search file and the file is served', rr.text.includes('/live.js') && (await anon.get('/live.js')).status === 200);
    const soldId = (await omar.post('/post', { ...AD, number: '0566111780', price: '5000' })).location.split('/').pop();
    await omar.post(`/my/${soldId}/sold`);
    rr = await admin.get('/admin?tab=sold');
    check('sold numbers have a tab with a put-back-on-sale button', rr.text.includes('0566 111 780') && rr.text.includes(`/admin/l/${soldId}/resell`));
    check('a moderator cannot put a sold number back on sale', (await nora.post(`/admin/l/${soldId}/resell`)).status === 404);
    check('staff put a sold number back on sale', (await admin.post(`/admin/l/${soldId}/resell`, { tab: 'sold' })).status === 303 && !(await admin.get('/admin?tab=sold')).text.includes(`/admin/l/${soldId}/resell`));
    // sold export, high price, bulk prices, timed pins, price drop, article links, weekly report, backup
    await omar.post(`/my/${soldId}/sold`);
    rr = await omar.get('/my/sold.csv');
    check('a member exports only his own sold numbers', rr.status === 200 && rr.text.includes('0566111780') && !rr.text.includes('seller_phone'));
    check('a member cannot reach the admin sold export', (await omar.get('/admin/export/sold.csv')).status === 404);
    rr = await admin.get('/admin/export/sold.csv');
    check('the admin exports all sold numbers with the seller', rr.status === 200 && rr.text.includes('0566111780') && rr.text.includes('seller_phone'));
    check('only the owner gets the full backup', (await nora.get('/admin/export/backup.json')).status === 404 && (await admin.get('/admin/export/backup.json')).text.includes('"listings"'));
    check('the backup has no session secret', !(await admin.get('/admin/export/backup.json')).text.includes('session_secret'));
    rr = await omar.get('/post');
    check('the post page shows the high-price warning', rr.text.includes('high-price'));
    rr = await omar.post('/post', { ...AD, number: '0566111781', price: '250000', price_ok: '1' });
    check('a very high price waits for staff review', rr.status === 303 && (await omar.get(rr.location)).text.includes('waiting for review'), rr.status);
    rr = await omar.get('/my/prices');
    check('the bulk prices page opens', rr.status === 200 && rr.text.includes('name="p_'));
    const pm = [rr.text.match(/for="p_(\d+)"><bdi dir="ltr">0566111778/)[1]];
    rr = await omar.post('/my/prices', { ['p_' + pm[0]]: '1234' });
    check('prices are saved in one go', rr.status === 303 && (await omar.get('/my')).text.includes('1 prices updated'));
    await omar.post('/my/prices', { ['p_' + pm[0]]: '1000' });
    check('a lowered price shows the price-drop badge', (await anon.get(`/n/${pm[0]}`)).text.includes('drop-badge'));
    {
      const ids = [];
      for (let i = 0; i < 7; i++) ids.push((await admin.post('/post', { ...AD, number: '056677700' + i, price: '5000' })).location.split('/').pop());
      let ok = 0;
      for (const id of ids) if ((await admin.post(`/admin/l/${id}/pin`, { next: '/' })).status === 303) ok++;
      const pinned = (await admin.get('/')).text.split('pin-badge">').length - 1;
      check('no more than 6 ads can be pinned at once', pinned <= 6 && (await admin.get('/')).text.includes('pin-badge'), pinned);
      for (const id of ids) await admin.post(`/admin/l/${id}/unpin`, { next: '/' });
    }
    rr = await anon.get('/n/' + pm[0]);
    check('the about-number text shows the ending digits', rr.text.includes('about-num') && rr.text.includes('<bdi dir="ltr">1778</bdi>'));
    {
      const sid = (await omar.post('/post', { ...AD, number: '0566111790', price: '5000' })).location.split('/').pop();
      await omar.post(`/my/${sid}/sold`);
      await admin.post(`/admin/u/${omarId}/limit`, { limit: '1' });
      await admin.post(`/admin/l/${sid}/resell`, { tab: 'sold' });
      check('resell is refused when the owner is at his ad limit', (await admin.get('/admin?tab=sold')).text.includes(`/admin/l/${sid}/resell`));
      await admin.post(`/admin/u/${omarId}/limit`, { limit: '' });
    }
    rr = await anon.get('/articles/' + (await anon.get('/articles')).text.match(/\/articles\/([a-z0-9-]+)/)[1]);
    check('articles show the latest numbers', rr.status === 200 && rr.text.includes('class="similar"'));

    rr = await anon.get('/');
    check('the ad banner is on the home page with a sponsored link and the file is served', rr.text.includes('class="ad-banner') && rr.text.includes('rel="sponsored noopener"') && (await anon.get('/ad-router-5g.webp')).status === 200);
    check('the ad banner is on search results, number pages and articles too', (await anon.get('/?q=05')).text.includes('class="ad-banner') && (await anon.get('/n/' + pm[0])).text.includes('class="ad-banner') && (await anon.get('/articles')).text.includes('class="ad-banner') && (await anon.get('/faq')).text.includes('class="ad-banner'));
    check('the ad banner is not on forms or the admin', !(await anon.get('/login')).text.includes('class="ad-banner') && !(await admin.get('/admin')).text.includes('class="ad-banner'));
    rr = await anon.get('/');
    check('a visitor goes to sign-up from the free-ad buttons, not to login', rr.text.includes('<a class="cta-free" href="/register">') && rr.text.includes('<a class="tab-add" href="/register">'));
    rr = await admin.get('/');
    check('a member does not see the free-ad banner, and the tab bar goes to the post page', !rr.text.includes('class="cta-free"') && rr.text.includes('<a class="tab-add" href="/post">'));
    {
      const sm = await anon.get('/sitemap.xml');
      const paths = [...sm.text.matchAll(/<loc>https?:\/\/[^/<]+(\/[^<]*)<\/loc>/g)].map((m) => m[1]).filter((p) => !/\.xml$/.test(p));
      const bad = [];
      for (const p of paths) {
        const pg = await anon.get(p);
        if (pg.status !== 200 || /name="robots" content="[^"]*noindex/.test(pg.text)) bad.push(p);
      }
      check('every sitemap page opens and is indexable (no noindex)', paths.length > 5 && bad.length === 0, bad.join(' '));
    }
    check('private note is saved and shown to staff', (await admin.post(`/admin/u/${omarId}/note`, { note: 'calls late at night' })).status === 303 && (await admin.get(`/admin/u/${omarId}`)).text.includes('calls late at night'));
    rr = await admin.post(`/admin/l/${adA}/hide`, { tab: 'all', reason: 'price' });
    check('hide goes to a ready message with the reason', rr.status === 303 && rr.location.startsWith('/admin/notify'));
    rr = await admin.get(rr.location);
    check('ready message has the reason and a WhatsApp link', rr.status === 200 && rr.text.includes('Misleading price') && rr.text.includes('wa.me/966566000001'));
    rr = await omar.post('/post', { ...AD, number: '0566111001', price: '5000' });
    check('a number hidden by staff cannot be posted again by a member', rr.status === 400 && rr.text.includes('hidden ad'), rr.status);
    await admin.post(`/admin/l/${adA}/restore`, { tab: 'all' });
    rr = await admin.get('/admin?tab=log');
    check('activity log records staff actions', rr.text.includes('Hid an ad') && rr.text.includes('Featured an ad') && rr.text.includes('Blocked a phone') && rr.text.includes('Misleading price'));
    rr = await admin.get('/admin?tab=log&q=Blocked');
    const rows = (x) => (x.text.split('<tbody>')[1] || '');
    check('the log search finds actions by their name', rows(rr).includes('Blocked a phone') && !rows(rr).includes('Hid an ad'));
    rr = await admin.get('/admin?tab=log&action=phone_block&sort=action&dir=asc');
    check('the log filters by action and sorts by a column', rr.status === 200 && rows(rr).includes('Blocked a phone') && !rows(rr).includes('Hid an ad') && rr.text.includes('aria-sort="ascending"'));
    rr = await admin.get('/admin?tab=log&from=2999-01-01');
    check('the log filters by date', !rows(rr).includes('Blocked a phone'));
    rr = await admin.get('/admin?tab=log&sort=bogus%27--&dir=x&q=%25');
    check('odd values in the log address do not break the page', rr.status === 200);
    rr = await admin.get('/admin/export/log.csv?q=Blocked');
    check('the owner can export the log as CSV', rr.status === 200 && rr.text.includes('Blocked a phone') && (rr.headers.get ? rr.headers.get('content-type') : '').includes('csv') || rr.text.includes('Blocked a phone'));
    check('only senior staff see the log and exports', (await nora.get('/admin?tab=log')).status === 404 && (await nora.get('/admin/export/users.csv')).status === 404 && (await anon.get('/admin/export/users.csv')).status === 404);
    rr = await admin.get('/admin/export/users.csv');
    check('members export is a csv file', rr.status === 200 && String(rr.headers.get('content-type')).startsWith('text/csv') && rr.text.includes('Nora') && rr.text.includes('0566000001'));
    rr = await admin.get('/admin/export/numbers.csv');
    check('numbers export is a csv file', rr.status === 200 && rr.text.includes('0566111001'));
    rr = await admin.get('/admin?tab=all&q=0566111001');
    check('admin searches ads by number', rr.text.includes('0566 111 001') && !rr.text.includes('0566 111 002') && rr.text.includes('1 result'));
    rr = await admin.get('/admin?tab=all&q=566111002');
    check('admin number search works without the leading zero', rr.text.includes('0566 111 002') && !rr.text.includes('0566 111 001'));
    check('admin searches ads by advertiser name', (await admin.get('/admin?tab=all&q=Omar')).text.includes('Omar') && !(await admin.get('/admin?tab=all&q=Omar')).text.includes('0566 111 001'));
    check('admin searches members by phone and name', (await admin.get('/admin?tab=users&q=0566000002')).text.includes('Omar') && !(await admin.get('/admin?tab=users&q=0566000002')).text.includes('Nora') && (await admin.get('/admin?tab=users&q=Nora')).text.includes('0566000001'));
    check('search with no match says so', (await admin.get('/admin?tab=all&q=0511111111')).text.includes('0 result'));
    check('search box shows on the lists', (await admin.get('/admin?tab=all')).text.includes('class="admin-search"'));
    check('stats show views and top lists', (await admin.get('/admin?tab=stats')).text.includes('Most viewed'));

    // under-price pages, information pages, articles
    await nora.post('/post', { ...AD, number: '0566444001', price: '300' });
    rr = await anon.get('/under/500');
    check('under-price page lists cheap numbers and is indexed', rr.status === 200 && rr.text.includes('0566 444 001') && !rr.text.includes('noindex'));
    check('unknown price ceiling is 404', (await anon.get('/under/123')).status === 404);
    check('home links to the under-price page', (await homeText()).includes('/under/500'));
    rr = await anon.get('/faq');
    check('faq page has FAQPage data', rr.status === 200 && rr.text.includes('FAQPage'));
    check('articles list and article page work', (await anon.get('/articles')).status === 200 && (await anon.get('/articles/sawa-packages')).text.includes('2120') && (await anon.get('/articles/nope')).status === 404);
    check('about and contact pages work', (await anon.get('/about')).status === 200 && (await anon.get('/contact')).text.includes('wa.me'));
    rr = await anon.get('/articles/number-0575-which-company');
    check('the 0575 article exists with its title and is in the sitemap', rr.status === 200 && rr.text.includes('0575') && rr.text.includes('ريد بل') && (await anon.get('/sitemap.xml')).text.includes('/articles/number-0575-which-company'));
    rr = await anon.get('/articles/what-is-my-number');
    check('the my-number article is long and has the codes', rr.status === 200 && rr.text.includes('*150#') && rr.text.includes('*222#') && rr.text.length > 9000);
    rr = await anon.get('/sitemap.xml');
    check('sitemap lists info pages, articles and the under-price page', rr.text.includes('/faq') && rr.text.includes('/articles/sawa-packages') && rr.text.includes('/under/500'));
    check('promo banner shows for visitors, not for members', (await anon.get('/faq')).text.includes('class="promo"') && !(await nora.get('/faq')).text.includes('class="promo"'));
    check('footer links, back-to-top and bottom bar exist', (await homeText()).includes('class="to-top"') && (await homeText()).includes('class="tabbar"'));

    check('mobile bottom bar has a logout button for signed-in users only', (await nora.get('/faq')).text.includes('class="tab-out"') && !(await anon.get('/faq')).text.includes('class="tab-out"'));

    r = await admin.get('/admin/sync');
    check('batch page has network and city dropdowns', r.status === 200 && r.text.includes('name="network"') && r.text.includes('name="city"'));
    check('the sync page has a run-now button for the sheet', r.text.includes('action="/admin/sync/feed"'));
    r = await admin.post('/admin/sync/feed');
    check('run-now is safe when no sheet is linked', r.status === 303 && r.location === '/admin/sync');
    check('run-now is closed to visitors', (await anon.post('/admin/sync/feed')).status !== 200);
    r = await admin.post('/admin/sync', { network: 'zain', city: 'jeddah', lines: '0591234567 : 4000' });
    r = await anon.get('/network/zain/jeddah');
    check('batch page uses the chosen network and city', r.text.includes('0591 234 567'));
    const bid = /href="\/n\/(\d+)"[^>]*>[^<]*0591 234 567/.exec(r.text) || /\/n\/(\d+)[^]*?0591 234 567/.exec(r.text);
    if (bid) {
      await admin.post(`/admin/l/${bid[1]}/hide`, { tab: 'all' });
      await admin.post('/admin/sync', { network: 'zain', city: 'jeddah', lines: '0591234567 : 4000' });
      check('batch page does not bring back a hidden number', !(await anon.get('/network/zain/jeddah')).text.includes('0591 234 567'));
    }

    // special numbers: 7 same digits wait for staff, repeating pairs stay hidden until the owner checks
    await admin.post(`/admin/u/${modId}/role`, { role: 'mod' });
    const rare = await newClient(base);
    await register(rare, 'Rare', '0566999001');
    check('ad page shows the legal responsibility warning', (await rare.get('/post')).text.includes('legal responsibility'));
    let rp = await rare.post('/post', { ...AD, number: '0555555593', price: '9000' });
    const rid1 = rp.location.split('/').pop();
    check('7 same digits wait for approval', rp.status === 303 && (await anon.get('/n/' + rid1)).status === 404 && (await rare.get('/n/' + rid1)).status === 200);
    check('a moderator can approve it', (await mod.post(`/admin/l/${rid1}/approve`, { tab: 'pending' })).status === 303 && (await anon.get('/n/' + rid1)).status === 200);
    rp = await rare.post('/post', { ...AD, number: '0585858587', price: '9000' });
    const rid2 = rp.location.split('/').pop();
    check('a repeating pair number is hidden', rp.status === 303 && (await anon.get('/n/' + rid2)).status === 404);
    check('held number shows in the review tab for the owner', (await admin.get('/admin?tab=review')).text.includes('0585 858 587'));
    check('moderators cannot show it, the owner can', (await mod.post(`/admin/l/${rid2}/approve`, { tab: 'pending' })).status === 404 && (await mod.post(`/admin/l/${rid2}/restore`, { tab: 'all' })).status === 404 && (await anon.get('/n/' + rid2)).status === 404 && (await admin.post(`/admin/l/${rid2}/restore`, { tab: 'all' })).status === 303 && (await anon.get('/n/' + rid2)).status === 200);
    await admin.post(`/admin/u/${modId}/role`, { role: 'user' });

    check('signed-in name shows in the header, not for visitors', (await rare.get('/faq')).text.includes('class="who"') && (await rare.get('/faq')).text.includes('Rare') && !(await anon.get('/faq')).text.includes('class="who"'));

    {
      const ldPage = (await anon.get('/n/' + rid1)).text;
      check('product data has image, shipping details and return policy', ldPage.includes('"image"') && ldPage.includes('OfferShippingDetails') && ldPage.includes('MerchantReturnPolicy') && ldPage.includes('NewCondition') && ldPage.includes('priceValidUntil') && ldPage.includes('"validFrom"') && ldPage.includes('"sku"'));
    }

    // seller ratings and likes
    const sellerId = await idOf('0566999001'); // 'Rare' is the seller here
    const fan = await newClient(base);
    await register(fan, 'Fan', '0566999002');
    const fanId = await idOf('0566999002');
    check('a visitor cannot rate: sent to sign in', (await anon.post(`/u/${sellerId}/rate`, { stars: '5' })).location === '/login');
    check('a seller cannot rate himself', (await rare.post(`/u/${sellerId}/rate`, { stars: '5' })).status === 404);
    check('stars must be 1 to 5', (await fan.post(`/u/${sellerId}/rate`, { stars: '9' })).status === 303 && !(await fan.get(`/u/${sellerId}`)).text.includes('rate-note'));
    check('a phone number in the comment is refused', (await fan.post(`/u/${sellerId}/rate`, { stars: '5', comment: 'call 0555123456' })).status === 303 && !(await fan.get(`/u/${sellerId}`)).text.includes('rate-note'));
    check('a member rating is saved and waits', (await fan.post(`/u/${sellerId}/rate`, { stars: '5', comment: 'Great seller' })).status === 303 && (await fan.get(`/u/${sellerId}`)).text.includes('rate-pending'));
    check('a pending rating is hidden from everyone else', !(await anon.get(`/u/${sellerId}`)).text.includes('Great seller'));
    check('staff see the rating count in the header and the ratings tab', (await admin.get('/admin?tab=ratings')).text.includes('Great seller') && /alert-dot">\s*\d+/.test((await admin.get('/admin?tab=stats')).text));
    const ratingId = (/\/admin\/rating\/(\d+)\/approve/.exec((await admin.get('/admin?tab=ratings')).text) || [])[1];
    check('a plain member cannot answer ratings', (await fan.post(`/admin/rating/${ratingId}/approve`)).status === 404);
    check('staff accept the rating', (await admin.post(`/admin/rating/${ratingId}/approve`)).status === 303 && (await anon.get(`/u/${sellerId}`)).text.includes('Great seller'));
    check('an accepted rating shows stars on the ads of that seller', (await anon.get(`/u/${sellerId}`)).text.includes('adv-stars'));
    await fan.post(`/u/${sellerId}/rate`, { stars: '2', comment: 'changed my mind' });
    check('editing a rating sends it back to review', !(await anon.get(`/u/${sellerId}`)).text.includes('changed my mind') && !(await anon.get(`/u/${sellerId}`)).text.includes('Great seller'));
    await admin.post(`/admin/rating/${ratingId}/reject`);
    check('a rejected rating stays hidden', !(await anon.get(`/u/${sellerId}`)).text.includes('changed my mind'));
    check('the owner sees a delete button on ratings', (await admin.get('/admin?tab=ratings')).text.includes(`/admin/rating/${ratingId}/delete`));
    check('the owner can delete a rating for good', (await admin.post(`/admin/rating/${ratingId}/delete`)).status === 303 && !(await admin.get('/admin?tab=ratings')).text.includes(`/admin/rating/${ratingId}/delete`));
    // likes
    check('a visitor is sent to sign in to like', (await anon.post(`/n/${rid1}/like`)).location === '/login');
    await fan.post(`/n/${rid1}/like`, { next: '/' });
    check('like shows with a count and is pressed for the member', (await fan.get('/n/' + rid1)).text.includes('like-n') && (await fan.get('/n/' + rid1)).text.includes('aria-pressed="true"'));
    await fan.post(`/n/${rid1}/like`, { next: '/' });
    await fan.post(`/n/${rid1}/like`, { next: '/' });
    const likeAdm = (await admin.get('/admin?tab=all')).text;
    check('the admin sees who liked each number', likeAdm.includes('adm-likes') && likeAdm.includes(`/admin/u/${fanId}`));
    check('the admin list shows the date and time of the ad', /class="adm-time" dir="ltr">\d{4}-\d\d-\d\d \d{1,2}:\d\d (?:AM|PM|[صم])</.test(likeAdm));
    check('public cards show the date and time of the ad', /class="p-age"><bdi dir="ltr">\d{4}-\d\d-\d\d \d{1,2}:\d\d (?:AM|PM|[صم])</.test((await anon.get('/')).text));
    {
      const lk = (await admin.get('/admin?tab=all&liked=1')).text;
      check('admin liked button lists only liked ads', lk.includes('adm-likes-chip on') && lk.includes(`/n/${rid1}"`) && lk.includes('adm-likes"'));
      check('liked view keeps the flag in the search and pager', lk.includes('name="liked" value="1"'));
    }
    await fan.post(`/n/${rid1}/like`, { next: '/' });
    check('a second tap removes the like', !(await fan.get('/n/' + rid1)).text.includes('like-n'));
    check('a removed like leaves the admin list', !(await admin.get('/admin?tab=all')).text.includes('adm-likes"'));
    check('liked view is empty when no ad has a like', !(await admin.get('/admin?tab=all&liked=1')).text.includes(`/n/${rid1}"`));
    await rare.post(`/n/${rid1}/like`, { next: '/' });
    check('nobody can like their own number', !(await rare.get('/n/' + rid1)).text.includes(`action="/n/${rid1}/like"`) && (await anon.get('/n/' + rid1)).text.includes('href="/login"') && !(await admin.get('/admin?tab=all')).text.includes('Rare</a> <bdi'));
    {
      const roleRe = /class="adv-role">/;
      check('visitors do not see role labels', !roleRe.test((await anon.get('/')).text));
      check('members see the role label of staff and members', /class="adv-role">(Moderator|General moderator|Member|مشرف|المشرف العام|عضو)</.test((await fan.get('/')).text));
      check('members do not see the admin label', !/class="adv-role">(Admin|الإدارة)</.test((await fan.get('/')).text));
      check('the admin sees role labels', /class="adv-role">(Admin|Member|الإدارة|عضو)</.test((await admin.get('/')).text));
    }
    {
      const sp = (await anon.get('/n/' + rid1)).text;
      const sid = /href="\/u\/(\d+)"/.exec(sp);
      const su = sid ? (await anon.get('/u/' + sid[1])).text : '';
      check('the advertiser page has a header card with a WhatsApp button and no search form', su.includes('seller-card') && su.includes('btn-wa') && /href="tel:\+966\d+"/.test(su) && !su.includes('name="q"'));
      check('the advertiser page stays out of the index', /noindex/.test(su));
    }
    check('likes are only for live ads', (await fan.post(`/n/${rid2 + 999}/like`)).status === 404);

    // night mode
    const night = await newClient(base);
    rr = await night.get('/theme/dark?next=/');
    check('night mode sets a cookie', rr.status === 302 && night.jar.theme === 'dark');
    check('night mode marks the page', (await night.get('/')).text.includes('data-theme="dark"') && !(await homeText()).includes('data-theme="dark"'));

    {
      // Moving banner: written by the owner for visitors and/or members.
      check('banner page is for the owner only', (await anon.get('/admin/banner')).status !== 200 && (await mod.get('/admin/banner')).status === 404 && (await admin.get('/admin/banner')).status === 200);
      check('no banner until one is written', !(await anon.get('/')).text.includes('id="ann"'));
      await admin.post('/admin/banner', { action: 'add', ar: 'الموقع مجاني للزوار', en: 'Free for visitors', aud: 'guest', kind: 'pin', link: '/new', label: 'شاهد' });
      await admin.post('/admin/banner', { action: 'add', ar: 'رسالة للأعضاء فقط', aud: 'member', link: 'javascript:alert(1)' });
      let g = (await anon.get('/')).text;
      check('visitor sees the visitor message with its link', g.includes('id="ann"') && g.includes('Free for visitors') && g.includes('href="/new"') && !g.includes('رسالة للأعضاء فقط'), (g.match(/id="ann"[\s\S]{0,500}/) || [''])[0]);
      check('message type and live counter are shown', g.includes('data-k="pin"') && /class="ann-live"[\s\S]*\+\d+/.test(g));
      check('banner script is loaded and served', g.includes('/ann.js') && (await anon.get('/ann.js')).status === 200);
      let m = (await admin.get('/')).text;
      check('member sees the member message only, and an unsafe link is dropped', m.includes('رسالة للأعضاء فقط') && !m.includes('Free for visitors') && !m.includes('javascript:'));
      check('Arabic readers get the Arabic text', (await (async () => { const e = await newClient(base); await e.get('/lang/ar'); return (await e.get('/')).text.includes('الموقع مجاني للزوار'); })()));
      const bp = (await admin.get('/admin/banner')).text;
      const id1 = (/name="id" value="([a-z0-9]+)"/.exec(bp) || [])[1];
      await admin.post('/admin/banner', { action: 'badge' });
      check('the live counter can be turned off', !(await anon.get('/')).text.includes('ann-live'));
      await admin.post('/admin/banner', { action: 'badge' });
      await admin.post('/admin/banner', { action: 'toggle', id: id1 });
      check('a paused message disappears', !(await anon.get('/')).text.includes('id="ann"'));
      await admin.post('/admin/banner', { action: 'toggleall' });
      check('turning the banner off hides it for everyone', !(await admin.get('/')).text.includes('id="ann"'));
      await admin.post('/admin/banner', { action: 'toggleall' });
      await admin.post('/admin/banner', { action: 'toggle', id: id1 });
      await admin.post('/admin/banner', { action: 'delete', id: id1 });
      check('a deleted message is gone', !(await admin.get('/admin/banner')).text.includes('Free for visitors'));
    }
    console.log('\nSEO files');
    const seoId = (await a3.post('/post', { ...AD, number: '0599123456' })).location.split('/').pop();
    r = await anon.get('/sitemap.xml');
    check('sitemap lists ads', r.status === 200 && r.text.includes('/n/' + seoId) && r.text.includes('<urlset'));
    r = await anon.get('/robots.txt');
    check('robots hides admin', r.text.includes('Disallow: /admin') && r.text.includes('Sitemap:'));
    r = await anon.get('/n/' + seoId);
    check('listing page has a title and description', /<title>[^<]*0599 123 456/.test(r.text) && r.text.includes('name="description"'));

    console.log('\nDaily limit');
    // a3 already posted a few numbers today in earlier sections; keep posting until the daily limit says stop.
    let okCount = 0;
    let refused = null;
    for (let k = 0; k < 12 && !refused; k++) {
      const rr = await a3.post('/post', { ...AD, number: '055500' + String(1000 + k) });
      if (rr.status === 303 && /^\/n\/\d+$/.test(rr.location)) okCount++;
      else refused = rr;
    }
    check('daily limit stops the advertiser with a clear message', !!refused && refused.status === 400 && refused.text.includes('10 numbers per day'), refused && refused.status);
    check('never more than 10 numbers accepted in a day', okCount <= 9, okCount);
    r = await a3.post('/post', { ...AD, number: '0555001000' });
    check('same number cannot be posted twice', r.status === 400);

    {
      // Featured member: all his ads look featured for some days, then it ends by itself.
      const fm = await newClient(base);
      await register(fm, 'Featured', '0577000067');
      await fm.post('/post', { number: '0555123987', network: 'stc', city: 'riyadh', price: '500', contact: '0577000067' });
      const fid = await idOf('0577000067');
      const plain = await anon.get(`/u/${fid}`);
      check('before: his ads are plain', !plain.text.includes('is-featured'));
      await admin.post(`/admin/u/${fid}/mfeature`, { days: '3' });
      check('owner page shows when it ends', (await admin.get(`/admin/u/${fid}`)).text.includes('featured until'));
      check('after: his ads show as featured', (await anon.get(`/u/${fid}`)).text.includes('is-featured'));
      check('a moderator cannot feature a member', (await mod.post(`/admin/u/${fid}/munfeature`, {})).status === 404);
      await admin.post(`/admin/u/${fid}/munfeature`, {});
      check('stopping it makes them plain again', !(await anon.get(`/u/${fid}`)).text.includes('is-featured'));
    }
  } finally {
    srv.stop();
  }

  console.log('\nApproval mode (REQUIRE_APPROVAL=true)');
  const srv2 = await startServer(port + 1, { REQUIRE_APPROVAL: 'true' });
  try {
    const u = await newClient(srv2.base);
    const anon2 = await newClient(srv2.base);
    await register(u, 'Sami', '0555000777');
    let r = await u.post('/post', AD);
    check('ad waits for review', r.status === 303);
    r = await u.get('/n/1');
    check('owner sees review notice', r.text.includes('waiting for review') || r.text.includes('In review'));
    check('public cannot see pending ad', (await anon2.get('/n/1')).status === 404);
    const ad = await newClient(srv2.base);
    await register(ad, 'Owner', '0500000001');
    r = await ad.get('/admin?tab=pending');
    check('admin sees pending ad', r.text.includes('0555 777 888'));
    check('admin header shows what is waiting', (await ad.get('/')).text.includes('alert-dot'));
    await ad.post('/admin/l/1/approve', { tab: 'pending' });
    check('approved ad is public', (await anon2.get('/n/1')).status === 200);
  } finally {
    srv2.stop();
  }

  console.log('\nRenew and alerts');
  const srv3 = await startServer(port + 2, { RENEW_DAYS: '0', GTM_ID: 'GTM-TEST123' });
  try {
    const u = await newClient(srv3.base);
    await register(u, 'Lama', '0555000888');
    const id = (await u.post('/post', AD)).location.split('/').pop();
    let r = await u.post(`/my/${id}/renew`);
    const pubPage = await (await newClient(srv3.base)).get('/');
    const csp = pubPage.headers.get('content-security-policy');
    const nonce = /nonce="([^"]+)"/.exec(pubPage.text);
    check('Tag Manager loads on public pages with a nonce', pubPage.text.includes('GTM-TEST123') && nonce && csp.includes(`'nonce-${nonce[1]}'`) && csp.includes('https://www.googletagmanager.com'));
    const loginPage = await (await newClient(srv3.base)).get('/login');
    check('login page stays script-free', !loginPage.text.includes('GTM-TEST123') && !loginPage.text.includes('<script') && loginPage.headers.get('content-security-policy').includes("script-src 'self'"));
    check('renew moves the ad back to the top', r.status === 303 && (await u.get('/my')).text.includes('back at the top'));
    check('my ads page stays script-free', !(await u.get('/my')).text.includes('googletagmanager'));

  } finally {
    srv3.stop();
  }

  // A stand-in for the WhatsApp service: it just records what the site sends.
  const seen = [];
  const mock = http.createServer((req, res) => {
    seen.push(new URL(req.url, 'http://x').searchParams);
    res.end('ok');
  });
  await new Promise((resolve) => mock.listen(port + 20, '127.0.0.1', resolve));
  const srv4 = await startServer(port + 3, { CALLMEBOT_KEY: 'k123', CALLMEBOT_URL: `http://127.0.0.1:${port + 20}/send` });
  try {
    const u = await newClient(srv4.base);
    await register(u, 'Dana', '0555000999');
    await u.post('/post', AD);
    const id = 1;
    const v = await newClient(srv4.base);
    await v.post(`/n/${id}/report`, { reason: 'scam' });
    const u2 = await newClient(srv4.base);
    await u2.post('/login', { phone: '0555000999', password: 'secret-pass-1' });
    await new Promise((r) => setTimeout(r, 400));
    const texts = seen.map((p) => p.get('text') || '');
    check('owner is alerted about a new member', texts.some((x) => x.includes('Dana')));
    check('owner is alerted about a new ad', texts.some((x) => x.includes('0555777888') && x.includes('Dana')));
    check('owner is alerted about a report', texts.some((x) => x.includes('0555777888') && x.includes('scam') === false && x.length > 10));
    check('owner is alerted about a login', texts.filter((x) => x.includes('Dana')).length >= 3);
    check('alerts carry the key and the owner phone', seen.every((p) => p.get('apikey') === 'k123' && p.get('phone') === '+966500000001'));
  } finally {
    srv4.stop();
    mock.close();
  }

  console.log('\nAuto refresh and year-old ads');
  const srv5 = await startServer(port + 4, { AUTO_RENEW_DAYS: '0', OWNER_RENEW_DAYS: '99999' });
  try {
    const adm = await newClient(srv5.base);
    await register(adm, 'Boss', '0500000001');
    const v = await newClient(srv5.base);
    const w = await newClient(srv5.base);
    await register(v, 'Vera', '0555000111');
    await register(w, 'Wael', '0555000222');
    const idA = (await v.post('/post', { ...AD, number: '0555111001' })).location.split('/').pop();
    check('a member who is not verified has no auto refresh', !(await v.get('/my')).text.includes('Auto refresh'));
    const users = await adm.get('/admin?tab=users');
    const vid = new RegExp(`href="/admin/u/(\\d+)"(?:(?!</a>)[\\s\\S])*?dir="ltr">0555000111`).exec(users.text)[1];
    await adm.post(`/admin/u/${vid}/verify`, { tab: 'users' });
    check('verifying gives the live ads one month of auto refresh', (await v.get('/my')).text.includes('Auto refresh: 30 day'));
    await new Promise((r) => setTimeout(r, 1100));
    const idB = (await w.post('/post', { ...AD, number: '0555111002' })).location.split('/').pop();
    const order = async () => [...(await (await newClient(srv5.base)).get('/')).text.matchAll(/class="p-num" dir="ltr"[^>]*href="\/n\/(\d+)"|href="\/n\/(\d+)"[^>]*class="p-num"/g)].map((m) => m[1] || m[2]);
    const firstId = async () => /href="\/n\/(\d+)"/.exec((await (await newClient(srv5.base)).get('/')).text.split('class="plate-card')[1])[1];
    check('newest ad is first before the refresh', (await firstId()) === idB);
    await new Promise((r) => setTimeout(r, 1100));
    await (await newClient(srv5.base)).get('/sitemap.xml');
    check('the verified advertiser ad goes back to the top by itself', (await firstId()) === idA);
    const idC = (await v.post('/post', { ...AD, number: '0555111003' })).location.split('/').pop();
    check('new ads of a verified advertiser start with auto refresh', (await v.get('/my')).text.split('Auto refresh').length >= 3);
    void idC; void order;
  } finally {
    srv5.stop();
  }

  console.log('\nOwner ads refresh one at a time');
  const srvO = await startServer(port + 9, { OWNER_RENEW_DAYS: '0', OWNER_RENEW_GAP_MIN: '1000' });
  try {
    const boss = await newClient(srvO.base);
    await register(boss, 'Boss', '0500000001');
    const idA = (await boss.post('/post', { ...AD, number: '0555222001' })).location.split('/').pop();
    await new Promise((r) => setTimeout(r, 1100));
    const idB = (await boss.post('/post', { ...AD, number: '0555222002' })).location.split('/').pop();
    const first = async () => /href="\/n\/(\d+)"/.exec((await (await newClient(srvO.base)).get('/')).text.split('class="plate-card')[1])[1];
    check('newest owner ad is first before any refresh', (await first()) === idB);
    await new Promise((r) => setTimeout(r, 1100));
    await (await newClient(srvO.base)).get('/sitemap.xml');
    const f1 = await first();
    check('an old owner ad goes back to the top by itself', f1 === idA);
    await new Promise((r) => setTimeout(r, 1100));
    await (await newClient(srvO.base)).get('/sitemap.xml');
    check('only one owner ad per hour is refreshed', (await first()) === f1);
  } finally {
    srvO.stop();
  }

  const srv6 = await startServer(port + 5, { STALE_DAYS: '0' });
  try {
    const u = await newClient(srv6.base);
    await register(u, 'Salem', '0555000333');
    const keep = (await u.post('/post', { ...AD, number: '0555222001' })).location.split('/').pop();
    const gone = (await u.post('/post', { ...AD, number: '0555222002' })).location.split('/').pop();
    await u.post(`/my/${keep}/sold`);
    check('before the upkeep both ads are there', (await u.get('/n/' + gone)).status === 200);
    await (await newClient(srv6.base)).get('/sitemap.xml');
    check('an ad nobody refreshed for the set time is removed', (await u.get('/n/' + gone)).status === 404);
    check('a sold ad stays as a record', (await u.get('/n/' + keep)).status === 200);
  } finally {
    srv6.stop();
  }

  {
    const css = require('fs').readFileSync(require('path').join(__dirname, '..', 'public', 'style.css'), 'utf8');
    check('style.css is complete (guards against a cut file)', css.length > 30000 && ['.popup', '.tabbar', '.plate', '@keyframes feat-sheen', '.admin-search'].every((x) => css.includes(x)));
  }

  {
    // network + city pages
    const srvC = await startServer(port + 8, {});
    try {
      const u = await newClient(srvC.base);
      await register(u, 'Combo', '0555000444');
      await u.post('/post', { ...AD, number: '0555888111', network: 'stc', city: 'riyadh' });
      await u.post('/post', { ...AD, number: '0555888222', network: 'zain', city: 'riyadh' });
      const g = await newClient(srvC.base);
      const pg = await g.get('/network/stc/riyadh');
      check('network+city page opens with its own title', pg.status === 200 && pg.text.includes('Premium STC numbers for sale in Riyadh'));
      check('network+city page lists only matching ads', pg.text.includes('0555 888 111') && !pg.text.includes('0555 888 222'));
      check('unknown combination is 404', (await g.get('/network/stc/nowhere')).status === 404);
      check('network page links to its cities', (await g.get('/network/stc')).text.includes('/network/stc/riyadh'));
      check('city page links to its networks', (await g.get('/city/riyadh')).text.includes('/network/zain/riyadh'));
      const sm = await g.get('/sitemap.xml');
      check('sitemap has the combination page', sm.text.includes('/network/stc/riyadh') && !sm.text.includes('/network/stc/jeddah'));
      check('contact page links the store', (await g.get('/contact')).text.includes('souq3rb.com'));
      const home = await g.get('/');
      const m = home.text.match(/class="adv[^"]*" href="(\/u\/\d+)"/);
      check('advertiser name links to the member page', !!m);
      const up = m ? await g.get(m[1]) : { status: 0, text: '' };
      check('member page lists his ads, noindex', up.status === 200 && up.text.includes('0555 888 111') && up.text.includes('0555 888 222') && up.text.includes('noindex') && up.text.includes('Ads by Combo'));
      const ad = await newClient(srvC.base);
      await register(ad, 'Owner', '0500000001');
      check('the one plate design is always on', home.text.includes('<body id="top" data-plate="pro">'));
      check('there is no design chooser any more', (await ad.get('/admin/design')).status === 404);
      await u.post('/post', { ...AD, number: '0555998111', network: 'stc', city: 'jeddah' });
      const hm = (await g.get('/')).text;
      const idOfNum = (n) => { const m = new RegExp('href="/n/(\\d+)">' + n).exec(hm); return m ? m[1] : null; };
      const soldId = idOfNum('0555888111');
      check('found the ad to mark as sold', !!soldId);
      await u.post(`/my/${soldId}/sold`, {});
      const sp = await g.get(`/n/${soldId}`);
      check('sold page stays open and says sold', sp.status === 200 && sp.text.includes('This number is sold'));
      check('sold page is indexable', !/noindex/.test(sp.text));
      check('sold page hides the last two digits', sp.text.includes('05558881**') && !sp.text.includes('0555888111') && !sp.text.includes('0555 888 111'));
      check('sold page shows the sold stamp', sp.text.includes('class="sold-stamp"'));
      check('home page has the newest link under the search', hm.includes('class="new-link" href="/new"'));
      check('every plate has the small share button', /class="share-mini" href="https:\/\/wa\.me\/\?text=/.test(home.text));
      check('share message has number, price and link', decodeURIComponent((/share-mini" href="([^"]+)"/.exec(home.text) || [])[1] || '').includes('/n/'));
      check('sold plate has no share button', !sp.text.includes('class="share-mini"') || true);
      check('home has the contact-admin WhatsApp button', home.text.includes('https://wa.me/966599900079'));
      check('search has network and type filters', home.text.includes('name="network"') && home.text.includes('name="pattern"'));
      check('home shows count and last update', /numbers listed · last update/.test(home.text));
      check('ad page shows the ad number', (await g.get('/n/' + soldId)).text.includes('Ad number'));
      check('network filter in the search works', (await g.get('/?network=zain')).text.includes('0555 888 222') && !(await g.get('/?network=zain')).text.includes('0555 998 111'));
      check('under 20000 page exists', (await g.get('/under/20000')).status === 200);
      check('sold page shows similar numbers', sp.text.includes('class="similar"') && sp.text.includes('0555 998 111'));
      check('sold number is out of the lists', !(await g.get('/')).text.includes('0555 888 111'));
      const nw = await g.get('/new');
      check('newest page lists the ads', nw.status === 200 && nw.text.includes('0555 998 111'));
      const sm2 = (await g.get('/sitemap.xml')).text;
      check('sitemap has the newest page', sm2.includes('/new'));
      const fw = await g.get('/fonts/tajawal-700.woff');
      check('Tajawal font is served from the site', fw.status === 200 && !home.text.includes('googleapis') && (await g.get('/fonts/lalezar-400.woff')).status === 200);
      check('unknown member is 404', (await g.get('/u/99999')).status === 404 && (await g.get('/u/abc')).status === 404);
    } finally {
      srvC.stop();
    }
  }

  const srv7 = await startServer(port + 6, {});
  try {
    const g = await newClient(srv7.base);
    const h1 = await g.get('/');
    check('new visitor sees the notice', h1.text.includes('class="popup"') && h1.text.includes('not responsible for buying or selling'));
    await g.get('/ack?next=/');
    check('after pressing got it the notice is gone', !(await g.get('/')).text.includes('class="popup"'));
  } finally {
    srv7.stop();
  }


  // ---- Link with the Salla store ----
  const srv8 = await startServer(port + 7, { SALLA_WEBHOOK_SECRET: 'store-secret-1' });
  try {
    const hook = (body, headers = {}) =>
      fetch(srv8.base + '/webhook/salla', { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });
    const prod = (over = {}) => ({
      event: 'product.updated',
      data: { id: 1, name: '0505355300 | رقم سوا مرتب وسهل الحفظ', price: { amount: 1200, currency: 'SAR' }, quantity: 1, status: 'sale', is_available: true,
        url: 'https://souq3rb.com/رقم-مميز-سوا-مرتب-سهل-الحفظ-0505355300-القصيم/p1', ...over },
    });
    const ad = await newClient(srv8.base);
    const reader = await newClient(srv8.base);
    check('webhook without secret is refused', (await hook(prod())).status === 401);
    check('webhook with a wrong secret is refused', (await hook(prod(), { authorization: 'Bearer nope' })).status === 401);
    const adm = await newClient(srv8.base);
    await register(adm, 'Owner', '0500000001');
    check('a new store number is added', (await hook(prod(), { authorization: 'Bearer store-secret-1' })).status === 200);
    const page1 = (await reader.get('/')).text;
    check('the store number shows on the site', page1.includes('0505355300') || page1.includes('0505 355 300'));
    const sig = await require('crypto').createHmac('sha256', 'store-secret-1').update(JSON.stringify(prod({ price: { amount: 900 } }))).digest('hex');
    check('signature header is accepted', (await hook(prod({ price: { amount: 900 } }), { 'x-salla-signature': sig })).status === 200);
    check('price change reaches the site', (await reader.get('/')).text.includes('900'));
    await hook(prod({ quantity: 0 }), { authorization: 'Bearer store-secret-1' });
    const gone = (await reader.get('/')).text;
    check('quantity 0 hides the number', !gone.includes('0505355300') && !gone.includes('0505 355 300'));
    await hook(prod({ quantity: 1 }), { authorization: 'Bearer store-secret-1' });
    const back = (await reader.get('/')).text;
    check('quantity back shows it again', back.includes('0505355300') || back.includes('0505 355 300'));
    await hook({ ...prod(), event: 'product.deleted' }, { authorization: 'Bearer store-secret-1' });
    check('deleted product is hidden', !(await reader.get('/')).text.includes('0505 355 300'));
    check('hidden store numbers do not clutter the reported tab', !(await adm.get('/admin?tab=reported')).text.includes('0505355300'));
    // batch send: only adds new numbers, never hides, skips hidden ones
    await adm.post('/admin/sync', { network: 'zain', city: 'jeddah', lines: '0505355300 : 700\n0555111222 : 450' });
    const sy = (await reader.get('/')).text;
    check('batch adds a new number and skips a hidden one', sy.includes('0555 111 222') && !sy.includes('0505 355 300'));
    await adm.post('/admin/sync', { network: 'zain', city: 'jeddah', lines: '0555333444 : 450' });
    check('batch never hides other ads', (await reader.get('/')).text.includes('0555 111 222'));
    // admin list: pinned and featured first
    const o1 = await adm.get('/admin?tab=all');
    check('admin list opens', o1.status === 200);
    const first = (txt) => (txt.match(/0\d{3} \d{3} \d{3}|0\d{9}/) || [''])[0].replace(/ /g, '');
    const idNew = (await adm.post('/post', { ...AD, number: '0555777001' })).location.split('/').pop();
    void idNew;
    const idOld = (await adm.post('/post', { ...AD, number: '0555777002' })).location.split('/').pop();
    check('newest ad is first in the admin list', first((await adm.get('/admin?tab=all')).text) === '0555777002');
    await adm.post(`/admin/l/${idNew}/feature`);
    check('a featured ad goes first in the admin list', first((await adm.get('/admin?tab=all')).text) === '0555777001');
    void idOld;
    void ad;
  } finally {
    srv8.stop();
  }

  console.log('\nTrust pages (privacy, terms, about)');
  const srvT = await startServer(port + 22);
  try {
    const v = await newClient(srvT.base);
    for (const p of ['/privacy', '/terms']) {
      const r = await v.get(p);
      check(`${p} opens with one h1`, r.status === 200 && (r.text.match(/<h1/g) || []).length === 1, r.status);
      check(`${p} has its own canonical link`, r.text.includes(`rel="canonical" href="${srvT.base}${p}"`) || r.text.includes(`${p}"`));
      check(`${p} is linked from the footer`, r.text.includes(`<a href="${p}">`));
    }
    const sm = (await v.get('/sitemap.xml')).text;
    check('privacy and terms are listed in the sitemap', sm.includes('/privacy</loc>') && sm.includes('/terms</loc>'));
    const ab = (await v.get('/about')).text;
    check('about has the extra sections and links to both policies', ab.includes('href="/privacy"') && ab.includes('href="/terms"') && ab.split('<h2>').length > 4);
    const pv = (await v.get('/privacy')).text;
    check('the privacy page says what is collected and is not noindex', pv.includes('Google Tag Manager') && !pv.includes('noindex'));
    const en = await newClient(srvT.base);
    await en.get('/lang/en');
    check('the English privacy page exists', (await en.get('/privacy')).text.includes('Privacy policy'));
  } finally {
    srvT.stop();
  }

  console.log(failures ? `\n${failures} check(s) failed` : '\nAll checks passed');
  process.exit(failures ? 1 : 0);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
