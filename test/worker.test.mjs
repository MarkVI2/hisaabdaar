// Attacks on the server API. The Worker runs against an in-memory SQLite database shaped like D1.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { d1 } from './d1.mjs';
import * as C from '../web/crypto.js';

const { default: worker } = await import('../worker/worker.js');

async function server(env = {}) {
  const DB = d1(), pending = [];
  const ctx = { waitUntil: p => pending.push(p) };
  const call = async (path, { method = 'GET', token, body, headers = {} } = {}) => {
    const r = await worker.fetch(new Request('https://finance.example' + path, { method, body, redirect: 'manual', duplex: 'half',
      headers: { ...(token ? { authorization: 'Bearer ' + token } : {}), ...headers } }), { DB, SETUP_CODE: 'code-1234', ...env }, ctx);
    await Promise.all(pending.splice(0));
    return r;
  };
  const keys = await C.newInboxKeys();
  const auth = 'auth-token', inbox = 'inbox-token';
  const init = await call('/api/init', { method: 'POST', body: JSON.stringify({ setupCode: 'code-1234', salt: 's', authHash: await C.sha256(auth), inboxHash: await C.sha256(inbox), pubkey: keys.pub, blob: 'b' }) });
  assert.equal(init.status, 200);
  return { call, DB, auth, inbox };
}

test('no setup code on the server: nobody can claim the vault (except on localhost for development)', async () => {
  const DB = d1(), body = JSON.stringify({ salt: 's', authHash: 'a', inboxHash: 'i', pubkey: {}, blob: 'b' });
  const r = await worker.fetch(new Request('https://finance.example/api/init', { method: 'POST', body }), { DB }, {});
  assert.equal(r.status, 403);
  const local = await worker.fetch(new Request('http://localhost:8787/api/init', { method: 'POST', body }), { DB }, {});
  assert.equal(local.status, 200);
});

test('strangers without a token cannot burn the daily database-write quota through the SMS inbox', async () => {
  const { call, DB } = await server();
  const before = DB.writes;
  for (let i = 0; i < 50; i++) assert.equal((await call('/api/inbox', { method: 'POST', token: 'guess' + i, body: '{"text":"x"}' })).status, 401);
  assert.ok(DB.writes - before <= 1, `${DB.writes - before} writes for 50 bad requests`);
});

test('a huge body is refused before it is read or parsed', async () => {
  const { call, inbox } = await server();
  const r = await call('/api/inbox', { method: 'POST', token: inbox, body: 'x'.repeat(200_000) });
  assert.equal(r.status, 413);
});

test('a leaked SMS token cannot fill the database: the inbox stops at 500 waiting messages', async () => {
  const { call, inbox, auth } = await server();
  for (let i = 0; i < 500; i++) await call('/api/inbox', { method: 'POST', token: inbox, body: JSON.stringify({ text: 'hello ' + i }) });
  assert.equal((await call('/api/inbox', { method: 'POST', token: inbox, body: '{"text":"one more"}' })).status, 429);
  assert.equal((await (await call('/api/inbox', { token: auth })).json()).length, 500);
});

test('the SMS token can be replaced; the old one stops working', async () => {
  const { call, inbox, auth } = await server();
  assert.equal((await call('/api/inbox/token', { method: 'PUT', token: inbox, body: JSON.stringify({ inboxHash: 'x' }) })).status, 401, 'the SMS token cannot replace itself');
  assert.equal((await call('/api/inbox/token', { method: 'PUT', token: auth, body: JSON.stringify({ inboxHash: await C.sha256('new-token') }) })).status, 200);
  assert.equal((await call('/api/inbox', { method: 'POST', token: inbox, body: '{"text":"old"}' })).status, 401);
  assert.equal((await call('/api/inbox', { method: 'POST', token: 'new-token', body: '{"text":"new"}' })).status, 200);
});

test('a forged Kite callback neither syncs nor cancels a sync you started', async () => {
  const { call, auth } = await server({ KITE_API_KEY: 'k', KITE_API_SECRET: 's' });
  const { url } = await (await call('/api/kite/start', { method: 'POST', token: auth })).json();
  const state = decodeURIComponent(url).match(/state=([\w-]+)/)[1];
  const forged = await call('/api/kite/callback?status=success&request_token=t&state=wrong');
  assert.match(forged.headers.get('location'), /kite=error/);
  const real = await call(`/api/kite/callback?status=cancelled&state=${state}`);
  assert.equal(new URL(real.headers.get('location')).searchParams.get('msg'), 'Sync cancelled. Nothing was changed.', 'the real callback still matched its state');
});

