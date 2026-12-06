import * as C from './crypto.js';
import { parseSms, parseCardBill, parseStatementFile, parseRows, parseCas, resolveAcct, addTxn, idOf, BANK_NAMES, localDate, merchantKey, isNoise, ownRules, taught, vague, isCashIn } from './parse.js';
import { DEFAULTS, withDefaults, CATS, tagsOf, investedOf, upcoming, projected, cardBills, ITEM_KINDS, itemValue, ONE_OFF, friends, passThroughs, mergeKite, mergeCas, costOf, enrich, summary, merge, isSpend, spendOf, sumSpend, streak, addDays, balances, sipCheck } from './budget.js';
import { ic } from './icons.js';

// ---- tiny IndexedDB key/value (CryptoKey objects are stored as non-extractable handles) ----
const idb = (mode, fn) => new Promise((res, rej) => {
  const o = indexedDB.open('fm', 1);
  o.onupgradeneeded = () => o.result.createObjectStore('kv');
  o.onerror = () => rej(o.error);
  o.onsuccess = () => {
    const tx = o.result.transaction('kv', mode), r = fn(tx.objectStore('kv'));
    tx.oncomplete = () => res(r.result);
    tx.onerror = () => rej(tx.error);
  };
});
const kv = { get: k => idb('readonly', s => s.get(k)), set: (k, v) => idb('readwrite', s => s.put(v, k)), clear: () => idb('readwrite', s => s.clear()) };

// ---- auto-lock + biometric unlock ----
// Locked = this device holds no vault key: its copy stays encrypted until your passphrase, or Face ID / Touch ID /
// Windows Hello through a passkey, gives the key back. Both settings are per device (kv), not in the synced vault.
const LOCK_CHOICES = [[1, '1 min'], [5, '5 min'], [15, '15 min'], [60, '1 hour'], [0, 'Never']];
let lastSeen = Date.now(), wrote = 0;
const lockMs = () => (S.lockMins === 0 ? Infinity : (S.lockMins ?? 5) * 60e3);
const seen = () => { lastSeen = Date.now(); if (S.encKey && lastSeen - wrote > 15e3) { wrote = lastSeen; kv.set('active', lastSeen).catch(() => {}); } };
for (const ev of ['pointerdown', 'keydown', 'touchstart']) addEventListener(ev, seen, { passive: true });
async function lock() {
  if (!S.encKey) return;
  if (S.doc) await saveLocal(); // unsynced changes stay, encrypted
  // only the notice token stays (for the service worker's generic notification text): it can't read, change or delete anything
  await kv.set('keys', { noticeToken: S.noticeToken });
  location.reload(); // drops every decrypted value from memory
}
const lockIfIdle = () => S.encKey && Date.now() - lastSeen > lockMs() && lock();
setInterval(lockIfIdle, 15e3);

const rnd = n => crypto.getRandomValues(new Uint8Array(n));
const bioName = () => (/iPhone|iPad/.test(navigator.userAgent) ? 'Face ID' : /Mac/.test(navigator.userAgent) ? 'Touch ID' : 'biometrics');
// The passkey's PRF output (given only after Face ID / Touch ID) unwraps the key. WebAuthn needs the tap that started
// it, so these call the browser before anything else is awaited.
async function bioPrf(b) {
  const c = await navigator.credentials.get({ publicKey: { challenge: rnd(32), allowCredentials: [{ type: 'public-key', id: C.unb64(b.id) }],
    userVerification: 'required', timeout: 60e3, extensions: { prf: { eval: { first: C.unb64(b.salt) } } } } });
  const r = c?.getClientExtensionResults().prf?.results?.first;
  if (!r) throw new Error(`This browser can't unlock with ${bioName()}. Use your passphrase.`);
  return new Uint8Array(r);
}
async function bioSetup() {
  if (!S.bits) throw new Error(`Tap Lock now, unlock with your passphrase, then turn on ${bioName()}.`);
  let b = S.bio;
  if (!b) {
    const salt = rnd(32);
    const c = await navigator.credentials.create({ publicKey: { rp: { name: 'Hisaabdaar' }, user: { id: rnd(16), name: 'Hisaabdaar', displayName: 'Hisaabdaar' },
      challenge: rnd(32), pubKeyCredParams: [{ type: 'public-key', alg: -7 }, { type: 'public-key', alg: -257 }], timeout: 60e3,
      authenticatorSelection: { authenticatorAttachment: 'platform', residentKey: 'preferred', userVerification: 'required' }, extensions: { prf: { eval: { first: salt } } } } });
    const prf = c.getClientExtensionResults().prf;
    if (!prf?.enabled && !prf?.results) throw new Error(`This browser can't keep your key behind ${bioName()}. Keep using your passphrase.`);
    b = { id: C.b64(new Uint8Array(c.rawId)), salt: C.b64(salt) };
    if (prf.results?.first) b.wrapped = await C.wrapBits(new Uint8Array(prf.results.first), S.bits);
  } else b = { ...b, wrapped: await C.wrapBits(await bioPrf(b), S.bits) }; // some browsers give the PRF only on a second prompt
  await kv.set('bio', (S.bio = b));
  render();
  status(b.wrapped ? `${bioName()} unlock is on for this device` : `Almost done: tap Finish and confirm with ${bioName()} once more.`);
}
async function bioUnlock() {
  const k = await C.keysFromBits(await C.unwrapBits(await bioPrf(S.bio), S.bio.wrapped));
  await kv.set('keys', { encKey: k.encKey, authToken: k.authToken, noticeToken: k.noticeToken });
  await kv.set('active', Date.now());
  location.reload();
}

// ---- state ----
const S = { tab: 'today', filter: 'all', sheet: null, month: localDate().slice(0, 7), prices: {}, names: {}, dirty: false, ver: 0 };
let view = null; // memoised enrich() result, reset on any doc change
let shownDay = localDate(); // the date on screen; refreshed on resume and every minute
const list = () => (view ??= enrich(S.doc.txns, S.doc.settings, S.doc.learned));
const $ = s => document.querySelector(s);
const app = $('#app');
const esc = v => String(v ?? '').replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`);
const inr = n => (n < 0 ? '−' : '') + '₹' + Math.abs(Math.round(n)).toLocaleString('en-IN');
const inr2 = n => (n < 0 ? '−' : '') + '₹' + Math.abs(n).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 }) + '/-'; // exact amounts
const status = t => ($('#status').textContent = t);
const day = (d, o = { weekday: 'short', day: 'numeric', month: 'short' }) => new Date(d + 'T00:00').toLocaleDateString('en-IN', o);
const sumAmt = a => a.reduce((x, t) => x + t.amt, 0);

// Icon + colour slot per category. Slots follow the entity (never rank). Slot 0 = neutral grey; those fold into "Other" in the chart.
const CAT = { Food: ['food', 1], Groceries: ['grocery', 3], Transport: ['car', 2], Travel: ['plane', 7], Shopping: ['bag', 5], Bills: ['bolt', 4],
  Entertainment: ['play', 8], Education: ['book', 6], Health: ['heart', 0], Rent: ['home', 0], Gifts: ['gift', 0], Lending: ['users', 0], 'Pass-through': ['swap', 0], Cash: ['wallet', 0], Other: ['receipt', 0], Transfer: ['swap', 0],
  'Invest:MF': ['sprout', 0], 'Invest:Stocks': ['trend', 0], 'Invest:Emergency': ['shield', 0],
  'Income:Stipend': ['cap', 0], 'Income:Contract': ['case', 0], 'Income:Other': ['in', 0] };
const icon = c => ic(CAT[c]?.[0] ?? 'tag');
const slot = c => CAT[c]?.[1] ?? 0;
const col = c => `--c:var(--c${slot(c)})`;
const av = (c, name) => `<div class="av" style="${col(c)}">${name ? ic(name) : icon(c)}</div>`;
// What you call your incomes (Salary, Stipend…) comes from your settings.
const plain = s => String(s).replace(/[<>"'&]/g, ''); // names you type are placed inside HTML in many places
const incomeName = () => plain(S.doc?.settings?.incomeName || 'Salary'), sideName = () => plain(S.doc?.settings?.sideIncomeName || 'Freelance');
const lc = x => x.toLowerCase();
const nice = c => (c === 'Transfer' ? 'Self-transfer' : c === 'Income:Stipend' ? incomeName() : c === 'Income:Contract' ? sideName() : c.replace(/^(Invest|Income):/, ''));
const BANK_LABEL = { ICICI: 'ICICI Bank', SC: 'Standard Chartered', HDFC: 'HDFC Bank', SBI: 'State Bank of India', AXIS: 'Axis Bank', KOTAK: 'Kotak Mahindra',
  IDFC: 'IDFC First', YES: 'Yes Bank', INDUSIND: 'IndusInd', BOB: 'Bank of Baroda', PNB: 'Punjab National', CANARA: 'Canara Bank', UNION: 'Union Bank',
  AU: 'AU Small Finance', FEDERAL: 'Federal Bank', IDBI: 'IDBI Bank' };
// A new accent colour every day (curated hues that all read well with white text).
// A different two-colour gradient each day (Today card, Net worth, + button). Each is dark enough for white text; the day's
// accent (buttons, links) takes the hue of its first colour. Category and chart colours never change.
const GRADIENTS = [
  [175, '#0f766e', '#1d4ed8'], [285, '#7c3aed', '#db2777'], [25, '#c2410c', '#be185d'], [215, '#1e3a8a', '#0e7490'],
  [155, '#047857', '#4d7c0f'], [270, '#7e22ce', '#2563eb'], [40, '#b45309', '#9f1239'], [190, '#334155', '#0f766e'],
  [345, '#be123c', '#7e22ce'], [235, '#0369a1', '#6d28d9'],
];
const doy = d => Math.round((Date.parse(d) - Date.parse(d.slice(0, 4) + '-01-01')) / 864e5);
const greet = () => { const h = new Date().getHours(); return h < 5 ? 'Up late?' : h < 12 ? 'Good morning' : h < 17 ? 'Good afternoon' : h < 21 ? 'Good evening' : 'Good night'; };

async function api(path, opt = {}) {
  const r = await fetch('/api' + path, { ...opt, headers: { authorization: 'Bearer ' + S.authToken, 'content-type': 'application/json' } });
  if (r.status === 429) throw new Error(tooMany((await r.json().catch(() => ({}))).until));
  if (!r.ok && r.status !== 409) throw new Error(r.status === 401 ? 'Wrong passphrase' : r.status === 403 ? 'Wrong setup code' : `${path} ${r.status}`);
  return r;
}

// ---- wrong tries + recovery phrase ----
// 3 wrong passphrases on this device, then it waits 15 min (doubling each round, at most a day): the same rule the server
// keeps per network. The recovery phrase isn't held back by this device's count (154 random bits can't be guessed).
const TRIES = 3, waitAfter = n => (n % TRIES ? 0 : Date.now() + Math.min(864e5, 15 * 60e3 * 2 ** (n / TRIES - 1)));
const hhmm = ms => new Date(ms).toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit' });
const tooMany = (until = Date.now() + 15 * 60e3) => `Too many wrong tries. Try again after ${hhmm(until)}, or use your recovery phrase.`;
async function wrongTry() {
  const n = ((await kv.get('tries'))?.n || 0) + 1, until = waitAfter(n), left = TRIES - (n % TRIES);
  await kv.set('tries', { n, until });
  return new Error(until ? tooMany(until) : `Wrong passphrase · ${left} ${left === 1 ? 'try' : 'tries'} left`);
}
// 14 BIP-39 words = 154 random bits. 65536 is a multiple of 2048, so n % 2048 has no bias.
const newPhrase = async () => { const { WORDS } = await import('./words.js'); return Array.from(crypto.getRandomValues(new Uint16Array(14)), n => WORDS[n % 2048]); };
async function makePhrase() {
  if (!S.bits) throw new Error('Tap Lock now, unlock with your passphrase, then create the recovery phrase.');
  const words = await newPhrase(), rk = await C.lockKeys(words.join(' '), 'recovery');
  await api('/recovery', { method: 'PUT', body: JSON.stringify({ hash: await C.sha256(rk.token), wrap: await rk.wrap(S.bits) }) });
  change(doc => (doc.settings = { ...doc.settings, recoveryAt: Date.now(), updatedAt: Date.now() }));
  S.sheet = { mode: 'html', words, html: `<p class="q" style="margin-top:0">Your recovery phrase</p>
    <p class="mute">Write these 14 words on paper, in this order, and keep it somewhere safe. If you forget your passphrase, they let you set a new one.
    Anyone who has them can open your data, and they are not shown again. A new phrase replaces this one.</p>
    <ol class="phrase">${words.map(w => `<li>${w}</li>`).join('')}</ol>
    <button class="btn ghost" data-act="phrasetxt" style="width:100%">Download as a text file</button>
    <p class="mute hint">Keep the file offline (a USB drive, or print it and delete it), not in email or a cloud folder: anyone with it can open your data.</p>
    <button class="btn" data-act="sheetclose" style="width:100%">I've written them down</button>` };
  renderSheet();
}
// The phrase as a .txt file, from the sheet that shows it (the words are dropped when it closes).
const phraseFile = words => `Hisaabdaar recovery phrase
Made on ${day(localDate(), { day: 'numeric', month: 'long', year: 'numeric' })}

${words.map((w, i) => `${String(i + 1).padStart(2)}. ${w}`).join('\n')}

Forgot your passphrase? On the unlock screen tap "Forgot your passphrase?", enter these 14 words in this order, then choose a new passphrase.
Anyone who has these words can open your data. Keep this file offline, not in email or a cloud folder.
A newer recovery phrase replaces this one.
`;
// Forgot the passphrase: the phrase opens the server's wrapped copy of the vault bits; a new passphrase then wraps them too.
// The vault key itself doesn't change, so other devices and Face ID / Touch ID keep working.
async function recover(phrase, pass, confirm) {
  const { WORDS } = await import('./words.js'), words = String(phrase || '').toLowerCase().match(/[a-z]+/g) || [];
  if (words.length !== 14 || !words.every(w => WORDS.includes(w))) throw new Error('Enter the 14 words of your recovery phrase, in order');
  if (pass.length < 12) throw new Error('Use at least 12 characters, e.g. four random words');
  if (pass !== confirm) throw new Error('Passphrases differ');
  status('Checking…');
  const rk = await C.lockKeys(words.join(' '), 'recovery');
  const r = await fetch('/api/recover', { method: 'POST', body: JSON.stringify({ token: rk.token }) }), j = await r.json().catch(() => ({}));
  if (r.status === 429) throw new Error(`Too many wrong tries. Try again after ${hhmm(j.until)}.`);
  if (r.status === 404) throw new Error('This vault has no recovery phrase.');
  if (!r.ok) throw new Error(`That isn't your recovery phrase · ${j.left} ${j.left === 1 ? 'try' : 'tries'} left`);
  const bits = await rk.unwrap(j.wrap), k = await C.keysFromBits(bits), salt = C.randB64(16);
  const pk = await C.lockKeys(await C.pbkdf2(pass, salt), 'pass'), wrap = await pk.wrap(bits);
  const put = await fetch('/api/passphrase', { method: 'PUT', headers: { authorization: 'Bearer ' + k.authToken }, body: JSON.stringify({ salt, hash: await C.sha256(pk.token), wrap }) });
  if (!put.ok) throw new Error(`Could not save the new passphrase (${put.status})`);
  await enter(k, salt, wrap);
  status('New passphrase set. Use it from now on, on every device.');
}
const recoverForm = () => `<div class="lock"><div class="badge">${ic('shield')}</div><div class="hello">Recover your vault<small class="mute">Your 14-word recovery phrase, then a new passphrase</small></div>
  <form class="card" data-form="recover"><label>Recovery phrase<textarea name="phrase" rows="4" autocapitalize="off" autocorrect="off" spellcheck="false" required></textarea></label>
  <label>New passphrase<input name="pass" type="password" autocomplete="new-password" required></label>
  <label>Confirm<input name="confirm" type="password" autocomplete="new-password" required></label>
  <button class="btn" style="width:100%">Set new passphrase</button></form>
  <button type="button" class="link" data-act="relock" style="width:100%;justify-content:center">Back</button></div>`;
