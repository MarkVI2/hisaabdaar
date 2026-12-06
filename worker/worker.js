// API for the PWA. Stores only ciphertext, token hashes and salted payee hashes; static files in web/ are served by Workers Assets.
import { seal, sha256, knownHash, b64 } from '../web/crypto.js';
import { parseSms, parseCardBill, isNoise, buildRules, categorise, merchantKey } from '../web/parse.js';
import { DEFAULTS } from '../web/budget.js';

// API answers are never cached anywhere and never content-sniffed
const json = (data, status = 200) => Response.json(data, { status, headers: { 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' } });
const bad = (status, error) => json({ error }, status);
const kvGet = async (db, k) => JSON.parse((await db.prepare('SELECT v FROM kv WHERE k = ?').bind(k).first())?.v ?? 'null');
const kvSet = (db, k, v) => db.prepare('INSERT OR REPLACE INTO kv (k, v) VALUES (?, ?)').bind(k, JSON.stringify(v)).run();
const b64u = buf => b64(buf).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const istToday = () => new Date(Date.now() + 5.5 * 36e5).toISOString().slice(0, 10);
const ECDSA = { name: 'ECDSA', namedCurve: 'P-256' };
const DEFAULT_RULES = buildRules(DEFAULTS);

// Notification text lives here, never amounts or names. The service worker fetches it after a (payload-less) push.
const NOTICES = {
  classify: n => ({ title: 'New payment to sort', body: n > 1 ? `${n} payments need a category. Tap to choose.` : 'A payment needs a category. Tap to choose one.', tab: 'txns', tag: 'classify' }),
  unread: () => ({ title: "Couldn't read a bank message", body: 'Tap to see it in Settings → Unrecognised messages.', tab: 'settings', tag: 'unread' }),
  due: () => ({ title: 'Due tomorrow', body: 'A bill, card payment or deposit is due tomorrow. Tap to see it.', tab: 'today', tag: 'due' }),
  sip: () => ({ title: 'Top up for your SIP', body: 'Your SIP is debited tomorrow and that account looks short. Tap to see how much to move.', tab: 'today', tag: 'sip' }),
  test: () => ({ title: 'Notifications are on', body: "You'll hear from me when a payment needs a category or your SIP account is short.", tab: 'today', tag: 'test' }),
};

async function lazy(db, k, make) {
  if (!(await kvGet(db, k))) await db.prepare('INSERT OR IGNORE INTO kv (k, v) VALUES (?, ?)').bind(k, JSON.stringify(await make())).run();
  return kvGet(db, k);
}
const vapid = db => lazy(db, 'vapid', async () => {
  const k = await crypto.subtle.generateKey(ECDSA, true, ['sign', 'verify']);
  return { priv: await crypto.subtle.exportKey('jwk', k.privateKey), pub: b64u(await crypto.subtle.exportKey('raw', k.publicKey)) };
});
// Wrong passphrase / recovery tokens: 3 per network address, then that address waits 15 min (doubling each round, at most
// a day). While it waits even the right token is refused, so a guesser learns nothing. Counted per address (IPv6: per /64),
// so a stranger can't lock your own devices out from their network.
// ponytail: one kv row per address that ever guessed wrong; prune them in scheduled() if that table ever grows large.
const TRIES = 3;
async function guard(db, req, kind, ok) {
  const ip = req.headers.get('cf-connecting-ip') || 'local', k = `fail:${kind}:${ip.includes(':') ? ip.split(':').slice(0, 4).join(':') : ip}`;
  const f = await kvGet(db, k);
  if (f?.until > Date.now()) return json({ error: 'too many tries', until: f.until }, 429);
  if (ok) { if (f) await db.prepare('DELETE FROM kv WHERE k = ?').bind(k).run(); return null; }
  const n = (f?.n || 0) + 1, until = n % TRIES ? 0 : Date.now() + Math.min(864e5, 15 * 60e3 * 2 ** (n / TRIES - 1));
  await kvSet(db, k, { n, until });
  return until ? json({ error: 'too many tries', until }, 429) : json({ error: 'unauthorised', left: TRIES - (n % TRIES) }, 401);
}
// A request body of at most max bytes, or null. Content-Length can be left out (chunked), so the stream itself is counted.
async function capped(req, max) {
  if (+req.headers.get('content-length') > max) return null;
  const r = req.body?.getReader(), parts = [];
  for (let n = 0, c; r && !(c = await r.read()).done;) { if ((n += c.value.length) > max) { await r.cancel(); return null; } parts.push(c.value); }
  return new TextDecoder().decode(await new Blob(parts).arrayBuffer());
}
const isWrap = w => typeof w?.iv === 'string' && typeof w?.ct === 'string' && w.iv.length < 40 && w.ct.length < 200;
// Browsers' push services only: the Worker never posts to an address someone made up.
const PUSH_HOSTS = /(?:^|\.)(?:push\.apple\.com|fcm\.googleapis\.com|push\.services\.mozilla\.com|notify\.windows\.com)$/;
const pushOk = e => URL.canParse(e) && new URL(e).protocol === 'https:' && PUSH_HOSTS.test(new URL(e).hostname);

const salt = db => lazy(db, 'salt', () => b64(crypto.getRandomValues(new Uint8Array(16))));

// Web Push with VAPID (RFC 8292), no payload: nothing for Apple/Google's push relay to read.
// ---- Zerodha Kite (free "Personal" API): read holdings once per sync, keep nothing ----
const KITE = env => env.KITE_API || 'https://api.kite.trade'; // overridable only so tests can use a fake Kite
const hex = async s => [...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s)))].map(b => b.toString(16).padStart(2, '0')).join('');