test('a locked device\'s notice token reads the notification text and nothing else', async () => {
  const { call, auth } = await server();
  assert.equal((await call('/api/notice')).status, 401, 'no token, before any notice token is set');
  assert.equal((await call('/api/notice', { method: 'PUT', token: 'notice-token', body: JSON.stringify({ hash: await C.sha256('x') }) })).status, 401, 'only the passphrase token sets it');
  assert.equal((await call('/api/notice', { method: 'PUT', token: auth, body: JSON.stringify({ hash: await C.sha256('notice-token') }) })).status, 200);
  assert.equal((await call('/api/notice', { token: 'notice-token' })).status, 200);
  assert.equal((await call('/api/notice', { token: auth })).status, 200);
  assert.equal((await call('/api/notice')).status, 401, 'no token');
  for (const [path, method] of [['/api/vault', 'GET'], ['/api/vault', 'PUT'], ['/api/inbox', 'GET'], ['/api/inbox', 'DELETE'], ['/api/inbox/token', 'PUT'], ['/api/notice', 'PUT'], ['/api/kite/result', 'DELETE']])
    assert.ok([401, 429].includes((await call(path, { method, token: 'notice-token', body: method === 'GET' ? undefined : '{}' })).status), `${method} ${path}`); // 429 once the 3 tries are used
});

test('3 wrong passphrase tokens lock that network out (even the right token, so guesses learn nothing); other networks are unaffected', async () => {
  const { call, auth } = await server();
  const from = ip => ({ 'cf-connecting-ip': ip });
  assert.deepEqual(await (await call('/api/vault', { token: 'guess1', headers: from('203.0.113.9') })).json(), { error: 'unauthorised', left: 2 });
  assert.equal((await call('/api/vault', { token: 'guess2', headers: from('203.0.113.9') })).status, 401);
  assert.equal((await call('/api/vault', { token: 'guess3', headers: from('203.0.113.9') })).status, 429);
  assert.equal((await call('/api/vault', { token: auth, headers: from('203.0.113.9') })).status, 429, 'locked out: the right token is refused too');
  assert.equal((await call('/api/vault', { token: auth, headers: from('198.51.100.7') })).status, 200, 'your own network still works');
  assert.equal((await call('/api/vault', { headers: from('203.0.113.9') })).status, 401, 'no token is not a guess');
  const now = Date.now;
  Date.now = () => now() + 16 * 60e3;
  try {
    assert.equal((await call('/api/vault', { token: auth, headers: from('203.0.113.9') })).status, 200, 'after 15 minutes');
    for (const g of ['a', 'b']) await call('/api/vault', { token: g, headers: from('203.0.113.9') });
    const r = await (await call('/api/vault', { token: 'c', headers: from('203.0.113.9') })).json();
    assert.ok(r.until - Date.now() > 14 * 60e3, 'a right answer starts the count again');
  } finally { Date.now = now; }
  for (const g of ['a', 'b', 'c']) await call('/api/vault', { token: g, headers: from('2001:db8:1:2:aaaa::1') });
  assert.equal((await call('/api/vault', { token: auth, headers: from('2001:db8:1:2:bbbb::2') })).status, 429, 'IPv6: the whole /64 is one address');
});