const saveLocal = async () => kv.set('vault', { ver: S.ver, dirty: S.dirty, blob: await C.encrypt(S.encKey, S.doc) });

function change(fn) {
  fn(S.doc);
  S.dirty = true;
  view = null;
  saveLocal();
  render();
  sync();
}

// ---- sync: pull vault, drain inbox, push with optimistic version check ----
// Messages once not understood get another go with today's parser on every open; the ones it now reads leave the list.
function recheckUnparsed() {
  const known = [...new Set(Object.values(S.doc.txns).map(x => x.acct))], now = Date.now();
  let n = 0;
  for (const [k, u] of Object.entries(S.doc.unparsed || {})) {
    if (u.deleted) continue;
    const t = isNoise(u.text) ? null : ownAccount(parseSms(u.text, u.from, u.at), known);
    if (!t && !isNoise(u.text)) continue;
    if (t) addTxn(S.doc.txns, t);
    S.doc.unparsed[k] = { deleted: true, updatedAt: now };
    n++;
  }
  if (n) { S.dirty = true; view = null; }
  return n;
}

let syncing = false, inflight = null;
// Callers share one in-flight sync, so pull-to-refresh can wait for a sync that was already running.
const sync = () => (inflight ??= syncNow().finally(() => (inflight = null)));
async function syncNow() {
  if (syncing || !S.encKey || !navigator.onLine) return;
  syncing = true;
  const before = S.ver, fresh = [];
  let kiteSaved = null;
  try {
    const pull = async () => {
      const v = await (await api('/vault')).json();
      if (v.ver !== S.ver) { S.doc = merge(await C.decrypt(S.encKey, v.blob), S.doc); S.doc.settings = withDefaults(S.doc.settings); S.ver = v.ver; view = null; }
    };
    await pull();
    recheckUnparsed();
    const inbox = await (await api('/inbox')).json(), known = [...new Set(Object.values(S.doc.txns).map(x => x.acct))], docs = [];
    for (const m of inbox) {
      try {
        const msg = await C.open(S.doc.inbox.priv, m.sealed);
        if (msg.doc) { docs.push(msg); continue; }
        const bill = parseCardBill(msg.text, msg.from, msg.at);
        const t = !bill && ownAccount(parseSms(msg.text, msg.from, msg.at), known);
        if (bill) (S.doc.bills ??= {})[bill.acct] = { ...bill, updatedAt: Date.now() };
        else if (t) { if (addTxn(S.doc.txns, t)) fresh.push(t.id); } // understood (a duplicate of one already here is simply skipped)
        else if (msg.text.trim() && !isNoise(msg.text)) (S.doc.unparsed ??= {})[`${msg.at}-${m.id}`] = { ...msg, updatedAt: Date.now() };
        S.dirty = true; view = null;
      } catch (e) { console.warn('inbox item', m.id, e); }
    }
    for (const msg of docs) await takeDoc(msg).catch(e => console.warn('document', e));
    if (await kv.get('kiteWaiting')) { // a Kite sync was started: collect its sealed holdings
      const { sealed } = await (await api('/kite/result')).json();
      if (sealed) {
        const k = await C.open(S.doc.inbox.priv, sealed);
        // apply once (a retried delivery carries the same timestamp); the server copy is cleared only after the vault is saved
        if (!Object.values(S.doc.holdings).some(h => h.src === 'kite' && h.updatedAt === k.at)) {
          S.doc.holdings = mergeKite(S.doc.holdings, k, k.at);
          S.dirty = true; view = null; S.prices = {};
        }
        kiteSaved = k;
      }
    }
    for (let i = 0; S.dirty; i++) {
      const r = await api('/vault', { method: 'PUT', body: JSON.stringify({ ver: S.ver, blob: await C.encrypt(S.encKey, S.doc) }) });
      if (r.ok) { S.ver = (await r.json()).ver; S.dirty = false; }
      else if (i < 3) await pull(); // 409: someone else wrote, merge and retry
      else throw new Error('sync conflict, will retry');
    }
    if (inbox.length) await api('/inbox?upto=' + inbox.at(-1).id, { method: 'DELETE' });
    await tellServer();
    await saveLocal();
    if (kiteSaved) { // holdings are in the vault now: let the server forget them
      await api('/kite/result', { method: 'DELETE' });
      await kv.set('kiteWaiting', null);
      if (S.tab === 'invest') loadPrices();
    }
    S.lastSync = new Date().toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit' });
    status('');
  } catch (e) {
    status('Offline · ' + e.message);
  } finally {
    syncing = false;
    if (S.ver !== before) safeRender();
    const want = S.wantSort || fresh.some(id => toSort(list()).some(t => t.id === id));
    if (want && !S.sheet && document.visibilityState === 'visible') { S.wantSort = false; openSort(fresh); }
    if (S.docNotice && document.visibilityState === 'visible') { notice(...S.docNotice); S.docNotice = null; }
  }
}

// ---- views ----
const bar = (a, b, c = '') => `<div class="bar"><i style="width:0;${c}" data-s="width:${Math.min(100, b > 0 ? (a / b) * 100 : 0)}%"></i></div>`;
const txRow = (t, extra = '') => `<div class="row" data-open="${esc(t.id)}" role="button" tabindex="0">${av(t.c)}
  <div class="grow"><div>${esc(t.desc)}</div><div class="mute">${day(t.date, { day: 'numeric', month: 'short' })} · ${esc(nice(t.c))}${t.refund ? ' · refund' : ''}${t.friend ? ' · friend' : ''} · ${esc(t.acct)}${t.note ? ` · ${esc(t.note)}` : ''}</div></div>
  <div class="amt"><div class="n ${t.dir === 'cr' ? 'pos' : ''}">${t.dir === 'cr' ? '+' : ''}${inr2(t.amt)}</div>${extra}</div></div>`;

function insight(L, r, s, today) {
  if (!r.stipend) return ic('bulb') + ` No ${lc(incomeName())} received last month yet. Add it with + in Activity, or import a bank statement.`;
  const m = L.filter(t => t.date.startsWith(today.slice(0, 7)) && isSpend(t)), out = [];
  const big = m.filter(t => t.dir === 'dr').reduce((a, t) => (!a || t.amt > a.amt ? t : a), null);
  if (big) out.push(`${icon(big.c)} Biggest spend this month: <b>${esc(big.desc)}</b> · ${inr(big.amt)}`);
  const by = {};
  for (const t of m) by[t.c] = (by[t.c] || 0) + spendOf(t);
  const [topC, topV] = Object.entries(by).sort((a, b) => b[1] - a[1])[0] || [];
  if (topC && m.length > 2 && sumSpend(m) > 0) out.push(`${icon(topC)} <b>${esc(topC)}</b> is ${Math.round((topV / sumSpend(m)) * 100)}% of your spending this month.`);
  const d = +today.slice(8), dim = d + r.daysLeft - 1, spent = r.spentBefore + r.spentToday;
  if (d > 3 && r.budget) {
    const proj = (spent / d) * dim;
    out.push(proj <= r.budget ? `${ic('target')} At this pace you'll finish the month <b>${inr(r.budget - proj)}</b> under budget.` : `${ic('alert')} At this pace you'd overshoot by <b>${inr(proj - r.budget)}</b>. Ease up a little.`);
  }
  const inv = Object.values(r.actual).reduce((a, b) => a + b, 0);
  if (r.pool > 0) out.push(`${ic('sprout')} Invested <b>${inr(inv)}</b> of your ${inr(r.pool)} target this month.`);
  return out.length ? out[Math.floor(Date.now() / 36e5) % out.length] : ic('bulb') + ' Your first transactions will show up here.';
}

const label = a => a.replace('-', ' ••');
const ownAccount = (t, known) => {
  if (!t) return t;
  const acct = resolveAcct(t.acct, known, true);
  return acct === t.acct ? t : { ...t, acct, id: t.ref ? t.id : idOf({ ...t, acct }) };
};
const bankChoices = (L, s) => [...new Set([...L.map(t => t.acct.split('-')[0]).filter(b => b !== 'cash'), s.stipendBank, s.contractBank, s.sipBank, ...BANK_NAMES].filter(Boolean))];
const bankSelect = (k, l, banks, cur) => `<label>${l}<select name="${k}"><option value="">None / not sure</option>${banks.map(b => `<option value="${esc(b)}"${b === cur ? ' selected' : ''}>${esc(BANK_LABEL[b] || b)}</option>`).join('')}</select></label>`;

// Learning your income: the payer of your largest repeated non-UPI credits is probably your salary / stipend.
function incomeGuess(L, s) {
  if (s.stipendMatch) return null;
  const by = Object.create(null); // keyed by payee names: "constructor" must start empty too
  for (const t of L) {
    if (t.dir !== 'cr' || t.amt < 2000 || t.vague || /\bupi\b/i.test(`${t.desc} ${t.raw || ''}`) || /^(Transfer|Lending)$|^Invest:/.test(t.c)) continue;
    const key = merchantKey(t.desc).replace(/[@.]/g, ' ').split(/\s+/).filter(w => w.length > 2 && !/^(neft|imps|rtgs|ltd|pvt|private|limited)$/.test(w)).slice(0, 2).join(' ');
    if (!key || (s.notIncome || []).includes(key)) continue;
    const g = (by[key] ??= { key, months: new Set(), total: 0, last: t });
    g.months.add(t.date.slice(0, 7)); g.total += t.amt; if (t.date > g.last.date) g.last = t;
  }
  return Object.values(by).sort((a, b) => b.months.size - a.months.size || b.total - a.total)[0] ?? null;
}
// "₹3,000 came in and went straight back out": ask whether it was someone else's money passing through.
const passCard = L => {
  const p = passThroughs(L, S.doc.settings.notPass || [])[0];
  if (!p) return '';
  const inTotal = p.ins.reduce((a, c) => a + c.amt, 0), from = p.ins.length > 1 ? `${p.ins.length} credits` : esc(p.ins[0].desc);
  return `<div class="insight"><a href="#" class="cardlink" data-act="passview" data-id="${esc(p.out.id)}">${ic('swap')} ${inr2(inTotal)} came in (${from}${p.ins[0].date === p.out.date ? ', same day' : `, ${day(p.ins[0].date)}`}) and ${inr2(p.out.amt)} went to <b>${esc(p.out.desc)}</b>.
    Was it someone else's money passing through? Then it's not your spending or income. <span class="more">See the transactions ${ic('chev-r')}</span></a>
    ${passButtons(p)}</div>`;
};
const passButtons = p => `<div style="display:flex;gap:8px;margin-top:8px"><button class="btn" style="margin:0;flex:1" data-pass="yes" data-id="${esc(p.out.id)}">Yes, pass-through</button>
    <button class="btn ghost" style="margin:0;flex:1" data-pass="no" data-id="${esc(p.out.id)}">No</button></div>`;
const incomeCard = (L, s) => { const g = incomeGuess(L, s); return g ? `<div class="insight">${ic('bulb')} Is <b>${esc(g.last.desc)}</b> your ${esc(lc(incomeName()))}? ${inr2(g.last.amt)} on ${day(g.last.date)}${g.months.size > 1 ? `, ${g.months.size} months so far` : ''}.
  <div style="display:flex;gap:8px;margin-top:8px"><button class="btn" style="margin:0;flex:1" data-income="yes" data-key="${esc(g.key)}" data-bank="${esc(g.last.acct.split('-')[0])}">Yes</button><button class="btn ghost" style="margin:0;flex:1" data-income="no" data-key="${esc(g.key)}">No</button></div></div>` : ''; };

// ---- guided setup for a new vault (also from Settings → Guided setup) ----
const OB = [
  ['Welcome', s => `<p>This is your private money app: everything is encrypted on your device before it's synced, so the server can't read it.
      A few questions now, and it learns the rest as you use it.</p>
    <label>Your first name, as banks print it<input name="selfMatch" value="${esc(s.selfMatch)}" placeholder="e.g. john" autocapitalize="off" autocorrect="off"></label>
    <p class="mute hint">Money moving between your own accounts shows your name; it then never counts as spending or income.</p>`],
  ['Your income', s => `<div class="grid"><label>Main income is called<select name="incomeName">${['Salary', 'Stipend', 'Allowance', 'Pension', 'Business income'].map(n => `<option${n === s.incomeName ? ' selected' : ''}>${n}</option>`).join('')}</select></label>
      ${bankSelect('stipendBank', 'It arrives in', bankChoices(list(), s), s.stipendBank)}</div>
    <label>Who pays it, as your bank shows it <span style="font-weight:400">(optional)</span><input name="stipendMatch" value="${esc(s.stipendMatch)}" placeholder="e.g. ACME TECHNOLOGIES" autocapitalize="off"></label>
    <details><summary class="mute">I also have side income (freelance, contract work…)</summary><div class="grid">
      <label>It's called<input name="sideIncomeName" value="${esc(s.sideIncomeName)}"></label>${bankSelect('contractBank', 'It arrives in', bankChoices(list(), s), s.contractBank)}</div></details>
    <p class="mute hint">The income you receive in one month sets the next month's budget, so you never spend money that hasn't arrived. Not sure who pays it? Skip: I'll spot it once your transactions come in.</p>`],
  ['Your budget rule', s => `<div class="grid"><label>Spend % of your income<input name="spendPct" type="number" min="0" max="100" inputmode="decimal" value="${s.spendPct}"></label>
      <label>Spend % of side income<input name="contractSpendPct" type="number" min="0" max="100" inputmode="decimal" value="${s.contractSpendPct}"></label>
      <label>Mutual funds ₹ / month<input name="mfFixed" type="number" min="0" inputmode="decimal" value="${s.mfFixed}"></label>
      <label>Stocks % of the rest<input name="stocksPct" type="number" min="0" max="100" inputmode="decimal" value="${s.stocksPct}"></label></div>
    <p class="mute hint">Everything you don't spend is your invest pool: first the mutual-fund amount, then stocks, and the rest to an emergency fund.</p>`],
  ['SIP reminder', s => `<p class="mute">Have a monthly SIP? I'll warn you the day before if its account can't cover it. Leave the amount at 0 if not.</p>
    <div class="grid"><label>SIP amount ₹<input name="sipAmount" type="number" min="0" inputmode="decimal" value="${s.sipAmount}"></label>
      <label>Debit day of month<input name="sipDay" type="number" min="0" max="31" inputmode="numeric" value="${s.sipDay || ''}"></label>
      ${bankSelect('sipBank', 'Debited from', bankChoices(list(), s), s.sipBank)}</div>`],
  ['Getting transactions in', () => `<p>Three ways, use any mix:</p>
    <div class="addopt" style="cursor:default">${ic('phone')}<span><b>Bank SMS, automatically</b><span class="mute">An iPhone Shortcut forwards each bank SMS. Steps: Settings → Bank SMS.</span></span></div>
    <div class="addopt" style="cursor:default">${ic('file')}<span><b>Bank statements</b><span class="mute">Import past months any time with + in Activity.</span></span></div>
    <div class="addopt" style="cursor:default">${ic('wallet')}<span><b>By hand</b><span class="mute">Cash and anything else, with + in Activity.</span></span></div>
    <p class="mute hint">Then sort what I can't recognise; I remember shops, and ask about friends per payment.</p>`],
];
function onboarding() {
  const s = S.doc.settings, i = Math.min(S.ob ?? 0, OB.length - 1), [title, body] = OB[i];
  return `<form class="card ob" data-form="ob"><div class="dots">${OB.map((_, k) => `<i${k === i ? ' class="on"' : ''}></i>`).join('')}</div>
    <h2 class="gh" style="margin-top:6px">Step ${i + 1} of ${OB.length}</h2><p class="q" style="margin-top:0;font-size:22px">${title}</p>${body(s)}
    <div style="display:flex;gap:8px;margin-top:6px">${i ? '<button type="button" class="btn ghost" data-act="obback" style="flex:1">Back</button>' : ''}
      <button class="btn" style="flex:2">${i === OB.length - 1 ? 'Finish' : 'Next'}</button></div>
    ${i < OB.length - 1 ? '<button type="button" class="link" data-act="obskip" style="width:100%;justify-content:center">Skip setup for now</button>' : ''}</form>`;
}