// Back to the app, which shows the result as a card over the Invest screen
const backToApp = (origin, params) => Response.redirect(`${origin}/?${new URLSearchParams(params)}#invest`, 302);

async function kiteCallback(env, ctx, db, row, q, origin) {
  const st = await kvGet(db, 'kiteState');
  // a forged callback (wrong state) changes nothing, so it can't cancel the sync you started
  if (!row || !st || q.get('state') !== st.state) return backToApp(origin, { kite: 'error', msg: 'That sync link expired. Tap Sync from Kite again.' });
  await kvSet(db, 'kiteState', null); // one attempt per Sync tap
  if (Date.now() - st.at > 10 * 60e3) return backToApp(origin, { kite: 'error', msg: 'That sync link expired. Tap Sync from Kite again.' });
  if (q.get('status') !== 'success' || !q.get('request_token')) return backToApp(origin, { kite: 'error', msg: 'Sync cancelled. Nothing was changed.' });
  try {
    const key = env.KITE_API_KEY, rt = q.get('request_token'), v3 = { 'X-Kite-Version': '3' };
    const sess = await (await fetch(KITE(env) + '/session/token', { method: 'POST', headers: { ...v3, 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ api_key: key, request_token: rt, checksum: await hex(key + rt + env.KITE_API_SECRET) }) })).json();
    const token = sess?.data?.access_token;
    if (!token) throw new Error(sess?.message || 'login failed');
    const auth = { ...v3, Authorization: `token ${key}:${token}` };
    const get = async path => (await (await fetch(KITE(env) + path, { headers: auth })).json())?.data || [];
    const [stocks, mf] = await Promise.all([get('/portfolio/holdings'), get('/mf/holdings')]); // read-only calls; no order endpoint is ever used
    ctx?.waitUntil(fetch(`${KITE(env)}/session/token?api_key=${encodeURIComponent(key)}&access_token=${encodeURIComponent(token)}`, { method: 'DELETE', headers: v3 }).catch(() => {}));
    const payload = { at: Date.now(),
      // quantity (settled) + t1 (bought, settling) + collateral (pledged, still yours)
      stocks: stocks.map(x => ({ symbol: x.tradingsymbol, exchange: x.exchange, qty: (x.quantity || 0) + (x.t1_quantity || 0) + (x.collateral_quantity || 0), avg: x.average_price, price: x.last_price })).filter(x => x.qty > 0),
      mf: mf.map(x => ({ symbol: x.tradingsymbol, fund: x.fund, qty: x.quantity, avg: x.average_price, price: x.last_price })).filter(x => x.qty > 0) };
    await kvSet(db, 'kiteSealed', await seal(JSON.parse(row.pubkey), payload)); // readable only by your devices
    await kvSet(db, 'kiteLast', { at: payload.at, stocks: payload.stocks.length, mf: payload.mf.length, rawStocks: stocks.length, rawMf: mf.length }); // counts only, for diagnosis
    return backToApp(origin, { kite: String(payload.stocks.length + payload.mf.length) });
  } catch (e) { return backToApp(origin, { kite: 'error', msg: 'Zerodha said: ' + String(e.message).slice(0, 160) }); }
}