test('recovery phrase: its own 3 tries; with it a new passphrase is set, and that opens the same vault bits', async () => {
  const { call, auth } = await server();
  const bits = crypto.getRandomValues(new Uint8Array(32)), rk = await C.lockKeys('abandon '.repeat(13) + 'zoo', 'recovery');
  assert.equal((await call('/api/recover', { method: 'POST', body: JSON.stringify({ token: rk.token }) })).status, 404, 'none set up yet');
  assert.equal((await call('/api/recovery', { method: 'PUT', token: 'nope', headers: { 'cf-connecting-ip': '192.0.2.1' }, body: JSON.stringify({ hash: await C.sha256(rk.token), wrap: await rk.wrap(bits) }) })).status, 401, 'only the passphrase token sets it');
  assert.equal((await call('/api/recovery', { method: 'PUT', token: auth, body: JSON.stringify({ hash: await C.sha256(rk.token), wrap: await rk.wrap(bits) }) })).status, 200);
  for (const t of ['x', 'y']) assert.equal((await call('/api/recover', { method: 'POST', body: JSON.stringify({ token: t }) })).status, 401);
  assert.equal((await call('/api/recover', { method: 'POST', body: JSON.stringify({ token: 'z' }) })).status, 429);
  assert.equal((await call('/api/vault', { token: auth })).status, 200, 'recovery guesses do not use up passphrase tries');
  const r = await call('/api/recover', { method: 'POST', headers: { 'cf-connecting-ip': '192.0.2.2' }, body: JSON.stringify({ token: rk.token }) });
  assert.deepEqual(await rk.unwrap((await r.json()).wrap), bits);

  const salt = C.randB64(16), pk = await C.lockKeys(await C.pbkdf2('brand new passphrase', salt), 'pass');
  assert.equal((await call('/api/passphrase', { method: 'PUT', token: auth, body: JSON.stringify({ salt, hash: await C.sha256(pk.token), wrap: await pk.wrap(bits) }) })).status, 200);
  assert.deepEqual(await (await call('/api/salt')).json(), { salt, wrapped: true });
  const u = await call('/api/unlock', { method: 'POST', body: JSON.stringify({ token: pk.token }) });
  assert.deepEqual(await pk.unwrap((await u.json()).wrap), bits);
  assert.equal((await call('/api/unlock', { method: 'POST', body: JSON.stringify({ token: 'wrong' }) })).status, 401);
});

test('notifications go only to browser push services, never to an address someone made up', async () => {
  const { call, auth } = await server();
  for (const endpoint of ['https://evil.example/x', 'https://web.push.apple.com.evil.example/x', 'http://web.push.apple.com/x', 'not a url'])
    assert.equal((await call('/api/push', { method: 'POST', token: auth, body: JSON.stringify({ endpoint }) })).status, 400, endpoint);
  for (const endpoint of ['https://web.push.apple.com/abc', 'https://fcm.googleapis.com/fcm/send/abc', 'https://updates.push.services.mozilla.com/wpush/v2/abc', 'https://wns2-par02p.notify.windows.com/w/?token=abc'])
    assert.equal((await call('/api/push', { method: 'POST', token: auth, body: JSON.stringify({ endpoint }) })).status, 200, endpoint);
});

test('every API answer and every page carries no-cache / no-sniff / no-framing headers', async () => {
  const { call, auth } = await server();
  for (const r of [await call('/api/salt'), await call('/api/vault', { token: auth }), await call('/api/vault')]) {
    assert.equal(r.headers.get('cache-control'), 'no-store');
    assert.equal(r.headers.get('x-content-type-options'), 'nosniff');
  }
  const h = readFileSync(new URL('../web/_headers', import.meta.url), 'utf8');
  for (const want of ["script-src 'self'", "frame-ancestors 'none'", "object-src 'none'", "base-uri 'none'", 'X-Content-Type-Options: nosniff', 'Referrer-Policy: no-referrer']) assert.ok(h.includes(want), want);
});

test('mailbox documents: only the SMS token can post one; sealed like an SMS; at most 10 wait; size and shape are checked', async () => {
  const { call, DB, inbox } = await server();
  const post = (body, token = inbox) => call('/api/docs', { method: 'POST', token, body: JSON.stringify(body) });
  const pdf = Buffer.from('%PDF-1.7 fake statement').toString('base64');
  assert.equal((await post({ pdf }, 'wrong')).status, 401);
  assert.equal((await post({ pdf: '<script>' })).status, 400);
  assert.equal((await post({ name: 'no pdf' })).status, 400);
  assert.equal((await post({ pdf: 'A'.repeat(1_400_001) })).status, 413);
  const big = Buffer.alloc(9000, 1).toString('base64'); // a real statement is well over the size that counts as a document
  for (let i = 0; i < 10; i++) assert.equal((await post({ pdf: big, name: `s${i}.pdf`, from: 'bank', subject: 'Statement' })).status, 200);
  assert.equal((await post({ pdf: big })).status, 429, 'the 11th waits until the app collects them');
  const { sealed } = await DB.prepare('SELECT sealed FROM inbox ORDER BY id LIMIT 1').first();
  assert.ok(!sealed.includes(big.slice(0, 50)) && !sealed.includes('s0.pdf') && !sealed.includes('Statement'), 'nothing readable on the server');
  assert.equal((await call('/api/inbox', { method: 'POST', token: inbox, body: JSON.stringify({ text: 'Rs 10 debited', from: 'AX-HDFCBK' }) })).status, 200, 'SMS still arrive');
});