// Spending by category, largest first: up to 4 coloured categories, everything else folded into Other.
function split(ts) {
  const by = {};
  for (const t of ts) by[t.c] = (by[t.c] || 0) + spendOf(t);
  const total = Math.max(0, Object.values(by).reduce((a, b) => a + b, 0));
  const top = Object.entries(by).filter(([c, v]) => slot(c) && v > 0).sort((a, b) => b[1] - a[1]).slice(0, 4);
  const rest = total - top.reduce((a, [, v]) => a + v, 0);
  return { total, parts: rest > 0.5 ? [...top, ['Other', rest]] : top };
}
const legend = (parts, total) => `<div class="stack" style="margin-top:4px">${parts.map(([c, v]) => `<i style="${col(c)};flex:${v}" title="${esc(nice(c))} ${inr2(v)}"></i>`).join('')}</div>
  <div class="leg">${parts.map(([c, v]) => `<span class="dot" style="${col(c)}"></span><span>${esc(nice(c))}</span><span class="n">${inr2(v)}</span><span class="mute n">${Math.round((v / total) * 100)}%</span>`).join('')}</div>`;
// To sort: debits nobody has classified (not you, a rule, or a known payee), and every friend payment without its own purpose.
const toSort = L => L.filter(t => !t.cat && !t.acct.startsWith('cash') && (t.friend || (t.vague && /Other$/.test(t.c)) || (t.dir === 'dr' && t.c === 'Other') || t.ask));

function accountsCard(L) {
  const bal = balances(L, S.doc.anchors), accts = Object.keys(bal).sort();
  if (!accts.length) return '';
  const pr = projected(L, S.doc, shownDay);
  return `<section class="card"><h2>Accounts <b class="n">${inr2(Object.values(bal).reduce((a, b) => a + (b || 0), 0))}</b></h2>
    ${pr.due.length ? `<p class="mute" style="margin:-4px 0 6px">${inr(pr.left)} left after ${pr.due.length} payment${pr.due.length > 1 ? 's' : ''} due by ${day(pr.next, { day: 'numeric', month: 'short' })} (${inr(pr.bank - pr.left)})</p>` : ''}
    ${accts.map(a => `<div class="row">${av('', 'bank')}<div class="grow"><div>${esc(label(a))}</div>
      <div class="mute">${bal[a] == null ? 'Balance unknown: set it below' : S.doc.anchors?.[a] ? 'estimated from your last balance + transactions' : 'from SMS / statement balance'}</div></div>
      <div class="amt n">${bal[a] == null ? '–' : inr2(bal[a])}</div></div>`).join('')}
    <details style="margin-top:8px"><summary class="mute">Set a balance (check your bank app)</summary><form data-form="bal"><div class="grid">
      <label>Account<select name="acct">${accts.map(a => `<option value="${esc(a)}">${esc(label(a))}</option>`).join('')}</select></label>
      <label>Balance now ₹<input name="bal" type="number" step="0.01" inputmode="decimal" required></label></div><button class="btn">Save</button></form></details></section>`;
}

// Recurring payments, card bills and maturing deposits: paid, due or overdue, soonest first.
function comingUp(L, today) {
  const u = upcoming(L, S.doc, today);
  if (!u.length) return '';
  const when = x => x.status === 'paid' ? `paid · next ${day(x.due, { day: 'numeric', month: 'short' })}` : x.status === 'overdue' ? `<span style="color:var(--bad)">overdue since ${day(x.due, { day: 'numeric', month: 'short' })}</span>`
    : `${x.inflow ? '' : 'due '}${day(x.due, { day: 'numeric', month: 'short' })}${x.min ? ` · minimum ${inr(x.min)}` : ''}`;
  return `<section class="card"><h2>Coming up</h2>${u.map(x => `<div class="row">${av(x.card ? 'Bills' : x.inflow ? 'Invest:Emergency' : x.c)}<div class="grow"><div>${esc(x.name)}</div>
    <div class="mute">${when(x)}${x.card || x.inflow ? '' : ` · <a href="#" data-notrec="${esc(x.key)}">not a bill</a>`}</div></div><div class="amt n${x.inflow ? ' pos' : ''}">${inr(x.amt)}</div></div>`).join('')}
    <p class="mute" style="margin-top:8px">Payments seen two months running, card bills from statement SMS, and deposits you added on Invest.</p></section>`;
}

function sipAlert(L, s, today) {
  const c = sipCheck(L, s, today, S.doc.anchors);
  if (!c || !c.need || today < addDays(c.due, -3)) return '';
  const msg = c.bal == null
    ? `Set your ${esc(s.sipBank)} balance below so I can check it covers the ${inr(s.sipAmount)} SIP on ${day(c.due)}.`
    : `${esc(s.sipBank)} has about <b>${inr(c.bal)}</b>. Move <b>${inr(c.short)}</b>${s.stipendBank && s.stipendBank !== s.sipBank ? ` from ${esc(s.stipendBank)}` : ''} before ${day(c.due)} to cover the ${inr(s.sipAmount)} SIP + ${inr(s.sipBuffer)} extra.`;
  return `<div class="insight" style="background:color-mix(in srgb,var(--bad) 14%,var(--card))">${ic('alert')} ${msg}</div>`;
}

let sent = {};
const b64uBytes = s => C.unb64(s.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (s.length % 4)) % 4));
// Tell the server only what it needs to decide on notifications: reminder day + yes/no, and salted hashes of known payees.
async function tellServer() {
  const L = list(), s = S.doc.settings, c = sipCheck(L, s, shownDay, S.doc.anchors);
  sent.cfg ??= await (await api('/config')).json();
  const put = async (path, body) => { if (sent[path] !== body) { await api(path, { method: 'PUT', body }); sent[path] = body; } };
  const bills = upcoming(L, S.doc, shownDay).filter(u => u.status === 'upcoming').map(u => addDays(u.due, -1)).filter(d => d >= shownDay);
  if (c || bills.length) await put('/remind', JSON.stringify({ day: c ? +c.remind.slice(8) : 0, date: c?.remind ?? '', need: !!c?.need, bills: [...new Set(bills)] }));
  const learned = Object.entries(S.doc.learned || {}).filter(([, v]) => !v.deleted);
  const keys = [...new Set([...L.filter(t => t.dir === 'dr' && t.c !== 'Other' && !t.friend).map(t => merchantKey(t.desc)), ...learned.filter(([, v]) => !v.friend).map(([k]) => k)])].filter(Boolean);
  const ask = learned.filter(([, v]) => v.friend).map(([k]) => k); // friends: ping for money in and out
  const hash = async ks => (await Promise.all(ks.map(k => C.knownHash(sent.cfg.salt, k)))).sort();
  await put('/known', JSON.stringify({ hashes: await hash(keys), ask: await hash(ask) }));
  if (S.noticeToken) await put('/notice', JSON.stringify({ hash: await C.sha256(S.noticeToken) }));
}
async function enablePush() {
  if (!('PushManager' in window) || !navigator.serviceWorker) throw new Error('On iPhone: add the app to your Home Screen, open it from there, then try again');
  if ((await Notification.requestPermission()) !== 'granted') throw new Error('Notifications were not allowed (change it in Settings → Notifications)');
  sent.cfg ??= await (await api('/config')).json();
  const sub = await (await navigator.serviceWorker.ready).pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: b64uBytes(sent.cfg.vapid) });
  await api('/push', { method: 'POST', body: JSON.stringify(sub) });
  status('Notifications on for this device');
}