async function notify(env, kind) {
  const db = env.DB, prev = await kvGet(db, 'notice');
  await kvSet(db, 'notice', { kind, n: kind === 'classify' && prev?.kind === 'classify' ? prev.n + 1 : 1 });
  const { priv, pub } = await vapid(db), sub = (await kvGet(db, 'origin')) || 'https://localhost';
  const key = await crypto.subtle.importKey('jwk', priv, ECDSA, false, ['sign']);
  const enc = o => b64u(new TextEncoder().encode(JSON.stringify(o)));
  const sent = [];
  for (const { endpoint } of (await db.prepare('SELECT endpoint FROM push').all()).results) {
    const unsigned = `${enc({ typ: 'JWT', alg: 'ES256' })}.${enc({ aud: new URL(endpoint).origin, exp: Math.floor(Date.now() / 1000) + 12 * 3600, sub })}`;
    const sig = b64u(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key, new TextEncoder().encode(unsigned)));
    const r = await fetch(endpoint, { method: 'POST', body: '', headers: { TTL: '86400', Urgency: 'high', Authorization: `vapid t=${unsigned}.${sig}, k=${pub}` } }).catch(() => null);
    if (r && (r.status === 404 || r.status === 410)) await db.prepare('DELETE FROM push WHERE endpoint = ?').bind(endpoint).run(); // device unsubscribed
    sent.push(r?.status ?? 'error');
  }
  return sent;
}

// Runs on each incoming SMS, while the plaintext is in memory anyway: ping only for payments it can't place.
async function classifyCheck(env, msg) {
  if (isNoise(msg.text) || parseCardBill(msg.text, msg.from)) return; // a card bill is shown on Today, never asked about
  const t = parseSms(msg.text, msg.from);
  if (!t) return notify(env, 'unread');
  if (t.ref) { // the SMS and the email of one payment carry the same UPI reference: ask about it once (salted hashes only)
    const r = await knownHash(await salt(env.DB), 'ref:' + t.ref), seen = (await kvGet(env.DB, 'refs')) || [];
    if (seen.includes(r)) return;
    await kvSet(env.DB, 'refs', [...seen, r].slice(-200));
  }
  const h = await knownHash(await salt(env.DB), merchantKey(t.desc));
  if (((await kvGet(env.DB, 'ask')) || []).includes(h)) return notify(env, 'classify'); // a friend: each payment, in or out, needs its purpose
  if (t.dir !== 'dr' || categorise(t, DEFAULT_RULES) !== 'Other') return;
  if (new Set((await kvGet(env.DB, 'known')) || []).has(h)) return;
  await notify(env, 'classify');
}