test('a leaked SMS token can neither stream a huge body without Content-Length nor fill the database with small documents', async () => {
  const { call, inbox } = await server();
  const chunked = (path, n) => call(path, { method: 'POST', token: inbox, headers: { 'content-type': 'application/json' },
    body: new ReadableStream({ start(c) { for (let i = 0; i < n; i++) c.enqueue(new Uint8Array(64e3).fill(65)); c.close(); } }) });
  assert.equal((await chunked('/api/docs', 40)).status, 413, '2.5 MB with no Content-Length');
  assert.equal((await chunked('/api/inbox', 1)).status, 413);
  const tiny = Buffer.from('%PDF-1').toString('base64');
  for (let i = 0; i < 500; i++) await call('/api/docs', { method: 'POST', token: inbox, body: JSON.stringify({ pdf: tiny }) });
  assert.equal((await call('/api/docs', { method: 'POST', token: inbox, body: JSON.stringify({ pdf: tiny }) })).status, 429, 'small ones count toward the 500 too');
});

test('one payment, by SMS and by email: one "payment to sort" notice, not two', async () => {
  const { call, DB, inbox } = await server();
  const post = (text, from) => call('/api/inbox', { method: 'POST', token: inbox, body: JSON.stringify({ text, from }) });
  await post('Your a/c XX4567 is debited for Rs. 250.00 on 01-12-2026 17:54 and credited to a/c XX0091 (UPI Ref no 600000000011).Plz call 18002586465 if not done by you.', 'VM-SCBANK');
  await post('Dear Valued Customer, Your UPI payment has been successfully credited to the beneficiary bank account. UPI Ref. No. : 600000000011 From VPA : john.doe@oksbi Payer Name: MR JOHN DOE To VPA : shop@pty Payee Name: SOME SHOP Currency: INR Amount: 250.00 Transaction Date: 01/12/2026 17:54:10 Transaction Status: COMPLETED Transaction Type: DR', 'Standard Chartered <upi@sc.com>');
  assert.deepEqual(JSON.parse((await DB.prepare("SELECT v FROM kv WHERE k = 'notice'").first()).v), { kind: 'classify', n: 1 });
  assert.ok(!JSON.stringify(await DB.prepare("SELECT v FROM kv WHERE k = 'refs'").first()).includes('600000000011'), 'only a salted hash of the reference');
});

test('reminders: the server keeps only dates; the day before a listed bill it sends the generic "due tomorrow" notice', async () => {
  const { call, DB, auth, inbox } = await server();
  for (const text of ['Your HDFC Bank Credit Card XX1234 statement is generated. Total due: Rs.5,432.10, Min due: Rs.272.00, Due date: 05-01-2027.',
    'E-stmt for SBI Credit Card ending 5678 dated 20/12/2026 has been sent. Total Amt Due Rs 3,210; Min Amt Due Rs 200; Payable by 09/01/2027.'])
    assert.equal((await call('/api/inbox', { method: 'POST', token: inbox, body: JSON.stringify({ text, from: 'AX-HDFCBK' }) })).status, 200);
  assert.equal(await DB.prepare("SELECT v FROM kv WHERE k = 'notice'").first(), null, "a card bill SMS is neither 'unreadable' nor a payment to sort");
  const today = new Date(Date.now() + 5.5 * 36e5).toISOString().slice(0, 10); // the cron runs on Indian time
  const put = await call('/api/remind', { method: 'PUT', token: auth, body: JSON.stringify({ day: 0, date: '', need: false, bills: [today, 'not a date', '<b>'] }) });
  assert.equal(put.status, 200);
  const kept = JSON.parse((await DB.prepare("SELECT v FROM kv WHERE k = 'remind'").first()).v);
  assert.deepEqual(kept.bills, [today], 'only well-formed dates are stored');
  await worker.scheduled({}, { DB });
  assert.equal((await (await call('/api/notice', { token: auth })).json()).title, 'Due tomorrow');
});