// Every payment keeps its own category. "remember" also makes it the payee's default for payments not yet sorted.
// Picking something different from a payee's default for one payment marks the payee mixed: its payments get asked about.
// Friends, unnamed payees and one-off categories (Gifts, Other) never become a default.
const canRemember = (t, cat) => !ONE_OFF.has(cat) && !taught(t, S.doc.learned)?.friend && !vague(t.desc, t.raw) && !isCashIn(t) && !!merchantKey(t.desc);
const rememberByDefault = t => S.sheet?.mode === 'sort' && !taught(t, S.doc.learned); // a payee seen for the first time
function setCat(id, cat, remember = rememberByDefault(S.doc.txns[id])) {
  const t = S.doc.txns[id], key = merchantKey(t.desc), now = Date.now(), l = taught(t, S.doc.learned);
  remember &&= canRemember(t, cat);
  change(doc => {
    Object.assign(doc.txns[id], { cat, updatedAt: now });
    if (remember) (doc.learned ??= {})[key] = { cat, updatedAt: now };
    else if (l?.cat && l.cat !== cat && !l.mixed && canRemember(t, l.cat) && !ONE_OFF.has(cat)) doc.learned[key] = { ...l, mixed: true, updatedAt: now };
  });
  status(remember ? `Got it: ${t.desc} is ${nice(cat)} by default` : `This payment: ${nice(cat)}${l?.cat && l.cat !== cat && !l.mixed && !ONE_OFF.has(cat) ? ` · I'll ask about ${t.desc} each time` : ''}`);
}
// Who is this payee? Asked once, remembered (also for names a bank cuts short).
function setWho(id, who) {
  const t = S.doc.txns[id], key = merchantKey(t.desc), now = Date.now(), cur = taught(t, S.doc.learned);
  if (who === 'me') return pickCat(id, 'Transfer');
  if (who === 'friend' && key && !cur?.friend) change(doc => ((doc.learned ??= {})[key] = { friend: true, updatedAt: now }));
  if (who === 'shop' && cur?.friend) change(doc => { // not a friend after all
    for (const [k, v] of Object.entries(doc.learned)) if (v.friend && (k === key || k.startsWith(key) || key.startsWith(k))) doc.learned[k] = { deleted: true, updatedAt: now };
  });
  S.sheet.whatFor = id;
  renderSheet();
}
// After a category is chosen, the sort queue moves on and a details view closes.
function pickCat(id, cat) {
  setCat(id, cat, S.sheet?.remember);
  if (S.sheet) S.sheet.remember = undefined;
  if (S.sheet?.mode !== 'sort') return closeSheet();
  const still = new Set(toSort(list()).map(t => t.id)); // a remembered answer may have sorted other payments too
  S.sheet.ids = S.sheet.ids.filter(x => x !== id && still.has(x));
  S.sheet.whatFor = null;
  renderSheet();
}

// Search everything (all months): payee, bank text, amount (1250, 1,250.00), date, category, account, UPI reference / id.
function searchResults(all) {
  const words = S.q.toLowerCase().split(/\s+/).filter(Boolean).map(w => (/^[\d,.]+$/.test(w) ? w.replace(/,/g, '') : w));
  const hits = all.filter(t => {
    const hay = [t.desc, t.raw, t.note, t.ref, t.id, t.amt, t.amt.toFixed(2), t.date, day(t.date, { day: 'numeric', month: 'short', year: 'numeric' }), nice(t.c), label(t.acct)].join(' ').toLowerCase();
    return words.every(w => hay.includes(w));
  });
  if (!hits.length) return '<section class="card"><p class="mute">No matches. Try part of a name, an amount or a UPI reference.</p></section>';
  return `<p class="mute" style="margin:0 6px 8px">${hits.length} match${hits.length > 1 ? 'es' : ''} · net spending ${inr2(sumSpend(hits))}</p>
    <section class="card">${hits.slice(0, 200).map(t => txRow(t)).join('')}</section>${hits.length > 200 ? '<p class="mute">Showing the latest 200. Add a word to narrow it down.</p>' : ''}`;
}

// ---- bottom sheet: sort queue, payment details, add a transaction ----
const SPEND = ['Food', 'Groceries', 'Transport', 'Travel', 'Shopping', 'Bills', 'Entertainment', 'Education', 'Health', 'Rent', 'Gifts', 'Cash'];
const pickFor = t => {
  const dr = t.dir === 'dr';
  if (t.cashIn) return ['Cash', 'Pass-through', 'Lending', 'Income:Other']; // whose cash was it?
  if (t.friend) return dr ? ['Lending', 'Pass-through', ...SPEND, 'Other'] : ['Lending', 'Pass-through', 'Income:Other', ...SPEND]; // a credit in a spending category = their share back
  if (t.vague) return dr ? [...SPEND, 'Lending', 'Pass-through', 'Transfer', 'Invest:MF', 'Invest:Stocks', 'Other'] : ['Income:Other', 'Lending', 'Pass-through', 'Transfer', ...SPEND];
  return dr ? [...SPEND, 'Invest:MF', 'Invest:Stocks', 'Transfer', 'Pass-through', 'Other'] : ['Income:Other', 'Transfer', 'Pass-through', ...SPEND]; // shop credit in a category = refund
};
const catLabel = (t, c) => (t.cashIn ? { Cash: 'My own cash', 'Pass-through': "A friend's, passed on", Lending: 'Lent / repaid', 'Income:Other': 'Income / gift' }[c]
  : c === 'Cash' && t.dir === 'dr' ? 'Cash withdrawal' : c === 'Lending' ? (t.dir === 'dr' ? 'Lent / paid back' : 'Repaid / borrowed') : c === 'Income:Other' ? (t.friend ? 'Gift / other' : 'Income') : nice(c));
const openSort = (first = []) => {
  const ids = toSort(list()).map(t => t.id);
  if (!ids.length) return status('Nothing to sort');
  S.sheet = { mode: 'sort', ids: [...new Set([...first.filter(id => ids.includes(id)), ...ids])] }; // newest arrivals first
  renderSheet();
};
const openDetail = id => { S.sheet = { mode: 'detail', id }; renderSheet(); };
const openAdd = (form = null) => { S.sheet = { mode: 'add', form }; renderSheet(); };
const closeSheet = () => { S.sheet = null; $('#sheet').innerHTML = ''; };
const sheetWrap = (name, inner) => `<div class="sheet-wrap" data-act="sheetclose"><div class="sheet" role="dialog" aria-modal="true" aria-label="${name}"><div class="grab"></div>${inner}</div></div>`;

function renderSheet() {
  const sh = S.sheet, box = $('#sheet');
  if (!sh) return (box.innerHTML = '');
  if (sh.mode === 'add') return (box.innerHTML = sheetWrap('Add a transaction', addBody(sh.form)));
  if (sh.mode === 'html') return (box.innerHTML = sheetWrap('Edit', sh.html));
  if (sh.mode === 'pass') {
    const p = passThroughs(list(), S.doc.settings.notPass || []).find(x => x.out.id === sh.id);
    if (!p) return closeSheet();
    return (box.innerHTML = sheetWrap('Money in and out', `<p class="q" style="margin-top:0">Money in and out</p>
      <h2 class="gh">Came in · ${inr2(p.ins.reduce((a, c) => a + c.amt, 0))}</h2>${p.ins.map(t => txRow(t)).join('')}
      <h2 class="gh">Went out · ${inr2(p.out.amt)}</h2>${txRow(p.out)}
      <p class="mute hint">Tap one to see the bank's message. Pass-through = someone else's money: it then isn't your spending or income.</p>${passButtons(p)}`));
  }
  const id = sh.mode === 'sort' ? sh.ids[0] : sh.id, t = id && list().find(x => x.id === id);
  if (!t) return closeSheet();
  box.innerHTML = sheetWrap(sh.mode === 'sort' ? 'Sort a payment' : 'Payment', payBody(t, sh));
}

function payBody(t, sh) {
  const dr = t.dir === 'dr', to = dr ? 'to' : 'from', detail = sh.mode === 'detail';
  const skip = `<button class="btn ghost" style="width:100%" data-act="sheetskip">Skip for now</button>`;
  const head = `<div class="mute">${!detail && sh.ids.length > 1 ? `${sh.ids.length} to sort · ` : ''}${day(t.date)} · ${esc(label(t.acct))}${t.friend ? ' · friend' : ''}</div>
    <div class="big ${dr ? '' : 'pos'}" style="margin-top:6px;font-size:clamp(26px,8vw,34px)">${dr ? '' : '+'}${inr2(t.amt)}</div><div>${to} <b>${esc(t.desc)}</b></div>
    ${t.raw && t.raw !== t.desc ? `<p class="mute raw">${esc(t.raw)}</p>` : ''}`;
  const who = cur => `<div class="catgrid">${[['friend', 'users', 'A friend', 1], ['shop', 'bag', 'Shop / service', 3], ['me', 'swap', 'Me (my account)', 0]]
    .map(([k, i, l, c]) => `<button data-who="${k}" style="--c:var(--c${c})"${cur === k ? ' aria-pressed="true"' : ''}>${ic(i)}${l}</button>`).join('')}</div>`;
  if (!detail && !t.friend && !t.vague && !t.cashIn && sh.whatFor !== t.id)
    return head + `<p class="q">Who is ${esc(t.desc)}?</p>${who()}<p class="mute hint">Asked once per payee. For friends, I'll then ask what each payment was for.</p>${skip}`;
  const q = t.cashIn ? 'Cash paid into your account. Whose cash was it?' : t.vague ? "The bank didn't say who this was. What was it?" : t.friend ? `What was this ${to} ${esc(t.desc)} for?` : dr ? `What do you buy at ${esc(t.desc)}?` : `What was this from ${esc(t.desc)}?`;
  const l = taught(t, S.doc.learned), canSave = !t.vague && !t.friend && !t.cashIn && !!merchantKey(t.desc);
  if (canSave) sh.remember ??= rememberByDefault(t);
  const hint = t.cashIn ? 'My own cash = unspent cash going back, so it lowers your cash spending. Just this deposit.' : t.vague ? 'Just this payment.' : t.friend ? (dr ? 'Just this payment. Lent = they owe you; it is not your spending.' : 'Just this payment. A spending category = their share back, and lowers that spending.')
    : t.ask && l?.mixed ? `${esc(t.desc)} is used for different things, so I ask each time. My guess: ${nice(t.c)}.`
    : t.ask ? `Money from ${esc(t.desc)}: a refund (pick the category) or income?`
    : `<label class="toggle"><input type="checkbox" data-remember${sh.remember ? ' checked' : ''}> Remember for every payment ${to} <b>${esc(t.desc)}</b></label>`;
  return head + (detail && !t.vague ? `<p class="q">Who is this?</p>${who(t.friend ? 'friend' : t.c === 'Transfer' ? 'me' : 'shop')}` : '')
    + `<p class="q">${q}</p><div class="catgrid">${pickFor(t).map(c => `<button data-pick="${c}" style="${col(c)}"${detail && t.c === c ? ' aria-pressed="true"' : ''}>${icon(c)}${catLabel(t, c)}</button>`).join('')}</div>
    <p class="mute hint">${hint}</p>`
    + (detail ? `<label>Note<input data-note="${esc(t.id)}" value="${esc(t.note || '')}" placeholder="e.g. dinner with Sam #goa" autocomplete="off"></label>
      <p class="mute hint">#words are tags: search one to see its payments and total.</p>` : '')
    + (detail ? `<div style="display:flex;gap:8px">${t.src === 'manual' ? `<button class="btn ghost" data-del="${esc(t.id)}" style="flex:1;color:var(--bad)">Delete</button>` : ''}<button class="btn" data-act="sheetclose" style="flex:1">Done</button></div>` : skip);
}

function addBody(form) {
  const accts = [...new Set(['cash', ...list().map(t => t.acct)])];
  if (!form) return `<p class="q" style="margin-top:0">Add a transaction</p>${[
    ['cash', 'wallet', 'Cash or other payment', "Something the bank SMS won't show"],
    ['sms', 'clip', 'Paste a bank SMS', 'For a message the Shortcut missed'],
    ['import', 'file', 'Import a statement', 'XLS, CSV or TXT from your bank · overlaps are skipped'],
  ].map(([k, i, t, d]) => `<button class="addopt" data-add="${k}">${ic(i)}<span><b>${t}</b><span class="mute">${d}</span></span>${ic('chev-r')}</button>`).join('')}`;
  const back = `<button class="link" data-add="">${ic('chev-l')} Back</button>`;
  if (form === 'cash') return back + `<form data-form="add"><div class="grid">
      <label>Amount ₹<input name="amt" type="number" step="0.01" min="0.01" inputmode="decimal" required></label>
      <label>Type<select name="dir"><option value="dr">Spent</option><option value="cr">Received</option></select></label>
      <label>What / who<input name="desc" required placeholder="e.g. Auto, chai, John"></label>
      <label>Date<input name="date" type="date" value="${shownDay}" required></label>
      <label>Account<select name="acct">${accts.map(a => `<option value="${esc(a)}">${esc(a === 'cash' ? 'Cash' : label(a))}</option>`).join('')}</select></label>
      <label>Category<select name="cat"><option value="">Auto (from rules)</option>${CATS.map(c => `<option value="${c}">${nice(c)}</option>`).join('')}</select></label></div>
      <button class="btn" style="width:100%">Add</button></form>`;
  if (form === 'sms') return back + `<form data-form="sms"><p class="mute" style="margin-top:8px">In Messages: long-press the bank SMS → Copy → paste here.</p>
      <label>Message<textarea name="text" rows="4" style="min-height:120px" required></textarea></label><button class="btn" style="width:100%">Add</button></form>`;
  return back + `<form data-form="import"><p class="mute" style="margin-top:8px"><b>ICICI:</b> iMobile → Statement → XLS. <b>Standard Chartered:</b> Account transactions → download. <b>Other banks:</b> a CSV with Date, Withdrawal and Deposit columns.</p>
      <label>File<input name="file" type="file" accept=".xls,.txt,.csv,application/vnd.ms-excel,text/plain,text/csv" required></label>
      <details><summary class="mute">Another bank's CSV?</summary><label>Account<input name="acct" list="accts" placeholder="BANK-1234"><datalist id="accts">${accts.map(a => `<option value="${esc(a)}">`).join('')}</datalist></label></details>
      <button class="btn" style="width:100%">Import</button></form>`;
}

const itemForm = (i = {}) => `<form data-form="item">${i.id ? `<input type="hidden" name="id" value="${esc(i.id)}">` : ''}<div class="grid">
  <label>Type<select name="kind">${ITEM_KINDS.map(k => `<option${k === i.kind ? ' selected' : ''}>${k}</option>`).join('')}</select></label>
  <label>Name<input name="name" value="${esc(i.name || '')}" placeholder="e.g. SBI FD" autocomplete="off"></label>
  <label>Value now ₹<input name="value" type="number" step="0.01" min="0" inputmode="decimal" value="${i.value ?? ''}" required></label>
  <label>Matures on (FD)<input name="maturity" type="date" value="${esc(i.maturity || '')}"></label></div>
  <p class="mute hint">Update the value now and then (PPF and EPF passbooks, gold price). A loan's value is what you still owe.</p>
  <button class="btn" style="width:100%">${i.id ? 'Save' : 'Add'}</button></form>`;

// Your statement passwords (Settings), each also in capitals and small letters; own = just the ones you typed.
const pdfPasswords = (own = false) => { const p = String(S.doc?.settings?.pdfPasswords || '').split('\n').map(x => x.trim()).filter(Boolean); return own ? p : [...new Set(p.flatMap(x => [x, x.toUpperCase(), x.toLowerCase()]))]; };
// A CAS checked against your holdings: each ISIN's AMFI code / NSE symbol first, so Kite and hand-added ones match.
async function importCas(cas) {
  const quote = i => api('/quote?isin=' + i).then(r => r.json()).catch(() => null); // offline: matched by ISIN only
  const resolved = Object.fromEntries(await Promise.all([...new Set(cas.holdings.map(l => l.isin))].map(async i => [i, await quote(i)])));
  return mergeCas(S.doc.holdings, cas, resolved, Date.now());
}
// A PDF from your mailbox, opened with your statement passwords. A CAS is checked against your holdings straight away.
// One that none opens waits on this device, encrypted with your vault key, until you add its password.
async function takeDoc(msg) {
  const { doc } = msg, id = `${msg.at}-${doc.name}`.slice(0, 160);
  const done = entry => { (S.doc.docs ??= {})[id] = { name: doc.name, from: msg.from, subject: doc.subject, at: msg.at, ...entry, updatedAt: Date.now() }; S.dirty = true; view = null; };
  let text;
  try { text = await (await import('./pdf.js')).readPdf(C.unb64(doc.pdf), pdfPasswords()); }
  catch (e) {
    if (!/password/.test(e.message)) return done({ status: 'unread', why: e.message });
    await kv.set('lockedDocs', [...((await kv.get('lockedDocs')) || []), await C.encrypt(S.encKey, msg)].slice(-10));
    return done({ status: 'locked' });
  }
  const cas = parseCas(text);
  if (!cas.holdings.length) return done({ status: 'unread', why: 'not a CAS: listed only' });
  const { holdings, report } = await importCas(cas);
  S.doc.holdings = holdings; S.prices = {};
  done({ status: 'cas', cas: { date: cas.date, total: cas.total, holdings: cas.holdings.map(h => ({ value: h.value })) }, report });
  S.docNotice = [true, 'CAS from your mailbox', `${report.length} holdings checked. See them in Settings → Mailbox → Documents.`];
}
// New statement passwords: try the documents that were waiting for one.
async function retryLocked() {
  const waiting = (await kv.get('lockedDocs')) || [];
  if (!waiting.length) return;
  await kv.set('lockedDocs', []);
  for (const blob of waiting) await takeDoc(await C.decrypt(S.encKey, blob)).catch(e => console.warn('document', e));
  await saveLocal(); render(); sync();
}

// After a CAS import: every line of the statement, and whether the app has it.
function casReport(cas, report) {
  const sum = cas.holdings.reduce((a, l) => a + l.value, 0), ok = cas.total == null || Math.abs(sum - cas.total) < 1;
  const say = r => ({ added: 'Added', kite: r.ok ? 'In Kite sync, same units' : `Kite shows ${+(r.have ?? 0).toFixed(3)} units`,
    hand: r.ok ? 'Added by hand, same units' : `You entered ${+(r.have ?? 0).toFixed(3)} units`, notkite: 'Not in your Kite holdings: tap Sync from Kite' }[r.status]);
  const good = r => r.status === 'added' || r.ok;
  return `<p class="q" style="margin-top:0">CAS${cas.date ? ` as on ${day(cas.date, { day: 'numeric', month: 'short', year: 'numeric' })}` : ''}</p>
    <p class="mute">${cas.holdings.length} holding${cas.holdings.length > 1 ? 's' : ''} worth ${inr2(sum)}${cas.total == null ? '' : ok ? ", the statement's own total" : `, but the statement's total is ${inr2(cas.total)}: some lines weren't read`}.</p>
    ${report.map(r => `<div class="row">${av(r.type === 'mf' ? 'Invest:MF' : 'Invest:Stocks')}<div class="grow"><div>${esc(r.name)}</div>
      <div class="mute">${+r.qty} units · ${esc(r.dp ? r.dp.split(' ')[0] : 'MF folio')} · <span style="color:var(${good(r) ? '--good' : '--warn'})">${say(r)}</span></div></div><div class="amt n">${inr(r.value)}</div></div>`).join('')}
    <button class="btn" data-act="sheetclose" style="width:100%;margin-top:12px">Done</button>`;
}

const views = {
  today() {
    const today = shownDay, L = list(), s = S.doc.settings, r = summary(L, s, today), st = streak(L, s, today);
    const pct = r.allowance > 0 ? Math.min(1, r.spentToday / r.allowance) : r.spentToday > 0 ? 1 : 0, CIRC = 2 * Math.PI * 48;
    const health = r.leftToday < 0 ? ic('x') + ' Over today' : pct > 0.8 ? ic('alert') + ' Close to the limit' : ic('check') + ' On track';
    // last 7 days
    const days = [...Array(7)].map((_, i) => addDays(today, i - 6));
    const splits = days.map(d => split(L.filter(t => t.date === d))), vals = splits.map(x => x.total), max = Math.max(r.allowance, ...vals, 1);
    const sel = days.includes(S.selDay) ? S.selDay : today, selTs = L.filter(t => t.date === sel), selSplit = splits[days.indexOf(sel)];
    // month by category: top 4 coloured categories, everything else (incl. grey-slot ones) folded into Other
    const m = L.filter(t => t.date.startsWith(today.slice(0, 7)) && isSpend(t)), by = {};
    for (const t of m) by[t.c] = (by[t.c] || 0) + spendOf(t);
    const spent = Math.max(0, sumSpend(m));
    const sorted = Object.entries(by).filter(([c, v]) => slot(c) && v > 0).sort((a, b) => b[1] - a[1]), top = sorted.slice(0, 4);
    const rest = spent - top.reduce((a, [, v]) => a + v, 0);
    const cats = rest > 0.5 ? [...top, ['Other', rest]] : top;
    return `<section class="hero"><div class="hello">${greet()}<small>${day(today, { weekday: 'long', day: 'numeric', month: 'long' })}</small></div>
      <div class="hm"><svg class="ring" viewBox="0 0 112 112" aria-hidden="true"><circle class="t" cx="56" cy="56" r="48"/>
        <circle class="v" cx="56" cy="56" r="48" stroke-dasharray="${CIRC}" stroke-dashoffset="${CIRC}" data-s="stroke-dashoffset:${CIRC * (1 - pct)}"/></svg>
        <div><div class="lab">Left to spend today</div><div class="big">${inr(r.leftToday)}</div><div class="lab">spent ${inr(r.spentToday)} of ${inr(r.allowance)}</div></div></div>
      <div class="chips"><span class="chip">${health}</span>${st ? `<span class="chip">${ic('flame')} ${st}-day streak</span>` : ''}<span class="chip">${ic('cal')} ${r.daysLeft - 1} days after today</span>${toSort(L).length ? `<a href="#" class="chip" data-act="sort" style="color:#fff;text-decoration:none">${ic('tag')} ${toSort(L).length} to sort</a>` : ''}</div></section>
    ${sipAlert(L, s, today)}
    ${passCard(L)}
    ${incomeCard(L, s)}
    ${!s.selfMatch && L.length ? `<form class="insight" data-form="settings">${ic('users')} <b>Self-transfers:</b> what's your first name as banks print it?
      <div style="display:flex;gap:8px;margin-top:8px"><input name="selfMatch" placeholder="e.g. john" autocapitalize="off" autocorrect="off" required><button class="btn" style="margin:0">Save</button></div></form>` : ''}
    <div class="insight">${insight(L, r, s, today)}</div>
    ${accountsCard(L)}
    ${comingUp(L, today)}
    <section class="card"><h2>Last 7 days <b class="n">${inr(vals.reduce((a, b) => a + b, 0))}</b></h2>
      <div class="week">${r.allowance ? `<div class="lim" style="bottom:${21 + (r.allowance / max) * 85}px" title="Today's allowance ${inr(r.allowance)}"></div>` : ''}
      ${days.map((d, i) => `<button class="col${r.allowance && vals[i] > r.allowance ? ' over' : ''}${d === sel ? ' sel' : ''}" data-day="${d}" aria-pressed="${d === sel}" aria-label="${day(d)}: ${inr2(vals[i])} spent">
        <i style="height:0" data-s="height:${(vals[i] / max) * 85}px">${splits[i].parts.map(([c, v]) => `<b style="${col(c)};flex:${v}"></b>`).join('')}</i><span>${day(d, { weekday: 'narrow' })}</span></button>`).join('')}</div>
      <p class="mute" style="margin-top:8px">Tap a day for its breakdown · dashed line = today's allowance${vals.some(v => r.allowance && v > r.allowance) ? ' · red outline = above it' : ''}</p></section>
    <section class="card"><h2>${sel === today ? 'Today' : day(sel, { weekday: 'long', day: 'numeric', month: 'short' })} <b class="n">${inr2(selSplit.total)} spent</b></h2>
      ${selSplit.parts.length ? legend(selSplit.parts, selSplit.total) : '<p class="mute">No spending this day.</p>'}
      ${selTs.length ? `<p class="mute" style="margin-top:10px">${selTs.length} payment${selTs.length > 1 ? 's' : ''}</p>
      <div class="scrolly${selTs.length > 4 ? ' more' : ''}" role="list">${selTs.map(t => txRow(t)).join('')}</div>` : ''}</section>
    <section class="card"><h2>${day(today, { month: 'long' })} budget <b class="n ${r.monthLeft < 0 ? 'neg' : ''}">${inr(r.monthLeft)} left</b></h2>
      <div class="mute">${inr(spent)} spent of ${inr(r.budget)} · ${s.spendPct}% of your ${day(addDays(today.slice(0, 8) + '01', -1), { month: 'long' })} ${lc(incomeName())} ${r.stipend ? `${inr(r.stipend)} (paid ${r.stipendFrom.map(d => day(d, { day: 'numeric', month: 'short' })).join(' + ')})` : '(not received yet)'}</div>${bar(spent, r.budget)}
      ${cats.length ? `<div class="stack" style="margin-top:14px">${cats.map(([c, v]) => `<i style="${col(c)};flex:${v}" title="${esc(c)} ${inr(v)}"></i>`).join('')}</div>
      <div class="leg">${cats.map(([c, v]) => `<span class="dot" style="${col(c)}"></span><span>${esc(c)}</span><span class="n">${inr(v)}</span><span class="mute n">${Math.round((v / spent) * 100)}%</span>`).join('')}</div>` : ''}</section>
    <section class="card"><h2>Invest pool <b class="n">${inr(r.pool)}</b></h2>
      ${Object.entries(r.targets).map(([k, v]) => `<div class="row">${av(k)}<div class="grow"><div style="display:flex;justify-content:space-between"><span>${nice(k)}</span>
        <span class="n mute">${inr(r.actual[k])} / ${inr(v)}</span></div>${bar(r.actual[k], v, r.actual[k] >= v && v > 0 ? 'background:var(--good)' : '')}</div></div>`).join('')}
      ${(c => c ? `<p class="mute" style="margin-top:8px">${ic('cal')} Next SIP ${inr(s.sipAmount)} on ${day(c.due)} from ${esc(s.sipBank)}: ${c.paid ? 'paid' : c.bal == null ? 'balance unknown' : c.short ? `short by ${inr(c.short)}` : 'covered'}</p>` : '')(sipCheck(L, s, today, S.doc.anchors))}</section>
    <section class="card"><h2>Recent</h2>${L.slice(0, 6).map(t => txRow(t)).join('') || '<p class="mute">No transactions yet. Set up the SMS Shortcut or import a statement.</p>'}</section>`;
  },

  txns() {
    const all = list(), sort = toSort(all), sortIds = new Set(sort.map(t => t.id)), m = all.filter(t => t.date.startsWith(S.month));
    const F = { all: ['All', () => true], spent: ['Spent', t => spendOf(t) > 0], received: ['Received', t => t.dir === 'cr' && t.c.startsWith('Income:')],
      lending: ['Lending', t => t.c === 'Lending'], sort: ['To sort', t => sortIds.has(t.id)] };
    const shown = m.filter((F[S.filter] ?? F.all)[1]), byDay = {};
    for (const t of shown) (byDay[t.date] ??= []).push(t);
    const tags = {};
    for (const t of all) for (const g of tagsOf(t)) tags[g] = (tags[g] || 0) + spendOf(t);
    const fr = friends(all), frShown = S.allFriends ? fr : fr.slice(0, 3), net = fr.reduce((a, g) => a + g.net, 0);
    // ponytail: renders the whole month (~100-300 rows); paginate if a month ever gets into thousands
    return `<form class="search" data-form="search" role="search"><input type="search" name="q" data-search value="${esc(S.q || '')}" placeholder="Search payee, amount, UPI ref…" autocomplete="off" autocapitalize="off" spellcheck="false" aria-label="Search transactions"><button type="button" class="clr" data-act="clearsearch" aria-label="Clear search">${ic('x')}</button></form>
    <div id="results">${S.q ? searchResults(all) : `<section class="card">
      <div class="mnav"><button data-act="mprev" aria-label="Previous month">${ic('chev-l')}</button><b>${day(S.month + '-01', { month: 'long', year: 'numeric' })}</b>
        <button data-act="mnext" aria-label="Next month"${S.month >= localDate().slice(0, 7) ? ' disabled' : ''}>${ic('chev-r')}</button></div>
      <div class="stats"><div><div class="mute">Spent</div><div class="big" style="font-size:26px">${inr(sumSpend(m))}</div></div>
      <div><div class="mute">Received</div><div class="big pos" style="font-size:26px">${inr(sumAmt(m.filter(t => t.dir === 'cr' && t.c.startsWith('Income:'))))}</div></div>
      <div><div class="mute">Invested</div><div class="big" style="font-size:26px">${inr(investedOf(m))}</div></div></div></section>
    ${passCard(all)}
    ${sort.length ? `<a href="#" class="banner" data-act="sort">${ic('tag')}<span><b>${sort.length} payment${sort.length > 1 ? 's' : ''} to sort</b><br><span class="mute">One tap each · friends get asked per payment</span></span>${ic('chev-r')}</a>` : ''}
    <div class="filters" role="toolbar" aria-label="Filter">${Object.entries(F).map(([k, [l]]) => `<button data-filter="${k}" aria-pressed="${S.filter === k}">${l}${k === 'sort' && sort.length ? ` · ${sort.length}` : ''}</button>`).join('')}</div>
    ${fr.length && (S.filter === 'all' || S.filter === 'lending') ? `<section class="card"><h2>Lending <b class="n ${net < 0 ? 'neg' : 'pos'}">net ${inr(net)}</b></h2>
      ${frShown.map(g => `<div class="row">${av('Lending')}<div class="grow"><div>${esc(g.name)}</div><div class="mute">${g.net > 0 ? 'owes you' : 'you owe'} · ${g.n} payment${g.n > 1 ? 's' : ''}</div></div>
      <div class="amt n ${g.net > 0 ? 'pos' : 'neg'}">${inr(Math.abs(g.net))}</div></div>`).join('')}
      ${fr.length > 3 ? `<button class="link" data-act="allfriends">${S.allFriends ? 'Show fewer' : `Show all ${fr.length}`}</button>` : ''}</section>` : ''}
    ${S.filter === 'all' && Object.keys(tags).length ? `<section class="card"><h2>Tags</h2><div class="filters" style="flex-wrap:wrap;margin:0">${Object.entries(tags).sort((a, b) => b[1] - a[1])
      .map(([g, v]) => `<button data-tagq="${esc(g)}">${esc(g)} · ${inr(v)}</button>`).join('')}</div></section>` : ''}
    ${Object.entries(byDay).map(([d, ts]) => `<section class="card"><h2>${day(d)} <b class="n">${inr(sumSpend(ts))}</b></h2>${ts.map(t => txRow(t)).join('')}</section>`).join('')
      || `<section class="card"><p class="mute">${S.filter === 'all' ? 'Nothing this month. Tap + to add.' : 'Nothing here this month.'}</p></section>`}
    `}</div><div style="height:72px"></div>`;
  },

  invest() {
    const hs = Object.values(S.doc.holdings).filter(h => !h.deleted);
    let val = 0, cost = 0, costed = 0;
    const rows = hs.map(h => {
      const p = S.prices[h.type + h.code] ?? h.lastPrice, v = p ? p * h.qty : null, c = costOf(h, p);
      if (v != null) { val += v; if (c != null) { cost += c; costed += v; } }
      return `<div class="row">${av(h.type === 'mf' ? 'Invest:MF' : 'Invest:Stocks')}<div class="grow"><div>${esc(h.name || S.names[h.type + h.code] || h.code)}</div>
        <div class="mute">${+h.qty} × ${p ? inr2(p) : '…'}${h.src === 'kite' ? ' · Kite' : h.src === 'cas' ? ` · CAS ${h.asOf ? day(h.asOf, { day: 'numeric', month: 'short' }) : ''}${h.dp ? ` · ${esc(h.dp.split(' ')[0])}` : ''} · <a href="#" data-delh="${esc(h.id)}">remove</a>` : ` · <a href="#" data-edith="${esc(h.id)}">edit</a> · <a href="#" data-delh="${esc(h.id)}">remove</a>`}</div></div>
        <div class="amt"><div class="n">${v != null ? inr(v) : '…'}</div>${v != null && c != null ? `<div class="n ${v < c ? 'neg' : 'pos'}" style="font-size:13px">${v >= c ? '▲' : '▼'} ${inr(Math.abs(v - c))}</div>` : ''}</div></div>`;
    }).join('');
    const bal = balances(list(), S.doc.anchors), items = Object.values(S.doc.items || {}).filter(i => !i.deleted);
    const cash = Object.values(bal).reduce((a, b) => a + (b || 0), 0), pl = costed - cost, other = items.reduce((a, i) => a + itemValue(i), 0);
    const cards = cardBills(list(), S.doc.bills, shownDay).filter(b => b.status !== 'paid').reduce((a, b) => a + b.amt, 0);
    return `<section class="hero"><div class="lab">Net worth</div><div class="big">${inr(cash + val + other - cards)}</div>
      <div class="chips" style="margin-top:12px"><span class="chip">${ic('bank')} Bank ${inr(cash)}</span><span class="chip">${ic('trend')} Holdings ${inr(val)}</span>
      ${items.length ? `<span class="chip">${ic('shield')} Other ${inr(other)}</span>` : ''}${cards ? `<span class="chip">${ic('receipt')} Card bills −${inr(cards)}</span>` : ''}
      <span class="chip">${pl >= 0 ? '▲' : '▼'} P&amp;L ${inr(Math.abs(pl))}${cost ? ` (${((pl / cost) * 100).toFixed(1)}%)` : ''}</span></div></section>
    ${accountsCard(list())}
    <section class="card"><h2>Holdings <button class="link" data-act="kite" style="min-height:0;padding:0">${ic('swap')} Sync from Kite</button></h2>
      ${(at => at ? `<p class="mute" style="margin:-4px 0 6px">Kite · synced ${new Date(at).toLocaleString('en-IN', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })}</p>` : '')(Math.max(0, ...hs.filter(h => h.src === 'kite').map(h => h.updatedAt)))}
      ${rows || '<p class="mute">None yet. Sync from Kite, or add one below.</p>'}</section>
    <details class="card"><summary>Add holding</summary><form data-form="holding"><div class="grid">
      <label>Type<select name="type"><option value="s">Stock / ETF</option><option value="mf">Mutual fund</option></select></label>
      <label>Code<input name="code" placeholder="NIFTYBEES.NS or 120716" required></label>
      <label>Quantity / units<input name="qty" type="number" step="any" min="0" required></label>
      <label>Total invested ₹<input name="invested" type="number" step="any" min="0" inputmode="decimal" required></label></div>
      <p class="mute" style="margin-top:8px">Stocks: NSE symbol + <code>.NS</code>. Mutual funds: AMFI scheme code (search on mfapi.in).</p>
      <button class="btn">Add</button></form></details>
    <section class="card"><h2>Other assets and loans <b class="n">${inr(other)}</b></h2>
      ${items.map(i => `<div class="row">${av(i.kind === 'Loan' ? 'Lending' : 'Invest:Emergency')}<div class="grow"><div>${esc(i.name || i.kind)}</div>
        <div class="mute">${esc(i.kind)}${i.maturity ? ` · matures ${day(i.maturity, { day: 'numeric', month: 'short', year: 'numeric' })}` : ''} · <a href="#" data-editi="${esc(i.id)}">edit</a> · <a href="#" data-deli="${esc(i.id)}">remove</a></div></div>
        <div class="amt n${i.kind === 'Loan' ? ' neg' : ''}">${inr(itemValue(i))}</div></div>`).join('') || '<p class="mute">FDs, PPF, EPF, NPS, gold, property, or a loan you owe: they count in your net worth.</p>'}
      <details style="margin-top:8px"><summary class="mute">Add one</summary>${itemForm()}</details></section>
    <details class="card"><summary>Import a CAS (PDF)</summary><form data-form="cas">
      <p class="mute" style="margin-top:8px">CDSL: cdslindia.com → CAS, or the monthly email. Each holding is checked against what is here: Kite and hand-added ones are not added twice.</p>
      <label>File<input name="file" type="file" accept=".pdf,application/pdf" required></label><button class="btn">Import</button></form></details>`;
  },

  settings() {
    const s = S.doc.settings, L = list(), un = Object.entries(S.doc.unparsed || {}).filter(([, u]) => !u.deleted);
    const docs = Object.entries(S.doc.docs || {}).filter(([, d]) => !d.deleted).sort(([, a], [, b]) => b.at - a.at);
    const r = summary(L, s, shownDay), sip = sipCheck(L, s, shownDay, S.doc.anchors);
    const banks = bankChoices(L, s);
    const learned = Object.entries(S.doc.learned || {}).filter(([, v]) => !v.deleted).sort(([a], [b]) => a.localeCompare(b));
    const perm = typeof Notification === 'undefined' ? 'unsupported' : Notification.permission;
    const num = (k, l, extra = '') => `<label>${l}<input name="${k}" type="number" value="${esc(s[k])}" step="any" min="0" inputmode="decimal"${extra}></label>`;
    const txt = (k, l, ph = '') => `<label>${l}<input name="${k}" value="${esc(s[k])}" placeholder="${ph}" autocapitalize="off" autocorrect="off" spellcheck="false"></label>`;
    const bank = (k, l) => bankSelect(k, l, banks, s[k]);
    const save = `<button class="btn" style="width:100%">Save</button>`;
    // one row = summary (title, current value) + its own editor; name="set" keeps one open at a time
    const row = (icn, title, value, body, warn = false) => `<details class="set" name="set"><summary>${ic(icn)}<span class="st">${title}</span>
      <span class="sv${warn ? ' warn' : ''}">${value}</span>${ic('chev-r')}</summary><div class="sb">${body}</div></details>`;
    const group = (title, rows, foot = '') => `<h2 class="gh">${title}</h2><section class="card list">${rows}</section>${foot ? `<p class="mute gf">${foot}</p>` : ''}`;
    return group('You', row('users', 'Your name', s.selfMatch ? esc(s.selfMatch) : 'Not set', `<form data-form="settings">${txt('selfMatch', 'First name as banks print it', 'e.g. john')}
        <p class="mute hint">Payments to or from this name are self-transfers: never spending, never income.</p>${save}</form>`, !s.selfMatch)
      + row('sliders', 'Guided setup', 'Run again', `<p class="mute">Walks through your income, budget rule and SIP again. Your data stays as it is.</p><button class="btn" data-act="obrestart" style="width:100%">Start guided setup</button>`))
    + group('Budget', row('wallet', 'Spending', `${s.spendPct}% of ${lc(incomeName())}`, `<form data-form="settings"><div class="grid">${num('spendPct', `Spend % of ${lc(incomeName())}`, ' max="100"')}${num('contractSpendPct', `Spend % of ${lc(sideName())}`, ' max="100"')}${num('graceDays', 'Late stipend grace (days)', ' max="15"')}</div>
        <p class="mute hint">The ${lc(incomeName())} you received last month sets this month's budget. If it arrives in the first grace days of a month, it counts for that month.</p>${save}</form>`)
      + row('bank', 'Income', `${esc(incomeName())}${s.stipendBank ? ` → ${esc(s.stipendBank)}` : ''}`, `<form data-form="settings"><div class="grid">${txt('incomeName', 'Main income is called', 'Salary')}${bank('stipendBank', 'Paid into')}${txt('sideIncomeName', 'Side income is called', 'Freelance')}${bank('contractBank', 'Paid into')}</div>
        <details><summary class="mute">Match by sender name instead</summary>${txt('stipendMatch', `${incomeName()} sender contains`, 'e.g. employer name')}${txt('contractMatch', `${sideName()} sender contains`, 'e.g. client name')}</details>
        <p class="mute hint">NEFT / IMPS credits into these banks count as income. UPI from friends, refunds, dividends and interest don't.</p>${save}</form>`)
      + row('sprout', 'Investing', `${inr(s.mfFixed)} MF · ${s.stocksPct}% stocks`, `<form data-form="settings"><div class="grid">${num('mfFixed', 'Mutual funds ₹ / month')}${num('stocksPct', 'Stocks % of the rest', ' max="100"')}</div>
        <p class="mute hint">The rest of the pool goes to your emergency fund.</p>${save}</form>`),
      `This month: ${inr(r.budget)} to spend · ${inr(r.pool)} to invest${r.stipend ? '' : ` (no ${lc(incomeName())} received last month yet)`}.`)
    + group('SIP reminder', row('cal', 'SIP', `${inr(s.sipAmount)} on day ${s.sipDay} · ${esc(s.sipBank)}`, `<form data-form="settings"><div class="grid">${num('sipAmount', 'SIP amount ₹')}${num('sipDay', 'Debit day of month', ' min="1" max="31"')}${bank('sipBank', 'Debited from')}${num('sipBuffer', 'Keep extra ₹')}</div>
        <p class="mute hint">The day before, you get a notification if that account can't cover the SIP plus the extra.</p>${save}</form>`),
      sip ? `Next SIP ${day(sip.due)}: ${sip.paid ? 'paid' : sip.bal == null ? `set your ${esc(s.sipBank)} balance on Today to check it` : sip.short ? `${esc(s.sipBank)} is short by ${inr(sip.short)}` : `${esc(s.sipBank)} covers it`}.` : '')
    + group('Payees', row('tag', 'Known payees', `${learned.length}`, learned.length ? `<div class="plist">${learned.map(([k, v]) => `<div class="row"><div class="grow"><div>${esc(k)}</div>
        <div class="mute">${v.friend ? 'Friend: asked per payment' : esc(nice(v.cat))}</div></div><button class="link" data-forget="${esc(k)}">Forget</button></div>`).join('')}</div>
        <p class="mute hint">Forget a payee to be asked about it again.</p>` : '<p class="mute">None yet. Sort a few payments and they appear here.</p>')
      + row('list', 'Your extra rules', `${ownRules(s).split('\n').filter(l => l.includes('=>')).length}`, `<form data-form="settings"><label>One per line: words =&gt; Category
        <textarea name="rules" spellcheck="false" autocapitalize="off" placeholder="campus canteen|mess => Food">${esc(ownRules(s))}</textarea></label>
        <p class="mute hint">Checked before the built-in Indian merchant list. Categories: ${CATS.filter(c => !c.startsWith('Income')).map(nice).join(', ')}.</p>${save}</form>`))
    + group('Notifications', row('bulb', 'This device', { granted: 'On', denied: 'Blocked', default: 'Off', unsupported: 'Home Screen app only' }[perm],
        `<p class="mute">Payments that need a category, the SIP top-up reminder, and the day before a bill, card payment or deposit is due.</p>
        ${perm === 'denied' ? '<p class="mute hint">Blocked: allow them in iPhone Settings → Notifications → Hisaabdaar.</p>' : ''}
        <div style="display:flex;gap:8px"><button class="btn" data-act="push" style="flex:1">${perm === 'granted' ? 'Re-register' : 'Turn on'}</button><button class="btn ghost" data-act="pushtest" style="flex:1">Send a test</button></div>`, perm !== 'granted'))
    + group('Bank SMS', row('phone', 'iPhone Shortcut', 'Setup', `<ol class="steps"><li>Shortcuts → Automation → <b>+</b> → Message. Message Contains <code>debited</code>, Run Immediately.</li>
        <li>Action <b>Get Contents of URL</b>: Method POST, this URL: <button class="link" data-act="copyurl">Copy URL</button></li>
        <li>Header <code>Authorization</code> = <code>Bearer </code> + your token: <button class="link" data-act="token">Copy token</button></li>
        <li>Request Body JSON: <code>text</code> = Shortcut Input → Content, <code>from</code> = Sender.</li>
        <li>Repeat with <code>credited</code>, and with <code>due</code> for credit card bills. Turn off "Notify When Run".</li></ol>
        <p class="mute hint">Think someone else has your token? <button class="link" data-act="newtoken">Replace it</button>. The old one stops working at once; paste the new one into both automations.</p>`)
      + (un.length ? row('alert', 'Unrecognised messages', `${un.length}`, un.map(([k, u]) => `<div class="row"><div class="grow" style="white-space:normal"><div class="mute">${esc(u.from)}</div>
        <div class="raw">${esc(u.text)}</div></div><button class="link" data-dun="${esc(k)}">Dismiss</button></div>`).join('') + '<p class="mute hint">Send these to me to teach the app the format.</p>', true) : ''))
    + group('Mailbox', row('clip', 'Gmail', 'Setup', `<ol class="steps"><li>On a computer, open <b>script.google.com</b> → New project → replace the code with this script: <button class="link" data-act="gmailscript">Copy script</button></li>
        <li>Save, pick <code>setup</code> next to Run, and allow access once.</li></ol>
        <p class="mute hint">Four times a day it looks for mail from banks, card issuers, CDSL, NSDL, CAMS and KFintech (and anything you label <code>Hisaabdaar</code>):
        statements and CAS PDFs come here, alerts are read like SMS. It takes only mail that Gmail confirms (DMARC) really comes from those
        domains, so a look-alike sender is ignored; label such mail yourself if it's genuine. The first run looks back 30 days. The script runs in your own Google account
        and holds your SMS token, which can only add messages. Replacing the token means pasting the script again.</p>`)
      + row('lock', 'Statement passwords', `${pdfPasswords(true).length || 'None'}`, `<form data-form="settings"><label>One per line
        <textarea name="pdfPasswords" spellcheck="false" autocapitalize="off" autocomplete="off" placeholder="ABCDE1234F">${esc(s.pdfPasswords || '')}</textarea></label>
        <p class="mute hint">Emailed statements are locked. A CAS: your PAN in capitals. Bank and card statements: the email says which: often your full account number or customer ID, or part of your name with your date of birth (type the finished password, e.g. <code>JOHN0101</code>). Each one is tried on every statement. Kept encrypted like the rest.</p>${save}</form>`)
      + row('file', 'Documents', `${docs.length}`, docs.length ? `<div class="plist">${docs.slice(0, 30).map(([k, d]) => `<div class="row"><div class="grow" style="white-space:normal"><div>${esc(d.name)}</div>
        <div class="mute">${esc(String(d.from).replace(/<.*$/, '').trim())} · ${day(localDate(d.at), { day: 'numeric', month: 'short' })} · ${d.status === 'cas' ? `CAS, ${d.report.length} holdings checked · <a href="#" data-docr="${esc(k)}">see</a>`
          : d.status === 'locked' ? '<span style="color:var(--warn)">locked: add its password above</span>' : esc(d.why || 'not read')}</div></div></div>`).join('')}</div>
        <p class="mute hint">CAS statements are read and checked against your holdings. Other statements are listed; reading them comes later.</p>` : '<p class="mute">Nothing yet. Set up Gmail above.</p>', docs.some(([, d]) => d.status === 'locked')))
    + group('Data & security', row('swap', 'Sync', S.lastSync ? `Synced ${S.lastSync}` : 'Not yet', `<button class="btn" data-act="sync" style="width:100%">Sync now</button>`)
      + row('file', 'Encrypted backup', 'Download', `<p class="mute">A file only your passphrase can open. Keep it somewhere safe.</p><button class="btn" data-act="backup" style="width:100%">Download backup</button>`)
      + row('list', 'Export transactions', 'CSV', `<p class="mute">Every transaction as a spreadsheet file, for your own records. The file is not encrypted: keep it private.</p><button class="btn" data-act="csv" style="width:100%">Download CSV</button>`)
      + row('lock', 'Auto-lock', S.lockMins === 0 ? 'Never' : 'After ' + LOCK_CHOICES.find(([m]) => m === (S.lockMins ?? 5))[1], `<p class="mute">Locks after this long without a tap, and when you come back after that long. Locked, this device holds only encrypted data.</p>
        <div class="filters" style="margin:10px 0;flex-wrap:wrap">${LOCK_CHOICES.map(([m, l]) => `<button data-act="lockmins" data-mins="${m}" aria-pressed="${(S.lockMins ?? 5) === m}">${l}</button>`).join('')}</div>
        <button class="btn" data-act="lock" style="width:100%">Lock now</button>`)
      + row('shield', bioName(), S.bio?.wrapped ? 'On' : 'Off', !globalThis.PublicKeyCredential ? '<p class="mute">Not available in this browser.</p>'
        : S.bio?.wrapped ? `<p class="mute">Unlock with ${bioName()} instead of your passphrase on this device. Your key stays encrypted until ${bioName()} succeeds.</p><button class="btn" data-act="biooff" style="width:100%">Turn off</button>`
        : `<p class="mute">Unlock this device with ${bioName()} instead of typing your passphrase. Your passphrase still works.${S.bits ? '' : ' Needs one passphrase unlock first: tap Lock now above, then unlock with your passphrase.'}</p>
          <button class="btn" data-act="bio" style="width:100%">${S.bio ? 'Finish' : 'Turn on'}</button>`)
      + row('file', 'Recovery phrase', s.recoveryAt ? 'On' : 'Not set', `<p class="mute">14 words that let you set a new passphrase if you forget yours. Write them on paper and keep it safe:
        anyone who has them can open your data. A new phrase replaces the old one.${S.bits ? '' : ' Needs one passphrase unlock first: tap Lock now above, then unlock with your passphrase.'}</p>
        <button class="btn" data-act="phrase" style="width:100%">${s.recoveryAt ? 'Make a new phrase' : 'Create recovery phrase'}</button>`, !s.recoveryAt)
      + row('x', 'Forget this device', '', `<p class="mute">Removes everything from this device, ${bioName()} unlock included. Your data stays synced; you'll need your passphrase here again.</p>
        <button class="btn" data-act="forget" style="width:100%;background:var(--bad)">Forget this device</button>`),
      'Without your passphrase or your recovery phrase, nobody, including me, can recover the data.')
    + '<div style="height:24px"></div>';
  },
};