export default {
  async fetch(req, env, ctx) {
    const url = new URL(req.url), p = url.pathname, m = req.method, db = env.DB;
    if (!p.startsWith('/api/')) return bad(404, 'not found');
    const row = await db.prepare('SELECT * FROM vault WHERE id = 1').first();
    const token = (req.headers.get('authorization') || '').replace(/^Bearer\s+/i, '');
    const hash = token ? await sha256(token) : null;

    // After a recovery the passphrase opens a wrapped copy of the vault bits (kv "pass"), with its own salt.
    if (p === '/api/salt') {
      if (!row) return json({ error: 'not initialised', setup: !!env.SETUP_CODE }, 404);
      const pass = await kvGet(db, 'pass');
      return json({ salt: pass?.salt ?? row.salt, wrapped: !!pass });
    }
    if ((p === '/api/unlock' || p === '/api/recover') && m === 'POST') {
      const lock = row && (await kvGet(db, p === '/api/unlock' ? 'pass' : 'rec'));
      if (!lock) return bad(404, p === '/api/unlock' ? 'no wrapped passphrase' : 'no recovery phrase was set up');
      const g = await guard(db, req, p === '/api/unlock' ? 'pass' : 'rec', (await sha256(String((await req.json())?.token))) === lock.hash);
      return g || json({ wrap: lock.wrap });
    }

    // One-time setup. npm run setup sets a SETUP_CODE, so only the person who deployed can create the vault.
    // No code on the server (deployed some other way) = nobody can, except on localhost for development.
    if (p === '/api/init' && m === 'POST') {
      if (row) return bad(409, 'already initialised');
      const b = await req.json();
      if (env.SETUP_CODE ? b.setupCode !== env.SETUP_CODE : url.hostname !== 'localhost') return bad(403, 'wrong setup code');
      await db.prepare('INSERT INTO vault (id, ver, blob, salt, auth_hash, inbox_hash, pubkey) VALUES (1, 1, ?, ?, ?, ?, ?)')
        .bind(b.blob, b.salt, b.authHash, b.inboxHash, JSON.stringify(b.pubkey)).run();
      return json({ ver: 1 });
    }

    // iPhone Shortcut posts each bank SMS here with the write-only inbox token. Sealed before storing.
    if (p === '/api/inbox' && m === 'POST') {
      const body = await capped(req, 4000); // before parsing anything
      if (body == null) return bad(413, 'too long');
      let msg;
      try { msg = JSON.parse(body); } catch { msg = { text: body }; }
      // Shape of the last Shortcut request, for debugging the automation (never the content).
      const shape = { at: Date.now(), token: !token ? 'missing' : row && hash === row.inbox_hash ? 'ok' : 'wrong', type: req.headers.get('content-type'),
        fields: msg && typeof msg === 'object' ? Object.entries(msg).slice(0, 10).map(([k, v]) => [k, Array.isArray(v) ? 'array' : typeof v, typeof v === 'string' ? v.length : v && typeof v === 'object' ? Object.keys(v).slice(0, 8) : null]) : typeof msg,
        bodyLen: body.length };
      // at most one write a minute for a wrong token, so strangers can't use up the free daily database writes
      const ok = row && hash === row.inbox_hash;
      if (ok || Date.now() - ((await kvGet(db, 'lastInbox'))?.at || 0) > 60e3) ctx?.waitUntil(kvSet(db, 'lastInbox', shape));
      if (!ok) return bad(401, 'unauthorised');
      if (body.length > 4000) return bad(413, 'too long');
      // a leaked SMS token can't fill the database: 500 unread messages is months of normal use
      if ((await db.prepare('SELECT COUNT(*) AS n FROM inbox').first()).n >= 500) return bad(429, 'inbox full: open the app to collect messages');
      // Shortcuts makes it easy to leave the JSON key blank or named differently: take any text we were given.
      const vals = msg && typeof msg === 'object' ? Object.entries(msg) : [];
      const pick = re => vals.find(([k, v]) => re.test(k) && typeof v === 'string')?.[1];
      // …or nested one level down (a whole Message object instead of its Content): first longish string with a digit.
      const deep = v => (typeof v === 'string' ? (v.length > 15 && /\d/.test(v) ? v : null) : v && typeof v === 'object' ? Object.values(v).map(deep).find(Boolean) : null);
      const text = (msg?.text ?? pick(/^(text|content|body|message|sms)?$/i)) || deep(msg) || '';
      msg = { text: String(text ?? ''), from: String(msg?.from ?? pick(/^(from|sender)$/i) ?? ''), at: Date.now() };
      if (!msg.text.trim()) return json({ ok: true, ignored: 'empty message' }); // e.g. the automation run by hand from Shortcuts
      await db.prepare('INSERT INTO inbox (sealed, created) VALUES (?, ?)').bind(await seal(JSON.parse(row.pubkey), msg), Date.now()).run();
      ctx?.waitUntil(classifyCheck(env, msg).catch(e => console.log('classify ping failed', e.message)));
      return json({ ok: true });
    }

    // Statements and CAS PDFs from your mailbox (the Apps Script in Settings → Mailbox), with the same write-only token.
    // Sealed into the inbox like an SMS; at most 10 wait at a time, each under 1 MB.
    if (p === '/api/docs' && m === 'POST') {
      if (+req.headers.get('content-length') > 1_450_000) return bad(413, 'too big');
      if (!row || hash !== row.inbox_hash) return bad(401, 'unauthorised');
      const t = await capped(req, 1_450_000);
      if (t == null) return bad(413, 'too big');
      let b = null;
      try { b = JSON.parse(t); } catch {}
      if (b?.pdf?.length > 1_400_000) return bad(413, 'too big');
      if (typeof b?.pdf !== 'string' || !/^[A-Za-z0-9+/=]+$/.test(b.pdf)) return bad(400, 'send { pdf: base64, name, from, subject }');
      // every message counts toward the 500 a leaked token can leave waiting; big ones also toward 10 documents
      const w = await db.prepare('SELECT COUNT(*) AS n, COALESCE(SUM(length(sealed) > 8000), 0) AS big FROM inbox').first();
      if (w.n >= 500 || w.big >= 10) return bad(429, 'documents waiting: open the app to collect them');
      const doc = { name: String(b.name ?? 'document.pdf').slice(0, 120), subject: String(b.subject ?? '').slice(0, 200), pdf: b.pdf };
      await db.prepare('INSERT INTO inbox (sealed, created) VALUES (?, ?)').bind(await seal(JSON.parse(row.pubkey), { text: '', from: String(b.from ?? '').slice(0, 200), at: Date.now(), doc }), Date.now()).run();
      return json({ ok: true });
    }

    // Zerodha sends the browser back here after you log in (no app token on a redirect; the one-time state proves it's yours)
    if (p === '/api/kite/callback') return kiteCallback(env, ctx, db, row, url.searchParams, url.origin);

    // The notice token (all a locked device keeps) opens the generic notification text and nothing else.
    if (p === '/api/notice' && m === 'GET') {
      if (!row || !hash) return bad(401, 'unauthorised');
      const g = await guard(db, req, 'pass', hash === row.auth_hash || hash === (await kvGet(db, 'noticeHash')));
      if (g) return g;
      const n = (await kvGet(db, 'notice')) || { kind: 'test', n: 1 };
      return json(NOTICES[n.kind](n.n));
    }

    if (!row || !hash) return bad(401, 'unauthorised');
    const g = await guard(db, req, 'pass', hash === row.auth_hash);
    if (g) return g;

    // Recovery phrase (Settings) and the new passphrase chosen with it: each stores the vault bits wrapped by its own secret.
    if (p === '/api/recovery' && m === 'PUT') {
      const b = await req.json();
      if (typeof b?.hash !== 'string' || b.hash.length !== 44 || !isWrap(b.wrap)) return bad(400, 'bad recovery phrase');
      await kvSet(db, 'rec', { hash: b.hash, wrap: { iv: b.wrap.iv, ct: b.wrap.ct } });
      return json({ ok: true });
    }
    if (p === '/api/passphrase' && m === 'PUT') {
      const b = await req.json();
      if (typeof b?.hash !== 'string' || b.hash.length !== 44 || typeof b.salt !== 'string' || b.salt.length !== 24 || !isWrap(b.wrap)) return bad(400, 'bad passphrase');
      await kvSet(db, 'pass', { salt: b.salt, hash: b.hash, wrap: { iv: b.wrap.iv, ct: b.wrap.ct } });
      return json({ ok: true });
    }

    if (p === '/api/kite/start' && m === 'POST') {
      if (!env.KITE_API_KEY || !env.KITE_API_SECRET) return bad(400, "Kite isn't set up on this server yet (README → Zerodha Kite).");
      const state = b64u(crypto.getRandomValues(new Uint8Array(16)));
      await kvSet(db, 'kiteState', { state, at: Date.now() });
      return json({ url: `https://kite.zerodha.com/connect/login?v=3&api_key=${encodeURIComponent(env.KITE_API_KEY)}&redirect_params=${encodeURIComponent('state=' + state)}` });
    }
    // kept until the app confirms it saved them (DELETE), so a failed save can simply retry
    if (p === '/api/kite/result' && m === 'GET') return json({ sealed: await kvGet(db, 'kiteSealed') });
    if (p === '/api/kite/result' && m === 'DELETE') { await kvSet(db, 'kiteSealed', null); return json({ ok: true }); }

    if (p === '/api/vault' && m === 'GET') return json({ ver: row.ver, blob: row.blob });
    if (p === '/api/vault' && m === 'PUT') {
      const b = await req.json();
      const r = await db.prepare('UPDATE vault SET blob = ?, ver = ver + 1 WHERE id = 1 AND ver = ?').bind(b.blob, b.ver).run();
      return r.meta.changes ? json({ ver: b.ver + 1 }) : bad(409, 'stale version');
    }
    if (p === '/api/inbox' && m === 'GET') {
      const n = await kvGet(db, 'notice');
      if (n?.kind === 'classify' && n.n) await kvSet(db, 'notice', { ...n, n: 0 }); // you're looking now: restart the count
      return json((await db.prepare('SELECT id, sealed FROM inbox ORDER BY id').all()).results);
    }
    // A new SMS token (Settings → Bank SMS), when the old one may have leaked. Needs the passphrase-derived token.
    if (p === '/api/inbox/token' && m === 'PUT') {
      const h = (await req.json())?.inboxHash;
      if (typeof h !== 'string' || h.length !== 44) return bad(400, 'bad token hash');
      await db.prepare('UPDATE vault SET inbox_hash = ? WHERE id = 1').bind(h).run();
      return json({ ok: true });
    }
    if (p === '/api/inbox' && m === 'DELETE') {
      await db.prepare('DELETE FROM inbox WHERE id <= ?').bind(+url.searchParams.get('upto') || 0).run();
      return json({ ok: true });
    }

    // Notifications
    if (p === '/api/config') return json({ vapid: (await vapid(db)).pub, salt: await salt(db) });
    if (p === '/api/push' && m === 'POST') {
      const sub = await req.json();
      if (!pushOk(sub?.endpoint) && url.hostname !== 'localhost') return bad(400, 'bad subscription'); // any address only for local dev
      await db.prepare('INSERT OR REPLACE INTO push (endpoint, sub) VALUES (?, ?)').bind(sub.endpoint, JSON.stringify(sub)).run();
      await kvSet(db, 'origin', url.origin); // VAPID "sub" claim
      return json({ ok: true });
    }
    if (p === '/api/push/test' && m === 'POST') return json({ sent: await notify(env, 'test') });
    if (p === '/api/debug/inbox') return json(await kvGet(db, 'lastInbox'));
    if (p === '/api/notice' && m === 'PUT') {
      const h = (await req.json())?.hash;
      if (typeof h !== 'string' || h.length !== 44) return bad(400, 'bad token hash');
      await kvSet(db, 'noticeHash', h);
      return json({ ok: true });
    }
    if (p === '/api/known' && m === 'PUT') {
      const b = await req.json();
      await kvSet(db, 'known', (b.hashes || []).slice(0, 20000));
      await kvSet(db, 'ask', (b.ask || []).slice(0, 2000));
      return json({ ok: true });
    }
    if (p === '/api/remind' && m === 'PUT') {
      const b = await req.json(), bills = (Array.isArray(b.bills) ? b.bills : []).filter(d => /^\d{4}-\d{2}-\d{2}$/.test(d)).slice(0, 60);
      await kvSet(db, 'remind', { day: +b.day || 0, date: String(b.date), need: !!b.need, bills, checkedAt: Date.now() });
      return json({ ok: true });
    }

    // Price proxy (adds CORS + 15 min edge cache). Stocks: Yahoo symbol e.g. RELIANCE.NS. MF: AMFI scheme code via mfapi.in.
    // isin (from a CAS): a fund's AMFI scheme code and NAV from AMFI's daily list, or a share's NSE / BSE symbol from Yahoo.
    if (p === '/api/quote') {
      let s = url.searchParams.get('s'), name;
      const mf = url.searchParams.get('mf'), isin = url.searchParams.get('isin');
      const opt = { cf: { cacheTtl: 900, cacheEverything: true }, headers: { 'user-agent': 'Mozilla/5.0' } };
      try {
        if (isin && /^INF[A-Z0-9]{9}$/.test(isin)) { // Scheme Code;ISIN;ISIN;Scheme Name;…;Net Asset Value;Date
          const t = await (await fetch('https://portal.amfiindia.com/spages/NAVAll.txt', opt)).text(), i = t.indexOf(';' + isin + ';'), e = t.indexOf('\n', i);
          const f = i < 0 ? null : t.slice(t.lastIndexOf('\n', i) + 1, e < 0 ? undefined : e).trim().split(';');
          if (f && +f.at(-2)) return json({ code: f[0], name: f[3], price: +f.at(-2) });
        }
        if (isin && /^INE[A-Z0-9]{9}$/.test(isin)) {
          const q = (await (await fetch(`https://query2.finance.yahoo.com/v1/finance/search?q=${isin}&quotesCount=5&newsCount=0`, opt)).json())?.quotes || [];
          const hit = q.find(x => /\.NS$/.test(x.symbol)) || q.find(x => /\.BO$/.test(x.symbol));
          if (hit) { s = hit.symbol; name = hit.longname || hit.shortname; }
        }
        if (s && /^[\w.&^-]{1,20}$/.test(s)) {
          const d = await (await fetch(`https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(s)}?range=1d&interval=1d`, opt)).json();
          const meta = d?.chart?.result?.[0]?.meta;
          if (meta?.regularMarketPrice) return json({ price: meta.regularMarketPrice, prev: meta.chartPreviousClose, ...(isin ? { code: s, name } : {}) });
        }
        if (mf && /^\d{1,8}$/.test(mf)) {
          const d = await (await fetch(`https://api.mfapi.in/mf/${mf}/latest`, opt)).json();
          if (d?.data?.[0]) return json({ price: +d.data[0].nav, date: d.data[0].date, name: d.meta?.scheme_name });
        }
      } catch {}
      return bad(502, 'no price');
    }
    return bad(404, 'not found');
  },

  // Daily 09:00 IST. On the day before the SIP, push unless your device confirmed (within 2 days) that ICICI has enough.
  // The device can only confirm when the app was opened, so silence is never assumed to mean "fine".
  // Otherwise, the day before a bill or deposit your device listed (dates only).
  async scheduled(_, env) {
    const r = await kvGet(env.DB, 'remind'), today = istToday();
    if (!r) return;
    if (+today.slice(8) === r.day) {
      const confirmedOk = r.date === today && !r.need && Date.now() - r.checkedAt < 2 * 864e5;
      if (!confirmedOk) return notify(env, 'sip');
    }
    if ((r.bills || []).includes(today)) await notify(env, 'due');
  },
};
