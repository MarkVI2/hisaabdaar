// Pentest regression: a payee can name themselves anything (UPI display names reach you in bank SMS and statements),
// and the inbox token can post any text. Every screen and sheet must show such text, never run it.
import test from 'node:test';
import assert from 'node:assert/strict';

const el = () => ({ innerHTML: '', textContent: '', hidden: true, style: { setProperty() {}, cssText: '' }, dataset: {}, firstChild: { style: {}, blur() {} },
  querySelectorAll: () => [], click() {}, classList: { add() {}, remove() {} } });
const nodes = {}, on = {};
globalThis.document = { querySelector: s => (nodes[s] ??= el()), querySelectorAll: () => [], documentElement: el(), visibilityState: 'hidden', activeElement: null,
  addEventListener: (t, fn) => (on[t] = fn), createElement: () => el() };
Object.assign(globalThis, { addEventListener() {}, setInterval() {}, requestAnimationFrame() {}, scrollTo() {}, scrollY: 0,
  location: { origin: 'https://finance.test', hash: '', reload() {} }, fetch: async () => ({ ok: false, status: 503, json: async () => ({}) }),
  indexedDB: { open() { const r = {}; queueMicrotask(() => { r.result = { createObjectStore() {}, transaction() { const tx = { objectStore: () => ({ get: () => ({}), put: () => ({}) }) }; queueMicrotask(() => tx.oncomplete?.()); return tx; } }; r.onsuccess?.(); }); return r; } } });
Object.defineProperty(globalThis, 'navigator', { value: { onLine: false }, configurable: true });

const { __test: app } = await import('../web/app.js');
const { PROFILE } = await import('./profile.mjs');
const C = await import('../web/crypto.js');
const { S, views } = app;

const X = `"'><img src=x onerror=alert(1)><svg onload=alert(2)>`;
const bad = h => /<img src=x|<svg onload/.test(h); // escaped text still contains "onerror=", harmlessly
const today = new Date().toISOString().slice(0, 10);
const tx = (id, extra = {}) => [id, { id, date: today, amt: 50, dir: 'dr', acct: 'ICICI-321', desc: X, raw: X, src: 'sms', at: Date.now(), updatedAt: 1, note: X, ...extra }];

test('payee names, notes, holdings, settings and unread SMS with HTML in them are shown as text everywhere', async () => {
  S.encKey = (await C.deriveKeys('x'.repeat(12), C.randB64(16))).encKey;
  S.doc = {
    settings: { ...PROFILE, pdfPasswords: X, name: X, incomeName: X, sideIncomeName: X, selfMatch: X, stipendFrom: X, stipendBank: X, sipBank: X },
    txns: Object.fromEntries([tx('a'), tx('b', { dir: 'cr', amt: 900 }), tx('c', { c: 'Friends', friend: X }), tx('d', { c: 'Other' })]),
    holdings: { h: { id: 'h', type: 's', code: X, name: X, qty: X, avg: 1, updatedAt: 1 }, k: { id: 'k', type: 'mf', code: '1', name: X, src: 'kite', qty: 1, lastPrice: 2, updatedAt: 1 }, c: { id: X, src: 'cas', type: 's', code: X, name: X, dp: X, asOf: today, qty: 1, lastPrice: 2, updatedAt: 1 } },
    unparsed: { u: { text: X, from: X, at: Date.now(), updatedAt: 1 } },
    learned: { [X]: { cat: 'Food', updatedAt: 1 }, f: { friend: true, name: X, updatedAt: 1 } },
    anchors: { 'ICICI-321': { bal: 10, at: Date.now(), updatedAt: 1 } }, inbox: { token: X },
    items: { i: { id: X, kind: X, name: X, value: 5, maturity: today, updatedAt: 1 } }, docs: { [X]: { name: X, from: X, at: Date.now(), status: 'cas', report: [{ name: X }], updatedAt: 1 }, d: { name: X, from: X, at: Date.now(), status: 'unread', why: X, updatedAt: 1 } }, bills: { b: { acct: X, total: 9, min: X, due: today, at: Date.now(), updatedAt: 1 } },
  };
  S.prices = { [`s${X}`]: 1 }; S.names = { mf1: X };
  app.reset();
  for (const v of Object.keys(views)) { S.tab = v; assert.ok(!bad(views[v]()), `screen ${v}`); }
  for (const sh of [{ mode: 'detail', id: 'a' }, { mode: 'detail', id: 'c' }, { mode: 'sort', ids: ['d', 'a'] }, { mode: 'add', form: 'cash' }, { mode: 'add', form: 'sms' }, { mode: 'add', form: 'import' }, { mode: 'day', day: today }]) {
    S.sheet = sh; app.renderSheet(); assert.ok(!bad(nodes['#sheet'].innerHTML), `sheet ${JSON.stringify(sh)}`);
  }
  app.notice(false, X, X); assert.ok(!bad(nodes['#notice'].innerHTML), 'notice');
  assert.ok(!bad(app.casReport({ date: today, total: 1, holdings: [{ value: 1 }] }, ['added', 'kite', 'hand', 'notkite'].map(status => ({ name: X, dp: X, qty: 1, value: 1, status, have: 1 })))), 'CAS report');
});