function render() {
  if (!S.doc) return;
  if (!S.doc.settings.onboarded) { $('nav').hidden = true; $('#fab').hidden = true; app.innerHTML = onboarding(); return; }
  const [hue, g1, g2] = GRADIENTS[doy(shownDay) % GRADIENTS.length], root = document.documentElement.style;
  root.setProperty('--h', hue); root.setProperty('--g1', g1); root.setProperty('--g2', g2);
  $('nav').hidden = false;
  for (const b of document.querySelectorAll('nav button')) b.dataset.tab === S.tab ? b.setAttribute('aria-current', 'page') : b.removeAttribute('aria-current');
  $('nav').style.setProperty('--i', Object.keys(views).indexOf(S.tab)); // slides the glass lens
  $('#fab').hidden = S.tab !== 'txns'; // add button lives on Activity, always in thumb reach
  app.innerHTML = views[S.tab]();
  // grow bars / ring from zero on the next frame so they animate in
  requestAnimationFrame(() => requestAnimationFrame(() => { for (const el of app.querySelectorAll('[data-s]')) el.style.cssText += el.dataset.s; }));
}
const safeRender = () => !document.activeElement?.closest('form') && render(); // never clobber a half-typed form

// Re-render when the date changes (app left open overnight or resumed from background).
function checkDay() {
  const d = localDate();
  if (d === shownDay) return;
  if (S.month === shownDay.slice(0, 7)) S.month = d.slice(0, 7);
  shownDay = d;
  safeRender();
}

async function loadPrices() {
  const isin = c => /^IN[EF][A-Z0-9]{9}$/.test(c); // a CAS line whose code wasn't found, or a Kite fund
  const hs = Object.values(S.doc.holdings).filter(h => !h.deleted && !S.prices[h.type + h.code] && (h.type !== 'mf' || /^\d+$/.test(h.code) || isin(h.code)));
  await Promise.all(hs.map(async h => {
    try {
      const r = await api(`/quote?${isin(h.code) ? 'isin' : h.type === 'mf' ? 'mf' : 's'}=${encodeURIComponent(h.code)}`);
      if (r.ok) { const j = await r.json(); S.prices[h.type + h.code] = j.price; if (j.name) S.names[h.type + h.code] = j.name; }
    } catch {}
  }));
  if (hs.length && S.tab === 'invest') safeRender();
}

// ---- events (one delegated listener each) ----
document.addEventListener('click', async e => {
  const pick = e.target.closest('[data-pick]');
  const sheetId = () => (S.sheet?.mode === 'sort' ? S.sheet.ids[0] : S.sheet?.id);
  if (pick) return pickCat(sheetId(), pick.dataset.pick);
  const who = e.target.closest('[data-who]');
  if (who) return setWho(sheetId(), who.dataset.who);
  const add = e.target.closest('[data-add]');
  if (add) { S.sheet.form = add.dataset.add || null; return renderSheet(); }
  const el = e.target.closest('[data-tab],[data-act],[data-del],[data-delh],[data-dun],[data-open],[data-filter],[data-forget],[data-day],[data-income],[data-pass],[data-edith],[data-tagq],[data-editi],[data-deli],[data-notrec],[data-docr]');
  if (e.target.closest('.sheet') && !el?.closest('.sheet')) return; // inside the sheet: only its own buttons act, never the backdrop's close
  if (!el) return;
  e.preventDefault();
  const d = el.dataset, now = Date.now();
  if (d.tab) { S.tab = d.tab; render(); scrollTo(0, 0); if (d.tab === 'invest') loadPrices(); }
  else if (d.del) { closeSheet(); change(doc => Object.assign(doc.txns[d.del], { deleted: true, updatedAt: now })); }
  else if (d.open) openDetail(d.open);
  else if (d.day) { S.selDay = d.day; render(); }
  else if (d.income === 'yes') saveSettings({ stipendMatch: d.key, ...(d.bank && d.bank !== 'cash' ? { stipendBank: d.bank } : {}) });
  else if (d.act === 'passview') { S.sheet = { mode: 'pass', id: d.id }; renderSheet(); }
  else if (d.pass === 'yes') {
    if (S.sheet?.mode === 'pass') closeSheet();
    const p = passThroughs(list(), S.doc.settings.notPass || []).find(x => x.out.id === d.id);
    if (p) { change(doc => [p.out, ...p.ins].forEach(t => Object.assign(doc.txns[t.id], { cat: 'Pass-through', updatedAt: now }))); status(`Pass-through: ${inr2(p.out.amt)} is no longer spending`); }
  }
  else if (d.pass === 'no') (S.sheet?.mode === 'pass' && closeSheet(), saveSettings({ notPass: [...(S.doc.settings.notPass || []), d.id] }));
  else if (d.income === 'no') saveSettings({ notIncome: [...(S.doc.settings.notIncome || []), d.key] });
  else if (d.act === 'obback') { S.ob = Math.max(0, (S.ob ?? 0) - 1); render(); }
  else if (d.act === 'obskip') { saveSettings({ onboarded: true }); S.ob = 0; render(); }
  else if (d.act === 'obrestart') { S.ob = 0; saveSettings({ onboarded: false }); }
  else if (d.filter) { S.filter = d.filter; render(); }
  else if (d.edith) {
    const h = S.doc.holdings[d.edith], p = S.prices[h.type + h.code] ?? h.lastPrice;
    S.sheet = { mode: 'html', html: `<p class="q" style="margin-top:0">Edit ${esc(h.name || S.names[h.type + h.code] || h.code)}</p>
      <form data-form="holding"><input type="hidden" name="id" value="${esc(h.id)}"><input type="hidden" name="type" value="${esc(h.type)}"><div class="grid">
      <label>Code<input name="code" value="${esc(h.code)}" required></label>
      <label>Units<input name="qty" type="number" step="any" min="0" value="${+h.qty}" required></label>
      <label>Total invested ₹<input name="invested" type="number" step="any" min="0" inputmode="decimal" value="${Math.round(costOf(h, p) * 100) / 100}" required></label></div>
      <button class="btn" style="width:100%">Save</button></form>` };
    renderSheet();
  }
  else if (d.docr) { const x = S.doc.docs[d.docr]; S.sheet = { mode: 'html', html: casReport(x.cas, x.report) }; renderSheet(); }
  else if (d.editi) { S.sheet = { mode: 'html', html: `<p class="q" style="margin-top:0">Edit ${esc(S.doc.items[d.editi].name || S.doc.items[d.editi].kind)}</p>${itemForm(S.doc.items[d.editi])}` }; renderSheet(); }
  else if (d.deli) change(doc => Object.assign(doc.items[d.deli], { deleted: true, updatedAt: now }));
  else if (d.notrec) { saveSettings({ notRecurring: [...(S.doc.settings.notRecurring || []), d.notrec] }); status("Got it: that's not a bill"); }
  else if (d.delh) change(doc => Object.assign(doc.holdings[d.delh], { deleted: true, updatedAt: now }));
  else if (d.dun) change(doc => Object.assign(doc.unparsed[d.dun], { deleted: true, updatedAt: now }));
  else if (d.act === 'newtoken') {
    if (!(Date.now() - (S.armToken || 0) < 8000)) { S.armToken = Date.now(); return status('Tap Replace again to confirm. Your Shortcut stops working until you paste the new token.'); }
    S.armToken = 0;
    const token = C.randB64(24);
    const r = await api('/inbox/token', { method: 'PUT', body: JSON.stringify({ inboxHash: await C.sha256(token) }) }).catch(e => ({ ok: false, e }));
    if (!r.ok) return status('Could not replace the token: ' + (r.e?.message || r.status));
    change(doc => (doc.inbox = { ...doc.inbox, token, updatedAt: Date.now() }));
    await navigator.clipboard.writeText(token).catch(() => {});
    status('New token copied. Paste it into both Shortcut automations.');
  }
  else if (d.act === 'gmailscript') { await navigator.clipboard.writeText(gmailScript()); status('Script copied'); }
  else if (d.act === 'token') { await navigator.clipboard.writeText(S.doc.inbox.token); status('Inbox token copied'); }
  else if (d.act === 'sync') sync();
  else if (d.act === 'sheetclose') closeSheet();
  else if (d.act === 'noticeclose') { clearTimeout(notice.t); $('#notice').innerHTML = ''; }
  else if (d.act === 'sheetskip') { S.sheet.ids.shift(); S.sheet.whatFor = null; renderSheet(); }
  else if (d.act === 'add') openAdd();
  else if (d.act === 'kite') {
    const r = await fetch('/api/kite/start', { method: 'POST', headers: { authorization: 'Bearer ' + S.authToken } }).catch(() => null);
    const j = await r?.json().catch(() => ({}));
    if (!r?.ok) return status(j?.error || 'Could not reach your server');
    await kv.set('kiteWaiting', Date.now());
    location.href = j.url;
  }
  else if (d.tagq) { S.q = d.tagq; render(); scrollTo(0, 0); }
  else if (d.act === 'clearsearch') { S.q = ''; document.activeElement?.blur(); render(); } // back to the month view
  else if (d.forget) change(doc => (doc.learned[d.forget] = { deleted: true, updatedAt: now }));
  else if (d.act === 'copyurl') { await navigator.clipboard.writeText(location.origin + '/api/inbox'); status('URL copied'); }
  else if (d.act === 'allfriends') { S.allFriends = !S.allFriends; render(); }
  else if (d.act === 'mprev' || d.act === 'mnext') { S.month = addDays(S.month + '-15', d.act === 'mprev' ? -30 : 30).slice(0, 7); render(); }
  else if (d.act === 'sort') openSort();
  else if (d.act === 'push') enablePush().catch(err => status(err.message));
  else if (d.act === 'pushtest') api('/push/test', { method: 'POST' }).then(r => r.json()).then(r => status(r.sent.length ? 'Test sent' : 'No device has notifications on yet')).catch(err => status(err.message));
  else if (d.act === 'lock') lock();
  else if (d.act === 'forget') { await kv.clear(); location.reload(); }
  else if (d.act === 'lockmins') { S.lockMins = +d.mins; await kv.set('lockMins', S.lockMins); render(); }
  else if (d.act === 'bio') bioSetup().catch(err => status(err.name === 'NotAllowedError' ? 'Cancelled' : err.message));
  else if (d.act === 'biooff') { await kv.set('bio', (S.bio = null)); render(); status('Turned off. You can also delete the "Hisaabdaar" passkey in the Passwords app.'); }
  else if (d.act === 'phrase') makePhrase().catch(err => status(err.message));
  else if (d.act === 'phrasetxt' && S.sheet?.words) download('hisaabdaar-recovery-phrase.txt', phraseFile(S.sheet.words), 'text/plain');
  else if (d.act === 'recoverform') { app.innerHTML = recoverForm(); status(''); }
  else if (d.act === 'relock') location.reload();
  else if (d.act === 'biounlock') bioUnlock().catch(err => status(err.name === 'NotAllowedError' ? 'Cancelled. Use your passphrase.' : err.message));
  else if (d.act === 'backup') {
    const { salt } = await (await fetch('/api/salt')).json();
    download(`finance-backup-${shownDay}.json`, JSON.stringify({ salt, blob: await C.encrypt(S.encKey, S.doc) }), 'application/json');
  }
  else if (d.act === 'csv') {
    // a text cell starting with = + - @ would run as a formula in a spreadsheet (payee names come from SMS anyone can send)
    const q = v => `"${String(v ?? '').replace(/^[=+\-@\t\r]/, "'$&").replace(/"/g, '""')}"`;
    const rows = list().map(t => [t.date, q(label(t.acct)), t.dir === 'dr' ? 'Debit' : 'Credit', t.amt.toFixed(2), q(t.desc), q(nice(t.c)), q(t.note), q(t.raw)].join(','));
    download(`hisaabdaar-${shownDay}.csv`, ['Date,Account,Type,Amount,Payee,Category,Note,Bank text', ...rows].join('\r\n'), 'text/csv');
  }
});

document.addEventListener('input', e => {
  if (e.target.dataset?.search === undefined) return;
  S.q = e.target.value.trim();
  $('#results').innerHTML = S.q ? searchResults(list()) : views.txns().split('<div id="results">')[1].replace(/<\/div><div style="height:72px"><\/div>$/, '');
});

document.addEventListener('change', e => {
  const el = e.target;
  if (el.dataset.remember !== undefined && S.sheet) { S.sheet.remember = el.checked; return; }
  if (el.id === 'month') { S.month = el.value || S.month; render(); }
  else if (el.dataset.cat) setCat(el.dataset.cat, el.value);
  else if (el.dataset.note && S.doc.txns[el.dataset.note]) change(doc => Object.assign(doc.txns[el.dataset.note], { note: el.value.trim().slice(0, 300), updatedAt: Date.now() }));
});

document.addEventListener('submit', async e => {
  e.preventDefault();
  const form = e.target, v = Object.fromEntries(new FormData(form)), now = Date.now();
  try {
    if (form.dataset.form === 'unlock') return await unlock(v.pass, v.confirm, v.code);
    if (form.dataset.form === 'recover') return await recover(v.phrase, v.pass, v.confirm);
    if (form.dataset.form === 'search') return document.activeElement?.blur(); // "Search" on the keyboard just closes it
    form.querySelector(':focus')?.blur(); // let change() re-render
    if (form.dataset.form === 'add') {
      const id = 'm:' + C.randB64(9);
      change(doc => (doc.txns[id] = { id, date: v.date, amt: +v.amt, dir: v.dir, acct: v.acct.trim() || 'cash', desc: v.desc, cat: v.cat || undefined, src: 'manual', at: now, updatedAt: now }));
      status('Added');
      closeSheet();
    }
    if (form.dataset.form === 'import') {
      const bytes = new Uint8Array(await v.file.arrayBuffer()), known = [...new Set(list().map(t => t.acct))];
      const isXls = bytes[0] === 0xd0 && bytes[1] === 0xcf; // binary .xls (ICICI): reader loaded only when needed
      const parsed = isXls ? parseRows((await import('./xls.js')).readXls(bytes), v.acct.trim())
        : parseStatementFile(new TextDecoder().decode(bytes), v.acct.trim());
      const rows = parsed.map(t => ({ ...t, acct: resolveAcct(t.acct, known) }));
      let n = 0;
      // first import: learn your name from the statement header, so self-transfers tag themselves
      const first = parsed.holder?.replace(/^(mr|ms|mrs|dr)\.?\s+/i, '').split(/\s+/)[0].toLowerCase();
      const learnName = first?.length >= 3 && !S.doc.settings.selfMatch;
      change(doc => {
        rows.forEach(t => { n += addTxn(doc.txns, t); });
        if (learnName) doc.settings = { ...doc.settings, selfMatch: first, updatedAt: now };
      });
      status(`Imported ${n} new of ${rows.length} rows${learnName ? ` · self-transfers recognised as "${first}"` : ''}`);
      closeSheet();
    }
    if (form.dataset.form === 'holding') {
      const id = v.id || 'h:' + C.randB64(9), qty = +v.qty, invested = +v.invested;
      if (!(qty > 0)) throw new Error('Enter the number of units');
      change(doc => (doc.holdings[id] = { id, type: v.type, code: v.code.trim().toUpperCase(), qty, invested, avg: invested / qty, updatedAt: now }));
      if (v.id) closeSheet();
      loadPrices();
    }
    if (form.dataset.form === 'cas') {
      status('Reading…');
      const cas = parseCas(await (await import('./pdf.js')).readPdf(new Uint8Array(await v.file.arrayBuffer()), pdfPasswords()));
      if (!cas.holdings.length) throw new Error('No holdings found. Is this a CDSL or NSDL CAS?');
      status('Matching…');
      const { holdings, report } = await importCas(cas);
      change(doc => (doc.holdings = holdings));
      S.prices = {}; loadPrices();
      S.sheet = { mode: 'html', html: casReport(cas, report) };
      renderSheet();
      status('');
    }
    if (form.dataset.form === 'sms') {
      const bill = parseCardBill(v.text, '');
      if (bill) {
        change(doc => ((doc.bills ??= {})[bill.acct] = { ...bill, updatedAt: now }));
        closeSheet();
        return status(`Card bill: ${inr2(bill.total)} due ${day(bill.due)}`);
      }
      const t = ownAccount(parseSms(v.text, ''), [...new Set(list().map(x => x.acct))]);
      if (!t) throw new Error("Couldn't read that as a bank transaction");
      change(doc => addTxn(doc.txns, t));
      status(`Added ${t.dir === 'cr' ? 'credit' : 'debit'} ${inr(t.amt)} · ${t.desc}`);
      closeSheet();
    }
    if (form.dataset.form === 'item') {
      const id = v.id || 'i:' + C.randB64(9), value = +v.value;
      if (!(value >= 0)) throw new Error('Enter its value in ₹');
      if (!ITEM_KINDS.includes(v.kind)) throw new Error('Pick a type');
      change(doc => ((doc.items ??= {})[id] = { id, kind: v.kind, name: v.name.trim().slice(0, 60), value, maturity: v.maturity || undefined, updatedAt: now }));
      if (v.id) closeSheet();
      status('Saved');
    }
    if (form.dataset.form === 'bal') {
      change(doc => ((doc.anchors ??= {})[v.acct] = { bal: +v.bal, at: now, updatedAt: now }));
      status('Balance set');
    }
    if (form.dataset.form === 'ob') {
      saveSettings(v, S.ob >= OB.length - 1 ? { onboarded: true } : {});
      S.ob = (S.ob ?? 0) + 1;
      if (S.doc.settings.onboarded) { S.ob = 0; S.tab = 'today'; }
      return render();
    }
    if (form.dataset.form === 'settings') saveSettings(v);
  } catch (err) { status(err.message); }
});

// Save some settings (a section's form, an onboarding step); everything is checked first, nothing saved if any check fails.
function saveSettings(v, extra = {}) {
  const now = Date.now(), s = { ...S.doc.settings, ...v, ...extra, updatedAt: now };
  for (const k of ['graceDays', 'sipDay', 'sipAmount', 'sipBuffer', 'spendPct', 'mfFixed', 'stocksPct', 'contractSpendPct']) s[k] = +s[k] || 0;
  for (const k of ['spendPct', 'stocksPct', 'contractSpendPct']) if (s[k] < 0 || s[k] > 100) throw new Error('Percentages must be between 0 and 100');
  if (s.sipAmount && (s.sipDay < 1 || s.sipDay > 31)) throw new Error('SIP day must be between 1 and 31');
  if (s.sipAmount && !s.sipBank) throw new Error('Pick the bank your SIP comes out of');
  for (const k of ['selfMatch', 'stipendMatch', 'contractMatch']) { s[k] = (s[k] || '').trim(); try { new RegExp(s[k], 'i'); } catch { throw new Error(`"${s[k]}" isn't a valid name pattern`); } }
  if (v.selfMatch !== undefined && s.selfMatch && s.selfMatch.length < 3) throw new Error('Use at least 3 letters of your name');
  for (const k of ['incomeName', 'sideIncomeName']) s[k] = (s[k] || '').trim() || DEFAULTS[k];
  change(doc => (doc.settings = s));
  status('Saved');
  if ('pdfPasswords' in v) retryLocked().catch(e => status(e.message));
}

// ---- unlock / first-run ----
async function unlock(pass, confirm, setupCode) {
  const t = await kv.get('tries');
  if (t?.until > Date.now()) throw new Error(tooMany(t.until));
  status('Deriving key…'); // PBKDF2 600k: ~0.5–1 s, only on unlock
  const local = await kv.get('vault'), knownSalt = local && (await kv.get('salt'));
  if (knownSalt) { // this device's encrypted copy: works offline, and a wrong passphrase fails to open it
    const wrap = await kv.get('passWrap'), kek = await C.pbkdf2(pass, knownSalt);
    const bits = wrap ? await (await C.lockKeys(kek, 'pass')).unwrap(wrap).catch(() => null) : kek;
    const k = bits && (await C.keysFromBits(bits)), doc = k && (await C.decrypt(k.encKey, local.blob).catch(() => null));
    if (doc) return enter(k, knownSalt, wrap, doc);
    // wrong, or a new passphrase was set on another device (it has a new salt): only the server can tell
    const now = navigator.onLine && (await fetch('/api/salt').then(r => r.json()).catch(() => null));
    if (!now?.salt || now.salt === knownSalt) throw await wrongTry();
  }
  const r = await fetch('/api/salt');
  if (r.status === 404) {
    if (pass.length < 12) throw new Error('Use at least 12 characters, e.g. four random words');
    if (pass !== confirm) throw new Error('Passphrases differ');
    const salt = C.randB64(16), keys = await C.newInboxKeys(), token = C.randB64(24);
    Object.assign(S, await C.deriveKeys(pass, salt));
    S.doc = { txns: {}, holdings: {}, unparsed: {}, settings: { ...DEFAULTS }, inbox: { priv: keys.priv, token } };
    await api('/init', { method: 'POST', body: JSON.stringify({ setupCode, salt, authHash: await C.sha256(S.authToken), inboxHash: await C.sha256(token), pubkey: keys.pub, blob: await C.encrypt(S.encKey, S.doc) }) });
    S.ver = 1;
    await kv.set('salt', salt);
    await finish();
    return makePhrase().catch(e => status(e.message)); // shown once, straight away
  }
  const { salt, wrapped } = await r.json(), kek = await C.pbkdf2(pass, salt);
  let bits = kek, wrap = null;
  if (wrapped) { // a passphrase set with the recovery phrase: the server gives the wrapped vault bits for the right one only
    const pk = await C.lockKeys(kek, 'pass'), u = await fetch('/api/unlock', { method: 'POST', body: JSON.stringify({ token: pk.token }) });
    if (u.status === 429) throw new Error(tooMany((await u.json()).until));
    if (!u.ok) throw await wrongTry();
    bits = await pk.unwrap((wrap = (await u.json()).wrap));
  }
  await enter(await C.keysFromBits(bits), salt, wrap);
}

// Unlocked with k (from the passphrase or the recovery phrase); doc when this device's copy is already open.
// Nothing is kept in S until the key has proved right, so a wrong guess never syncs with a wrong token.
async function enter(k, salt, wrap, doc) {
  const local = await kv.get('vault');
  if (local) {
    doc ??= await C.decrypt(k.encKey, local.blob).catch(() => null);
    if (!doc) throw await wrongTry();
    Object.assign(S, { ver: local.ver, dirty: local.dirty });
  } else {
    const r = await fetch('/api/vault', { headers: { authorization: 'Bearer ' + k.authToken } });
    if (r.status === 429) throw new Error(tooMany((await r.json()).until));
    if (r.status === 401) throw await wrongTry();
    if (!r.ok) throw new Error(`/vault ${r.status}`);
    const v = await r.json();
    doc = await C.decrypt(k.encKey, v.blob);
    S.ver = v.ver;
  }
  Object.assign(S, k, { doc });
  await kv.set('salt', salt); await kv.set('passWrap', wrap ?? null); await kv.set('tries', null);
  await finish();
}
async function finish() {
  S.doc.settings = withDefaults(S.doc.settings);
  await kv.set('keys', { encKey: S.encKey, authToken: S.authToken, noticeToken: S.noticeToken });
  lastSeen = Date.now(); await kv.set('active', lastSeen);
  sync();
  await saveLocal();
  status('');
  document.activeElement?.blur();
  render();
}

// Your mailbox: a Google Apps Script in your own Google account (your server can't receive mail without a paid domain)
// looks four times a day for mail from banks, card issuers and depositories, and anything you label "Hisaabdaar". PDFs
// (statements, CAS) go to /api/docs; alerts without one go to the SMS inbox. The first run looks back 30 days.
// ponytail: only an alert's first 600 characters are sent: alerts say it up front, and footers ("never share your OTP") read as noise.
const gmailScript = () => `// Hisaabdaar: sends bank, card and investment mail from this Gmail to your app. Run setup once.
const URL = '${location.origin}/api', TOKEN = '${S.doc.inbox.token}';
// Who sends you money mail. Add your bank's or card's domain if it's missing; or give any mail the label Hisaabdaar.
const SENDERS = ['hdfcbank.net', 'hdfcbank.com', 'icicibank.com', 'sc.com', 'sbi.co.in', 'sbicard.com', 'axisbank.com', 'kotak.com',
  'idfcfirstbank.com', 'yesbank.in', 'indusind.com', 'bankofbaroda.co.in', 'pnb.co.in', 'unionbankofindia.bank', 'aubank.in', 'federalbank.co.in',
  'getonecard.app', 'americanexpress.com', 'cdslstatement.com', 'cdslindia.com', 'nsdl.co.in', 'nsdl.com', 'camsonline.com', 'kfintech.com', 'mfcentral.com'];
// Runs check() every 6 hours. Running setup again replaces the schedule instead of adding a second one.
function setup() {
  for (const t of ScriptApp.getProjectTriggers()) if (t.getHandlerFunction() === 'check') ScriptApp.deleteTrigger(t);
  ScriptApp.newTrigger('check').timeBased().everyHours(6).create();
  check();
}
// Anyone can put "icicibank.com" in a display name or register a look-alike domain. Mail counts only when Gmail's own check
// (DMARC, in the first Authentication-Results header: Gmail adds it on top) passed for a domain in SENDERS, or you labelled it.
function trusted(m, labelled) {
  if (labelled) return true;
  const addr = (m.getFrom().match(/<([^<>]+)>\\s*$/) || [0, m.getFrom()])[1].trim().toLowerCase(), dom = addr.split('@').pop();
  if (!SENDERS.some(d => dom === d || dom.endsWith('.' + d))) return false;
  const raw = m.getRawContent(), head = raw.slice(0, Math.max(0, raw.search(/\\r?\\n\\r?\\n/))).replace(/\\r?\\n[ \\t]+/g, ' ');
  const auth = (head.match(/^Authentication-Results:[ \\t]*(.*)$/im) || [])[1] || '';
  return /^mx\\.google\\.com;/i.test(auth) && auth.split(';').some(p => /\\bdmarc=pass\\b/i.test(p) && p.trim().split(/\\s+/).indexOf('header.from=' + dom) >= 0);
}
function check() {
  const props = PropertiesService.getScriptProperties(), done = JSON.parse(props.getProperty('done') || '[]');
  const days = props.getProperty('caughtUp') ? 3 : 30, after = Date.now() - days * 864e5;
  for (const thread of GmailApp.search('newer_than:' + days + 'd (from:(' + SENDERS.join(' OR ') + ') OR label:Hisaabdaar)', 0, 100)) {
    const labelled = thread.getLabels().some(l => l.getName() === 'Hisaabdaar');
    for (const m of thread.getMessages()) {
      if (done.includes(m.getId()) || m.getDate().getTime() < after) continue;
      if (!trusted(m, labelled)) { done.push(m.getId()); continue; }
      const pdfs = m.getAttachments().filter(a => /pdf/i.test(a.getContentType()) || /\\.pdf$/i.test(a.getName()));
      for (const a of pdfs) if (a.getSize() < 1e6 && !send('/docs', { name: a.getName(), from: m.getFrom(), subject: m.getSubject(), pdf: Utilities.base64Encode(a.getBytes()) })) return;
      const text = m.getPlainBody().replace(/\\s+/g, ' ').trim().slice(0, 600);
      if (!pdfs.length && /debited|credited|spent|withdrawn|\\bdue\\b/i.test(text) && !send('/inbox', { text, from: m.getFrom() })) return;
      done.push(m.getId());
      props.setProperty('done', JSON.stringify(done.slice(-400)));
    }
  }
  props.setProperty('caughtUp', '1');
}
// false: the app has 10 documents waiting to be collected; open it, and the next run carries on.
function send(path, body) {
  const r = UrlFetchApp.fetch(URL + path, { method: 'post', contentType: 'application/json', muteHttpExceptions: true,
    headers: { Authorization: 'Bearer ' + TOKEN }, payload: JSON.stringify(body) }), code = r.getResponseCode();
  if (code === 429) return false;
  if (code !== 200 && code !== 400 && code !== 413) throw new Error('Hisaabdaar said ' + code + ': ' + r.getContentText());
  return true;
}
`;
const download = (name, text, type) => Object.assign(document.createElement('a'), { download: name, href: URL.createObjectURL(new Blob([text], { type })) }).click();

function notice(ok, title, msg, ms = 10000) {
  const box = $('#notice');
  box.innerHTML = `<div class="notice-wrap" data-act="noticeclose" role="status"><div class="notice ${ok ? 'ok' : 'bad'}">
    <div class="nicon">${ic(ok ? 'check' : 'alert')}</div><p class="ntitle">${esc(title)}</p><p>${esc(msg)}</p>
    <div class="nbar"><i style="animation-duration:${ms}ms"></i></div></div></div>`;
  haptic?.();
  clearTimeout(notice.t);
  notice.t = setTimeout(() => (box.innerHTML = ''), ms);
}

async function boot() {
  // back from Zerodha's login: show the result over the Invest screen, then tidy the address
  const back = new URLSearchParams(location.search);
  // only a sync started on this device in the last 15 minutes shows a result, so a crafted link can't show a fake message
  const started = back.has('kite') && Date.now() - ((await kv.get('kiteWaiting')) || 0) < 15 * 60e3, n = back.get('kite');
  if (started && /^\d{1,4}$/.test(n)) S.kiteNotice = [true, 'Holdings synced', `${n} holding${n === '1' ? '' : 's'} from Kite`];
  else if (started) { S.kiteNotice = [false, 'Kite sync failed', (back.get('msg') || 'Please try again.').slice(0, 200)]; await kv.set('kiteWaiting', null); }
  if (back.has('kite')) history.replaceState(null, '', location.pathname + location.hash);
  if (Object.hasOwn(views, location.hash.slice(1))) { S.tab = location.hash.slice(1); S.wantSort = S.tab === 'txns'; } // opened from a notification
  navigator.serviceWorker?.addEventListener('message', e => { // notification tapped while the app was already running
    if (!Object.hasOwn(views, String(e.data?.open))) return;
    S.tab = e.data.open; S.wantSort = S.tab === 'txns'; render(); sync();
  });
  navigator.serviceWorker?.register('sw.js');
  $('nav').innerHTML = [['today', 'sun', 'Today'], ['txns', 'list', 'Activity'], ['invest', 'chart', 'Invest'], ['settings', 'sliders', 'Settings']]
    .map(([t, i, l]) => `<button data-tab="${t}">${ic(i)}${l}</button>`).join('');
  $('#fab').innerHTML = ic('plus');
  const keys = await kv.get('keys').catch(() => null);
  S.bio = await kv.get('bio').catch(() => null); S.lockMins = await kv.get('lockMins').catch(() => undefined);
  if (keys?.encKey && Date.now() - ((await kv.get('active')) || 0) > lockMs()) { await kv.set('keys', { noticeToken: keys.noticeToken }); keys.encKey = null; }
  if (keys?.encKey) {
    Object.assign(S, keys);
    const local = await kv.get('vault');
    if (local) {
      S.doc = await C.decrypt(S.encKey, local.blob);
      S.doc.settings = withDefaults(S.doc.settings);
      Object.assign(S, { ver: local.ver, dirty: local.dirty });
      if (recheckUnparsed()) saveLocal();
      render();
      if (S.kiteNotice) { notice(...S.kiteNotice); S.kiteNotice = null; }
      return sync();
    }
  }
  const salt = (await kv.get('vault')) ? {} : await fetch('/api/salt').catch(() => ({})), first = salt.status === 404, needCode = first && (await salt.json().catch(() => ({}))).setup;
  const bio = !first && S.bio?.wrapped;
  app.innerHTML = `<div class="lock"><div class="badge">${ic(first ? 'sprout' : 'lock')}</div><div class="hello">${first ? 'Welcome' : greet()}
    <small class="mute">${day(shownDay, { weekday: 'long', day: 'numeric', month: 'long' })}</small></div>
    ${bio ? `<button class="btn" data-act="biounlock" style="width:100%;margin-bottom:12px">${ic('shield')} Unlock with ${bioName()}</button>` : ''}
    <form class="card" data-form="unlock">
    ${needCode ? '<label>Setup code <span style="font-weight:400">(printed by npm run setup)</span><input name="code" autocomplete="off" autocapitalize="off" required></label>' : ''}
    <label>Passphrase<input name="pass" type="password" autocomplete="${first ? 'new' : 'current'}-password" required${bio ? '' : ' autofocus'}></label>
    ${first ? '<label>Confirm<input name="confirm" type="password" autocomplete="new-password" required></label><p class="mute" style="margin-top:10px">Everything is encrypted on this device before upload. The passphrase cannot be reset, so write it down.</p>' : ''}
    <button class="btn" style="width:100%">${first ? 'Create my vault' : 'Unlock'}</button></form>
    ${first ? '' : '<button type="button" class="link" data-act="recoverform" style="width:100%;justify-content:center">Forgot your passphrase?</button>'}</div>`;
  const t = await kv.get('tries').catch(() => null);
  if (t?.until > Date.now()) status(tooMany(t.until));
}

addEventListener('online', sync);

// ---- haptics: Android has navigator.vibrate; iOS (18+) gives a light tap when a switch input toggles ----
const hapticLabel = document.querySelector('.haptic');
const haptic = () => { if (navigator.vibrate) return navigator.vibrate(12); hapticLabel?.click(); hapticLabel?.firstChild?.blur(); };

// ---- bottom sheet: drag down to close; the page behind never scrolls while it is open ----
let sy = null, sdy = 0;
const openSheet = () => document.querySelector('#sheet .sheet');
addEventListener('touchstart', e => {
  const s = openSheet();
  sy = s && e.target.closest?.('.sheet') && s.scrollTop <= 0 ? e.touches[0].clientY : null;
  sdy = 0;
}, { passive: true });
addEventListener('touchmove', e => {
  const s = openSheet();
  if (!s) return;
  if (!e.target.closest?.('.sheet')) return e.preventDefault(); // on the backdrop: nothing behind moves
  const scrollable = s.scrollHeight > s.clientHeight + 1;
  if (sy != null) sdy = e.touches[0].clientY - sy;
  if (sy != null && sdy > 0 && s.scrollTop <= 0) { // pulling down from the top: the sheet follows the finger
    e.preventDefault();
    s.style.transition = 'none';
    s.style.transform = `translateY(${sdy}px)`;
  } else if (!scrollable && !e.target.closest('textarea')) e.preventDefault(); // short sheet: don't let the swipe reach the page
}, { passive: false });
addEventListener('touchend', () => {
  const s = openSheet();
  if (!s || sy == null) return;
  sy = null;
  s.style.transition = 'transform .28s cubic-bezier(.2,.8,.2,1)';
  if (sdy > 110) { s.style.transform = 'translateY(100%)'; haptic(); setTimeout(closeSheet, 220); }
  else s.style.transform = '';
});

// ---- pull to refresh (native bounce is off for the app feel, so the gesture is ours) ----
const ptr = $('#ptr'), PULL = 72;
let y0 = null, pulled = 0, armed = false, refreshing = false;
const ptrSet = (y, rot) => { ptr.style.transform = `translateY(${y}px)`; ptr.firstChild.style.transform = rot == null ? '' : `rotate(${rot}deg)`; ptr.style.opacity = Math.min(1, y / 50); };
addEventListener('touchstart', e => {
  const blocked = refreshing || scrollY > 0 || $('#sheet').innerHTML || e.target.closest('textarea,select,input,.scrolly');
  y0 = blocked ? null : e.touches[0].clientY; pulled = 0; armed = false;
}, { passive: true });
addEventListener('touchmove', e => {
  if (y0 == null) return;
  pulled = Math.max(0, Math.min(PULL * 1.5, (e.touches[0].clientY - y0) * 0.55)); // resistance
  ptr.classList.add('drag'); ptrSet(pulled, pulled * 4);
  if ((pulled >= PULL) !== armed) { armed = pulled >= PULL; if (armed) haptic(); } // tick when it will refresh
}, { passive: true });
addEventListener('touchend', async () => {
  if (y0 == null) return;
  y0 = null; ptr.classList.remove('drag');
  if (!armed) return ptrSet(0);
  refreshing = true; ptr.classList.add('spin'); ptrSet(PULL);
  checkDay(); await sync(); safeRender(); haptic();
  ptr.classList.remove('spin'); ptrSet(0); refreshing = false;
});
// iOS ignores user-scalable=no for pinch; block the gesture so the UI never zooms (system Zoom in Accessibility still works).
for (const ev of ['gesturestart', 'gesturechange']) document.addEventListener(ev, e => e.preventDefault(), { passive: false });
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'hidden') return S.encKey && kv.set('active', lastSeen);
  if (!lockIfIdle()) { checkDay(); sync(); } // back after longer than the auto-lock time: lock instead
});
setInterval(() => { checkDay(); if (document.visibilityState === 'visible') sync(); }, 60_000);
boot().catch(e => status(e.message));

// For test/ui.test.mjs: drives the real handlers without a browser.
export const __test = { S, views, list, renderSheet, casReport, takeDoc, retryLocked, recheckUnparsed, notice, renderAll: () => render(), reset: () => (view = null) };
