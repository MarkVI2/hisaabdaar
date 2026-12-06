// User-flow tests: loads the real web/app.js against a tiny fake page and drives it through its own click / submit handlers.
// Each test = one thing a person does in the app. Fake data only.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

// ---- fake page -------------------------------------------------------------------------------------------------
const el = () => ({ innerHTML: '', textContent: '', hidden: true, style: { setProperty() {}, cssText: '' }, dataset: {}, firstChild: { style: {}, blur() {} },
  querySelectorAll: () => [], click() {}, classList: { add() {}, remove() {} } });
const nodes = {}, on = {}, idb = new Map();
globalThis.document = {
  querySelector: s => (nodes[s] ??= el()), querySelectorAll: () => [], documentElement: el(), visibilityState: 'hidden', activeElement: null,
  addEventListener: (type, fn) => (on[type] = fn), createElement: () => el(),
};
Object.assign(globalThis, {
  addEventListener() {}, setInterval() {}, requestAnimationFrame() {}, scrollTo() {}, scrollY: 0,
  location: { origin: 'https://finance.test', hash: '', reload() {} },
  fetch: async () => ({ ok: false, status: 503, json: async () => ({}), text: async () => '' }),
  indexedDB: { open() { const req = {}; queueMicrotask(() => { req.result = { createObjectStore() {}, transaction() {
    const tx = {}, os = { get: k => ({ result: idb.get(k) }), put: (v, k) => (idb.set(k, v), {}), clear: () => (idb.clear(), {}) };
    tx.objectStore = () => os; queueMicrotask(() => tx.oncomplete?.()); return tx; } }; req.onsuccess?.(); }); return req; } },
  FormData: class { constructor(f) { this.e = Object.entries(f.values); } [Symbol.iterator]() { return this.e[Symbol.iterator](); } },
});
Object.defineProperty(globalThis, 'navigator', { value: { onLine: false, clipboard: { writeText: async t => (clip = t) } }, configurable: true });
let clip = '';

const { __test: app } = await import('../web/app.js');
const { PROFILE: DEFAULTS } = await import('./profile.mjs');
const { DEFAULTS: NEW_USER } = await import('../web/budget.js');
const C = await import('../web/crypto.js');
const { S, views, list } = app;

// a tap on an element carrying data-* attributes; `inSheet` marks it as inside the bottom sheet
const camel = a => a.replace(/-(\w)/g, (_, c) => c.toUpperCase());
const tap = async (data, inSheet = false) => {
  const node = { dataset: data, closest(sel) {
    if (sel === '.sheet') return inSheet ? {} : null;
    const hit = [...sel.matchAll(/\[data-([\w-]+)\]/g)].some(([, a]) => camel(a) in data);
    return hit ? node : null;
  } };
  await on.click({ target: node, preventDefault() {} });
};
const submit = async (form, values) => on.submit({ preventDefault() {}, target: { dataset: { form }, values, querySelector: () => null, reset() {} } });
const sheet = () => nodes['#sheet'].innerHTML;
const text = h => h.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');
const has = (h, attr) => h.includes(attr);
const settle = () => new Promise(r => setTimeout(r, 20));

const tx = (id, date, amt, dir, desc, extra = {}) => [id, { id, date, amt, dir, acct: 'ICICI-321', desc, raw: '', src: 'sms', at: Date.parse(date), updatedAt: 1, ...extra }];
async function fresh(txns = [], settings = {}) {
  S.encKey = (await C.deriveKeys('test passphrase long', C.randB64(16))).encKey;
  S.doc = { settings: { ...DEFAULTS, ...settings }, holdings: {}, unparsed: {}, inbox: { token: 'tok' }, anchors: {}, learned: {}, txns: Object.fromEntries(txns) };
  S.sheet = null; S.filter = 'all'; S.tab = 'txns'; app.reset();
  S.month = new Date().toISOString().slice(0, 7);
}
const today = new Date().toISOString().slice(0, 10);

// ---- Activity ------------------------------------------------------------------------------------------------------
test('add cash: + → Cash → form → Add; the sheet closes and the payment is listed', async () => {
  await fresh();
  await tap({ act: 'add' });
  assert.ok(has(sheet(), 'data-add="cash"') && has(sheet(), 'data-add="sms"') && has(sheet(), 'data-add="import"'), 'three ways to add');
  await tap({ add: 'cash' }, true);
  assert.ok(has(sheet(), 'data-form="add"'));
  await tap({ add: '' }, true);
  assert.ok(has(sheet(), 'data-add="cash"'), 'Back returns to the menu');
  await tap({ add: 'cash' }, true);
  await submit('add', { amt: '45', dir: 'dr', desc: 'Auto', date: today, acct: 'cash', cat: 'Transport' });
  assert.equal(S.sheet, null, 'sheet closed');
  const t = list().find(x => x.desc === 'Auto');
  assert.deepEqual([t.amt, t.c, t.acct], [45, 'Transport', 'cash']);
  assert.ok(text(views.txns()).includes('Auto'));
});

test('paste SMS: a missed bank SMS becomes a transaction; junk is refused with a message', async () => {
  await fresh();
  await tap({ act: 'add' }); await tap({ add: 'sms' }, true);
  await submit('sms', { text: 'hello there' });
  assert.match(nodes['#status'].textContent, /Couldn't read/);
  assert.ok(S.sheet, 'sheet stays open on error');
  await submit('sms', { text: `ICICI Bank Acct XX321 debited for Rs 85.00 on ${today.slice(8)}-Dec-26; S R Mart credited. UPI:600000000901. Call 18002662 for dispute.` });
  assert.equal(S.sheet, null);
  assert.equal(list().find(t => t.desc === 'S R Mart').c, 'Groceries');
});

test('import: an SC CSV file is read, the account is detected, the sheet closes', async () => {
  await fresh();
  const csv = ["Supervalue Savings a/c,'99912344567,INR,\"1,000.00 CR\"", '', 'Account transactions shown:,01/11/2026 To 02/12/2026', '',
    '\tDate,Transaction,Currency,Deposit,Withdrawal,Running Balance',
    '\t\t30/11/2026,"NEFT|HDFCN20260000000000001 ACME AEROSPACE P",INR,"12,500.00","","12,500.00"'].join('\n');
  await tap({ act: 'add' }); await tap({ add: 'import' }, true);
  await submit('import', { acct: '', file: { arrayBuffer: async () => new TextEncoder().encode(csv).buffer } });
  assert.equal(S.sheet, null);
  assert.match(nodes['#status'].textContent, /Imported 1 new/);
  assert.equal(list()[0].acct, 'SC-4567');
});

test('sort: unknown person → "A friend" → what for (just this payment); a shop is learned for next time', async () => {
  await fresh([tx('a', today, 328, 'dr', 'Jane Doe S'), tx('b', today, 60, 'dr', 'Richard Roe'), tx('c', today, 90, 'dr', 'Richard Roe', { raw: 'x2' })]);
  await tap({ act: 'sort' });
  assert.match(text(sheet()), /3 to sort/);
  const first = S.sheet.ids[0], firstDesc = list().find(t => t.id === first).desc;
  const who = firstDesc === 'Jane Doe S' ? 'friend' : 'shop';
  assert.ok(has(sheet(), 'data-who="friend"') && has(sheet(), 'data-who="me"'), 'asks who first');
  // go through the queue: Jane is a friend (movie = Entertainment), Manoj is a shop (Food)
  for (let i = 0; i < 3 && S.sheet; i++) {
    const t = list().find(x => x.id === S.sheet.ids[0]);
    if (has(sheet(), 'data-who=')) await tap({ who: t.desc === 'Jane Doe S' ? 'friend' : 'shop' }, true);
    assert.ok(has(sheet(), 'data-pick='), 'then asks what for');
    await tap({ pick: t.desc === 'Jane Doe S' ? 'Entertainment' : 'Food' }, true);
  }
  assert.ok(who);
  const by = d => list().filter(t => t.desc === d).map(t => t.c);
  assert.deepEqual(by('Jane Doe S'), ['Entertainment']);
  assert.deepEqual(by('Richard Roe'), ['Food', 'Food'], 'one answer covered both payments to the shop');
  assert.equal(S.doc.learned['jane doe s'].friend, true);
  assert.equal(S.doc.learned['jane doe s'].cat, undefined, "a friend's category is never learned");
  assert.equal(S.sheet, null, 'queue finished');
});

test('sort: "Me (my account)" makes it a self-transfer; Skip moves on without answering', async () => {
  await fresh([tx('a', today, 500, 'dr', 'MR JOHN DOE'), tx('b', today, 70, 'dr', 'Someone')]);
  await tap({ act: 'sort' });
  const firstDesc = list().find(t => t.id === S.sheet.ids[0]).desc;
  await tap({ act: 'sheetskip' }, true);
  assert.equal(S.sheet.ids.length, 1);
  await tap({ who: 'me' }, true);
  assert.equal(S.sheet, null);
  const other = firstDesc === 'MR JOHN DOE' ? 'Someone' : 'MR JOHN DOE';
  assert.equal(list().find(t => t.desc === other).c, 'Transfer');
  assert.match(text(views.txns()), /Self-transfer/);
});

test('details: tap a row → change category → Done; manual entries can be deleted', async () => {
  await fresh([tx('a', today, 120, 'dr', 'Go Grab'), tx('m', today, 30, 'dr', 'Chai', { src: 'manual', acct: 'cash' })]);
  assert.ok(has(views.txns(), 'data-open="a"'), 'rows are tappable');
  await tap({ open: 'a' });
  assert.ok(has(sheet(), 'data-pick="Food" style') && has(sheet(), 'aria-pressed="true"'), 'current category highlighted');
  assert.ok(!has(sheet(), 'data-del='), 'bank transactions cannot be deleted');
  await tap({ pick: 'Groceries' }, true);
  assert.equal(S.sheet, null);
  assert.equal(list().find(t => t.id === 'a').c, 'Groceries');
  await tap({ open: 'm' });
  assert.ok(has(sheet(), 'data-del="m"'));
  await tap({ del: 'm' }, true);
  assert.equal(list().find(t => t.id === 'm'), undefined);
});

test('notes: typed in the details sheet, shown on the row, searchable; #words are tags with a running total', async () => {
  await fresh([tx('a', today, 1200, 'dr', 'IRCTC'), tx('b', today, 300, 'dr', 'Swiggy'), tx('c', today, 50, 'dr', 'Chai Point')]);
  await tap({ open: 'a' });
  assert.ok(has(sheet(), 'data-note="a"'), 'note field in the details sheet');
  for (const [id, note] of [['a', 'train to Goa #goa'], ['b', 'Dinner #Goa #friends']]) on.change({ target: { dataset: { note: id }, value: note } });
  assert.ok(text(views.txns()).includes('train to Goa'), 'note shown on the row');
  assert.ok(has(views.txns(), 'data-tagq="#goa"') && text(views.txns()).includes('#goa · ₹1,500'), 'tags card with totals (case-insensitive)');
  await tap({ tagq: '#goa' });
  assert.equal(S.q, '#goa');
  assert.match(text(views.txns()), /2 matches · net spending ₹1,500\.00/);
  await tap({ act: 'clearsearch' });
});

test('export: every transaction as CSV; a payee that looks like a formula is kept as text', async () => {
  await fresh([tx('a', today, 99.5, 'dr', '=HYPERLINK("x")', { note: 'say "hi"' }), tx('b', today, 2000, 'cr', 'ACME LTD')]);
  let blob;
  const orig = URL.createObjectURL;
  URL.createObjectURL = b => ((blob = b), 'blob:x');
  try { await tap({ act: 'csv' }); } finally { URL.createObjectURL = orig; }
  const csv = await blob.text();
  assert.equal(csv.split('\r\n')[0], 'Date,Account,Type,Amount,Payee,Category,Note,Bank text');
  assert.ok(csv.includes(`${today},"ICICI ••321",Debit,99.50,"'=HYPERLINK(""x"")"`), csv);
  assert.ok(csv.includes('"say ""hi"""'));
  assert.equal(csv.split('\r\n').length, 3);
});

test('net worth: an FD and a loan added on Invest count; an unpaid card bill (pasted SMS) is subtracted and shows on Today', async () => {
  await fresh([tx('a', today, 100, 'dr', 'Chai', { bal: 10000 })]);
  S.tab = 'invest';
  assert.ok(has(views.invest(), 'data-form="item"'));
  const soon = new Date(Date.now() + 10 * 864e5).toISOString().slice(0, 10);
  await submit('item', { kind: 'FD', name: 'SBI FD', value: '50000', maturity: soon });
  await submit('item', { kind: 'Loan', name: 'Laptop loan', value: '20000', maturity: '' });
  assert.match(text(views.invest()), /Net worth ₹40,000/);
  const fd = Object.values(S.doc.items).find(i => i.kind === 'FD');
  await tap({ editi: fd.id });
  assert.ok(has(sheet(), `name="id" value="${fd.id}"`) && has(sheet(), 'value="50000"'), 'edit opens with its values');
  await submit('item', { id: fd.id, kind: 'FD', name: 'SBI FD', value: '51000', maturity: soon });
  assert.equal(S.sheet, null);
  await submit('item', { kind: 'Gold', name: 'x', value: '-5', maturity: '' });
  assert.match(nodes['#status'].textContent, /Enter its value/);

  await tap({ act: 'add' }); await tap({ add: 'sms' }, true);
  await submit('sms', { text: `HDFC Bank Credit Card XX1234 statement: Total due Rs.5,000.00, Min due Rs.250.00, Due date ${soon.split('-').reverse().join('-')}.` });
  assert.match(nodes['#status'].textContent, /Card bill: ₹5,000\.00\/- due/);
  assert.equal(list().length, 1, 'a bill is not a payment');
  assert.match(text(views.invest()), /Net worth ₹36,000.*Card bills −₹5,000/);
  const t = text(views.today());
  assert.ok(t.includes('Coming up') && t.includes('HDFC card ••1234') && t.includes('minimum ₹250') && t.includes('SBI FD matures'), t);
  assert.ok(/₹5,000 left after 1 payment due by/.test(t), 'what the bank account has left after the card bill');
  await tap({ deli: Object.values(S.doc.items).find(i => i.kind === 'Loan').id });
  assert.match(text(views.invest()), /Net worth ₹56,000/);
});

test('coming up: a payment seen two months running is listed; "not a bill" stops it', async () => {
  const m = k => new Date(Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth() - k, 2)).toISOString().slice(0, 10);
  await fresh([tx('n1', m(2), 649, 'dr', 'NETFLIX'), tx('n2', m(1), 649, 'dr', 'NETFLIX')]);
  assert.ok(has(views.today(), 'data-notrec="netflix"'));
  await tap({ notrec: 'netflix' });
  assert.ok(!text(views.today()).includes('Coming up'));
});

test('mailbox: the copied Apps Script sends finance mail once: PDFs as documents, alerts as messages, nothing else', async () => {
  await fresh();
  await tap({ act: 'gmailscript' });
  assert.ok(clip.includes("const URL = 'https://finance.test/api', TOKEN = 'tok'"));
  const posts = [], props = {}, queries = [];
  let code = 200;
  const pdf = { getContentType: () => 'application/pdf', getName: () => 'CAS.pdf', getSize: () => 2000, getBytes: () => [37, 80, 68, 70] };
  // Gmail puts its own Authentication-Results on top; anything a sender wrote comes below it
  const gmailAuth = dom => `Authentication-Results: mx.google.com;\r\n       dkim=pass header.i=@${dom};\r\n       dmarc=pass (p=REJECT sp=REJECT dis=NONE) header.from=${dom}\r\n`;
  const mail = (id, ago, body, atts = [], from = 'Bank <alerts@hdfcbank.net>', head = gmailAuth('hdfcbank.net')) => ({ getId: () => id, getDate: () => new Date(Date.now() - ago),
    getPlainBody: () => body, getFrom: () => from, getSubject: () => 'Subject ' + id, getAttachments: () => atts, getRawContent: () => `Received: x\r\n${head}From: ${from}\r\n\r\n${body}` });
  const box = [mail('a', 60e3, 'Dear Customer,\n\n Rs.500.00 has been debited ' + 'x'.repeat(900)), mail('b', 120e3, 'Your CAS is attached', [pdf]),
    mail('c', 3e5, 'Get a pre-approved loan today!'), mail('old', 40 * 864e5, 'Rs 1 debited'),
    // spoofs: a bank's name or domain shown, but Gmail's DMARC check didn't pass for it
    mail('s1', 1e3, 'Rs 9,999 debited', [pdf], 'icicibank.com <alerts@evil.example>', gmailAuth('evil.example')),
    mail('s2', 1e3, 'Rs 9,999 debited', [pdf], 'HDFC <alerts@hdfcbank.net.evil.example>', gmailAuth('hdfcbank.net.evil.example')),
    mail('s3', 1e3, 'Rs 9,999 debited', [pdf], 'HDFC <alerts@hdfcbank.net>', 'Authentication-Results: mx.google.com; dmarc=fail (p=REJECT) header.from=hdfcbank.net\r\n'),
    mail('s4', 1e3, 'Rs 9,999 debited', [pdf], 'HDFC <alerts@hdfcbank.net>', 'Authentication-Results: mx.google.com; dmarc=none header.from=hdfcbank.net\r\n' + gmailAuth('hdfcbank.net')),
    mail('s5', 1e3, 'Rs 9,999 debited', [pdf], 'HDFC <alerts@hdfcbank.net>', 'X-Note: no authentication results\r\n')];
  const mine = [mail('L', 2e3, 'Rs 42 debited at my local bank', [], 'Co-op Bank <alerts@tinybank.example>', '')]; // you labelled it Hisaabdaar
  const fakes = {
    GmailApp: { search: q => (queries.push(q), [{ getMessages: () => box, getLabels: () => [] }, { getMessages: () => mine, getLabels: () => [{ getName: () => 'Hisaabdaar' }] }]) },
    PropertiesService: { getScriptProperties: () => ({ getProperty: k => props[k], setProperty: (k, v) => (props[k] = v) }) },
    UrlFetchApp: { fetch: (url, o) => { if (code === 200) posts.push([url, o.headers.Authorization, JSON.parse(o.payload)]); return { getResponseCode: () => code, getContentText: () => '' }; } },
    Utilities: { base64Encode: b => Buffer.from(b).toString('base64') },
    ScriptApp: { getProjectTriggers: () => triggers, deleteTrigger: t => triggers.splice(triggers.indexOf(t), 1),
      newTrigger: fn => ({ timeBased: () => ({ everyHours: h => ({ create: () => triggers.push({ getHandlerFunction: () => fn, hours: h }) }) }) }) },
  };
  const run = fn => new Function(...Object.keys(fakes), clip + `\n${fn}();`)(...Object.values(fakes));
  const triggers = [{ getHandlerFunction: () => 'check', minutes: 5 }, { getHandlerFunction: () => 'other' }]; // an older setup's schedule
  run('setup');
  assert.deepEqual(triggers.map(t => [t.getHandlerFunction(), t.hours ?? t.minutes]), [['other', undefined], ['check', 6]], 'every 6 hours, replacing the old schedule');
  assert.match(queries[0], /^newer_than:30d \(from:\(hdfcbank\.net OR .*cdslstatement\.com.* OR kfintech\.com.*\) OR label:Hisaabdaar\)$/, 'first run: the last 30 days');
  assert.deepEqual(posts.map(([u, a, b]) => [u, a, b.from]), [['https://finance.test/api/inbox', 'Bearer tok', 'Bank <alerts@hdfcbank.net>'], ['https://finance.test/api/docs', 'Bearer tok', 'Bank <alerts@hdfcbank.net>'],
    ['https://finance.test/api/inbox', 'Bearer tok', 'Co-op Bank <alerts@tinybank.example>']], 'an alert, a PDF and the mail you labelled; no marketing, nothing too old, no spoofed sender');
  posts.splice(2, 1);
  assert.ok(posts[0][2].text.startsWith('Dear Customer, Rs.500.00 has been debited') && posts[0][2].text.length === 600);
  assert.deepEqual(posts[1][2], { name: 'CAS.pdf', from: 'Bank <alerts@hdfcbank.net>', subject: 'Subject b', pdf: 'JVBERg==' });
  run('check');
  assert.equal(posts.length, 2, 'nothing sent twice');
  assert.match(queries[1], /^newer_than:3d /);
  box.push(mail('d', 1e3, 'Statement attached', [pdf]));
  code = 429; run('check'); // 10 documents already waiting: stop, and carry on next time
  code = 200; run('check');
  assert.deepEqual(posts.slice(2).map(p => p[2].subject), ['Subject d']);
  code = 401;
  box.push(mail('e', 1e3, 'Rs 99 debited'));
  assert.throws(() => run('check'), /Hisaabdaar said 401/, 'a replaced token shows as a failed run in Apps Script');
});

test('mailbox documents: a locked CAS waits encrypted on this device until its password is added, then is checked against holdings', async () => {
  await fresh();
  const pdf = readFileSync(new URL('fixtures/cas-aes-256.pdf', import.meta.url)).toString('base64');
  await app.takeDoc({ text: '', from: 'CDSL <ecas@cdslstatement.com>', at: Date.now(), doc: { name: 'CAS_Oct.pdf', subject: 'Your CAS', pdf } });
  const [id, d] = Object.entries(S.doc.docs)[0];
  assert.equal(d.status, 'locked');
  assert.ok(text(views.settings()).includes('CAS_Oct.pdf CDSL') && has(views.settings(), 'locked: add its password'));
  assert.ok(!JSON.stringify(idb.get('lockedDocs')).includes(pdf.slice(0, 40)), 'kept encrypted on the device');
  await submit('settings', { pdfPasswords: 'examp1234x' }); // typed in small letters: tried in capitals too
  for (let i = 0; i < 50 && S.doc.docs[id].status === 'locked'; i++) await settle();
  assert.equal(S.doc.docs[id].status, 'cas');
  assert.deepEqual(idb.get('lockedDocs'), []);
  assert.deepEqual(Object.values(S.doc.holdings).filter(h => h.src === 'cas').map(h => h.qty).sort(), [100, 100, 5]);
  assert.ok(has(views.settings(), `data-docr="${id}"`));
  await tap({ docr: id });
  assert.match(text(sheet()), /CAS as on 31 Oct 2026 3 holdings worth ₹9,550\.00\/-, the statement's own total/);
  await app.takeDoc({ text: '', from: 'x', at: 1, doc: { name: 'note.pdf', pdf: Buffer.from('not a pdf').toString('base64') } });
  assert.equal(Object.values(S.doc.docs).find(x => x.name === 'note.pdf').status, 'unread');
});

test('amounts show to two decimals: ₹1,234.50/- (rows, details, account balances)', async () => {
  await fresh([tx('a', today, 1234.5, 'dr', 'Go Grab', { bal: 19367.38 })]);
  assert.ok(text(views.txns()).includes('₹1,234.50/-'));
  await tap({ open: 'a' });
  assert.ok(text(sheet()).includes('₹1,234.50/-'));
  await tap({ act: 'sheetclose' });
  S.tab = 'today';
  assert.ok(text(views.today()).includes('₹19,367.38/-'), 'account balance');
});

test('search: by payee, amount (with or without commas), UPI reference; across months; typing updates in place', async () => {
  await fresh([tx('a', today, 1250, 'dr', 'Go Grab', { ref: '633593995963' }), tx('b', '2026-03-10', 374, 'dr', 'BURRITO RESTAURANTS'), tx('c', today, 20, 'dr', 'Chai Point')]);
  const typing = async q => on.input({ target: { dataset: { search: '' }, value: q } });
  await typing('burrito');
  assert.ok(text(nodes['#results'].innerHTML).includes('BURRITO RESTAURANTS'), 'older month found');
  await typing('1,250');
  assert.ok(text(nodes['#results'].innerHTML).includes('Go Grab') && !text(nodes['#results'].innerHTML).includes('Chai'));
  await typing('633593995963');
  assert.match(text(nodes['#results'].innerHTML), /1 match/);
  await typing('zzz');
  assert.match(text(nodes['#results'].innerHTML), /No matches/);
  await typing('');
  assert.ok(text(nodes['#results'].innerHTML).includes('Chai Point'), 'empty search: back to the month');
  await typing('burrito');
  assert.ok(views.txns().includes('data-act="clearsearch"'), 'clear button in the search bar');
  await tap({ act: 'clearsearch' });
  assert.equal(S.q, '');
  assert.ok(nodes['#app'].innerHTML.includes('class="mnav"') && !nodes['#app'].innerHTML.includes('BURRITO'), 'cleared: back to the month view');
});

test('remember: on for a new shop in the sort queue; correcting one payment later marks the payee mixed', async () => {
  await fresh([tx('a', today, 250, 'dr', 'Richard Roe'), tx('b', today, 300, 'dr', 'Richard Roe', { raw: 'x' })]);
  await tap({ act: 'sort' });
  await tap({ who: 'shop' }, true);
  assert.ok(sheet().includes('data-remember checked'), 'new shop: remember is on');
  await tap({ pick: 'Food' }, true);
  assert.equal(S.doc.learned['richard roe'].cat, 'Food');
  assert.equal(S.sheet, null, 'both payments covered by one answer');
  await tap({ open: 'b' });
  assert.ok(sheet().includes('data-remember') && !sheet().includes('data-remember checked'), 'details: just this payment by default');
  await tap({ pick: 'Education' }, true);
  assert.equal(list().find(t => t.id === 'b').c, 'Education');
  assert.equal(list().find(t => t.id === 'a').c, 'Food', 'the other payment keeps its category');
  assert.equal(S.doc.learned['richard roe'].mixed, true, 'payee now asked about each time');
});

test('Today: bars are stacked in category colours; tapping a day shows its % breakdown and payments', async () => {
  const yday = new Date(Date.now() - 864e5).toISOString().slice(0, 10);
  await fresh([tx('a', yday, 300, 'dr', 'Go Grab'), tx('b', yday, 100, 'dr', 'S R Mart'), tx('c', today, 50, 'dr', 'Go Grab')]);
  S.tab = 'today'; S.selDay = undefined;
  let h = views.today();
  assert.ok(h.includes(`data-day="${yday}"`) && h.includes('<b style="--c:var(--c1)'), 'coloured segments in the bars');
  assert.match(text(h), /Today ₹50\.00\/- spent/);
  await tap({ day: yday });
  h = text(views.today());
  assert.match(h, /₹400\.00\/- spent/);
  assert.ok(h.includes('Food ₹300.00/- 75%') && h.includes('Groceries ₹100.00/- 25%'), 'percentage breakdown');
  assert.ok(h.includes('S R Mart'), "that day's payments listed");
  await fresh(Array.from({ length: 9 }, (_, i) => tx('t' + i, today, 10 + i, 'dr', 'Go Grab ' + i)));
  S.tab = 'today'; S.selDay = undefined;
  h = views.today();
  assert.ok(h.includes('class="scrolly more"') && text(h).includes('9 payments'), "a busy day scrolls inside its card instead of growing the page");
});

test('filters and month arrows', async () => {
  await fresh([tx('a', today, 120, 'dr', 'Go Grab'), tx('b', today, 500, 'cr', 'ACME', { cat: 'Income:Other' }), tx('c', today, 99, 'dr', 'Pal', { cat: 'Lending' })]);
  await tap({ filter: 'spent' });
  let h = text(views.txns());
  assert.ok(h.includes('Go Grab') && !h.includes('ACME') && !h.includes('Pal'));
  await tap({ filter: 'lending' });
  h = text(views.txns());
  assert.ok(h.includes('Pal') && h.includes('owes you'));
  const m = S.month;
  await tap({ act: 'mprev' });
  assert.notEqual(S.month, m);
  assert.match(text(views.txns()), /Nothing here this month/);
  await tap({ act: 'mnext' });
  assert.equal(S.month, m);
  assert.ok(views.txns().includes('aria-label="Next month" disabled'), 'cannot go past the current month');
});

// ---- Settings ------------------------------------------------------------------------------------------------------
test('settings: each section shows its value and saves on its own', async () => {
  await fresh([tx('a', today, 120, 'dr', 'Go Grab')]);
  let h = text(views.settings());
  for (const s of ['Your name Not set', 'Spending 30% of stipend', 'Income Stipend → SC', 'Investing ₹1,500 MF · 80% stocks', 'SIP ₹1,500 on day 15 · ICICI', 'Known payees 0', 'Your extra rules 0'])
    assert.ok(h.includes(s), s);
  await submit('settings', { selfMatch: 'johnny' });
  await submit('settings', { spendPct: '25', contractSpendPct: '10', graceDays: '3' });
  await submit('settings', { stipendBank: 'SC', contractBank: 'ICICI', stipendMatch: 'acme', contractMatch: '' });
  await submit('settings', { mfFixed: '3000', stocksPct: '70' });
  await submit('settings', { sipAmount: '3000', sipDay: '21', sipBank: 'ICICI', sipBuffer: '200' });
  await submit('settings', { rules: 'campus canteen => Food' });
  const s = S.doc.settings;
  assert.deepEqual([s.selfMatch, s.spendPct, s.contractSpendPct, s.graceDays, s.stipendMatch, s.mfFixed, s.stocksPct, s.sipAmount, s.sipDay, s.sipBuffer, s.rules],
    ['johnny', 25, 10, 3, 'acme', 3000, 70, 3000, 21, 200, 'campus canteen => Food']);
  h = text(views.settings());
  assert.ok(h.includes('Your name johnny') && h.includes('Spending 25% of stipend') && h.includes('SIP ₹3,000 on day 21') && h.includes('Your extra rules 1'));
});

test('settings: invalid input is refused with a clear message and nothing is saved', async () => {
  await fresh();
  const before = JSON.stringify(S.doc.settings);
  for (const [v, msg] of [[{ spendPct: '130' }, /between 0 and 100/], [{ sipDay: '40' }, /between 1 and 31/], [{ selfMatch: '(oops' }, /valid name pattern/], [{ selfMatch: 'ab' }, /at least 3 letters/]]) {
    await submit('settings', v);
    assert.match(nodes['#status'].textContent, msg);
  }
  assert.equal(JSON.stringify(S.doc.settings), before);
});

test('settings: known payees can be forgotten; unrecognised messages dismissed', async () => {
  await fresh([tx('a', today, 120, 'dr', 'Manoj Stall')]);
  S.doc.learned = { 'manoj stall': { cat: 'Food', updatedAt: 1 }, 'john smith': { friend: true, updatedAt: 1 } };
  S.doc.unparsed = { u1: { text: 'weird bank text', from: 'AX-BANK', updatedAt: 1 } };
  let h = views.settings();
  assert.ok(text(h).includes('Known payees 2') && text(h).includes('Friend: asked per payment') && text(h).includes('Unrecognised messages 1'));
  await tap({ forget: 'manoj stall' });
  assert.equal(list().find(t => t.desc === 'Manoj Stall').c, 'Other', 'forgotten: asked again');
  await tap({ dun: 'u1' });
  h = text(views.settings());
  assert.ok(h.includes('Known payees 1') && !h.includes('Unrecognised messages'));
});

test('settings: copy URL / token buttons; Today asks for your name until it is set', async () => {
  await fresh([tx('a', today, 500, 'dr', 'MR JOHNNY K')]);
  await tap({ act: 'copyurl' }); assert.equal(clip, 'https://finance.test/api/inbox');
  await tap({ act: 'token' }); assert.equal(clip, 'tok');
  S.tab = 'today';
  assert.match(text(views.today()), /Self-transfers: what's your first name/);
  await submit('settings', { selfMatch: 'johnny' });
  assert.doesNotMatch(text(views.today()), /Self-transfers: what's your first name/);
  assert.equal(list()[0].c, 'Transfer', 'the payment to yourself is now a self-transfer');
});

test('guided setup: a new vault walks through 5 steps, each saved; Back works; Finish opens Today', async () => {
  await fresh([], NEW_USER);
  S.doc.settings = { ...NEW_USER };
  app.renderAll();
  assert.match(text(nodes['#app'].innerHTML), /Step 1 of 5 Welcome/);
  await submit('ob', { selfMatch: 'jdoe' });
  assert.match(text(nodes['#app'].innerHTML), /Step 2 of 5 Your income/);
  await tap({ act: 'obback' });
  assert.match(text(nodes['#app'].innerHTML), /Step 1 of 5/);
  await submit('ob', { selfMatch: 'jdoe' });
  await submit('ob', { incomeName: 'Salary', stipendBank: 'HDFC', stipendMatch: 'acme tech', sideIncomeName: 'Freelance', contractBank: '' });
  await submit('ob', { spendPct: '40', contractSpendPct: '0', mfFixed: '1000', stocksPct: '60' });
  await submit('ob', { sipAmount: '0', sipDay: '', sipBank: '' }); // no SIP
  assert.match(text(nodes['#app'].innerHTML), /Step 5 of 5 Getting transactions in .* Finish/);
  await submit('ob', {});
  const s = S.doc.settings;
  assert.deepEqual([s.onboarded, s.selfMatch, s.stipendBank, s.stipendMatch, s.spendPct, s.mfFixed, s.sipAmount], [true, 'jdoe', 'HDFC', 'acme tech', 40, 1000, 0]);
  assert.equal(S.tab, 'today');
  assert.ok(!nodes['#app'].innerHTML.includes('data-form="ob"'), 'setup finished: the app opens');
});

test('guided setup: skip, run again from Settings, and a SIP without a bank is refused', async () => {
  await fresh([], NEW_USER);
  S.doc.settings = { ...NEW_USER };
  await tap({ act: 'obskip' });
  assert.equal(S.doc.settings.onboarded, true);
  await tap({ act: 'obrestart' });
  assert.equal(S.doc.settings.onboarded, false);
  assert.match(text(nodes['#app'].innerHTML), /Step 1 of 5/);
  S.ob = 3;
  await submit('ob', { sipAmount: '2000', sipDay: '10', sipBank: '' });
  assert.match(nodes['#status'].textContent, /Pick the bank/);
  assert.equal(S.ob, 3, 'stays on the step');
});

test('learning: the app spots a likely salary from imported credits and asks; Yes sets it up, No stops asking', async () => {
  await fresh([tx('a', '2026-10-31', 20000, 'cr', 'NEFT ACME TECHNOLOGIES PVT LTD', { acct: 'HDFC-1234' }), tx('b', '2026-11-30', 20000, 'cr', 'NEFT ACME TECHNOLOGIES PVT LTD', { acct: 'HDFC-1234' }),
    tx('c', today, 300, 'cr', 'UPI/1/JOHN SMITH/js@ybl', { raw: 'UPI/1/JOHN SMITH/js@ybl', acct: 'HDFC-1234' })], { ...NEW_USER, onboarded: true, incomeName: 'Salary' });
  S.tab = 'today';
  let h = views.today();
  assert.match(text(h), /Is NEFT ACME TECHNOLOGIES PVT LTD your salary\? ₹20,000.00\/- .* 2 months so far/);
  assert.ok(h.includes('data-key="acme technologies"') && h.includes('data-bank="HDFC"'));
  await tap({ income: 'yes', key: 'acme technologies', bank: 'HDFC' });
  assert.deepEqual([S.doc.settings.stipendMatch, S.doc.settings.stipendBank], ['acme technologies', 'HDFC']);
  assert.ok(list().filter(t => t.c === 'Income:Stipend').length === 2 && !/Is NEFT ACME/.test(text(views.today())));
  await fresh([tx('a', '2026-11-30', 20000, 'cr', 'NEFT ACME TECHNOLOGIES PVT LTD')], { ...NEW_USER, onboarded: true });
  await tap({ income: 'no', key: 'acme technologies' });
  S.tab = 'today';
  assert.doesNotMatch(text(views.today()), /Is NEFT ACME/);
});

test('pass-through: the card asks once; Yes takes the money out of spending, No stops asking', async () => {
  const mk = () => [tx('c1', today, 2000, 'cr', 'CAM* *CA'), tx('c2', today, 1000, 'cr', 'CAM* *CA'), tx('o', today, 3000, 'dr', 'JOHN SMITH', { cat: 'Gifts' })];
  await fresh(mk());
  S.tab = 'today';
  assert.match(text(views.today()), /₹3,000.00\/- came in \(2 credits, same day\) and ₹3,000.00\/- went to JOHN SMITH/);
  assert.ok(views.txns().includes('data-pass="yes"'), 'also on Activity');
  await tap({ pass: 'yes', id: 'o' });
  assert.deepEqual(list().map(t => t.c).sort(), ['Pass-through', 'Pass-through', 'Pass-through']);
  assert.match(text(views.txns()), /Spent ₹0/);
  assert.doesNotMatch(text(views.today()), /came in/);
  await fresh(mk());
  assert.ok(views.today().includes('data-act="passview"'), 'the message is tappable');
  await tap({ act: 'passview', id: 'o' });
  assert.match(text(sheet()), /Came in · ₹3,000.00\/- .* Went out · ₹3,000.00\/- .*JOHN SMITH/);
  assert.ok(['c1', 'c2', 'o'].every(id => sheet().includes(`data-open="${id}"`)), 'each leg opens its details');
  await tap({ open: 'c1' }, true);
  assert.equal(S.sheet.mode, 'detail');
  await tap({ act: 'passview', id: 'o' });
  await tap({ pass: 'yes', id: 'o' }, true);
  assert.equal(S.sheet, null, 'answering in the sheet closes it');
  assert.equal(list().find(t => t.id === 'o').c, 'Pass-through');
  await fresh(mk());
  await tap({ pass: 'no', id: 'o' });
  assert.doesNotMatch(text(views.txns()), /came in/);
  assert.equal(list().find(t => t.id === 'o').c, 'Gifts', 'No leaves things as they were');
});

test('cash: an ATM withdrawal is Cash spending; a deposit asks whose cash it was; "my own cash" lowers cash spending', async () => {
  await fresh([tx('w', today, 2000, 'dr', 'ATM WDL NFS CASH'), tx('d', today, 500, 'cr', 'CAM* *CASH DEP')]);
  assert.equal(list().find(t => t.id === 'w').c, 'Cash');
  assert.match(text(views.txns()), /Spent ₹2,000/);
  await tap({ act: 'sort' });
  assert.equal(S.sheet.ids[0], 'd', 'the deposit is asked about');
  const h = text(sheet());
  assert.ok(h.includes('Whose cash was it?') && h.includes('My own cash') && h.includes("A friend's, passed on") && h.includes('Income / gift'));
  assert.ok(!sheet().includes('data-who='), 'no "who is this payee" step for a cash machine');
  await tap({ pick: 'Cash' }, true);
  assert.match(text(views.txns()), /Spent ₹1,500/, '2,000 out − 500 of it back');
  assert.equal(Object.keys(S.doc.learned).length, 0, 'nothing learned from a cash machine');
});

test('unrecognised messages are re-checked on open: a duplicate of an existing payment, or a newly understood one, leaves the list', async () => {
  const sms = 'ICICI Bank Acct XX321 debited for Rs 85.00 on 02-Dec-26; S R Mart credited. UPI:600000000301. Call 18002662 for dispute.';
  const newer = 'ICICI Bank Acct XX321 debited for Rs 40.00 on 02-Dec-26; Go Grab credited. UPI:600000000302. Call 18002662 for dispute.';
  await fresh([tx('a', '2026-12-02', 85, 'dr', 'S R Mart', { ref: '600000000301', id: 'upi:600000000301:dr' })]);
  S.doc.txns = { 'upi:600000000301:dr': { ...S.doc.txns.a, id: 'upi:600000000301:dr' } };
  S.doc.unparsed = { u1: { text: sms, from: '', at: 1, updatedAt: 1 }, u2: { text: newer, from: '', at: 2, updatedAt: 1 }, u3: { text: 'something odd', from: 'X', at: 3, updatedAt: 1 } };
  app.reset();
  assert.equal(app.recheckUnparsed(), 2);
  assert.deepEqual(Object.entries(S.doc.unparsed).filter(([, u]) => !u.deleted).map(([k]) => k), ['u3'], 'only the truly unknown one stays');
  assert.equal(list().filter(t => t.desc === 'S R Mart').length, 1, 'no duplicate');
  assert.ok(list().some(t => t.desc === 'Go Grab'), 'the newly understood one is added');
});

test('Kite: synced holdings show with Kite prices and replace the previous sync; hand-added ones stay', async () => {
  await fresh([]);
  const { mergeKite } = await import('../web/budget.js');
  S.doc.holdings = mergeKite({ m: { id: 'm', type: 's', code: 'ABC.NS', name: 'ABC', qty: 1, avg: 10, updatedAt: 1 } },
    { stocks: [{ symbol: 'NIFTYBEES', exchange: 'NSE', qty: 12, avg: 250, price: 290 }], mf: [{ symbol: 'INF000000001', fund: 'SAMPLE FLEXI CAP FUND', qty: 31.5, avg: 100, price: 120 }] }, Date.now());
  S.tab = 'invest';
  const h = text(views.invest());
  assert.ok(views.invest().includes('data-act="kite"'), 'Sync from Kite button');
  assert.match(h, /NIFTYBEES 12 × ₹290\.00\/- · Kite/);
  assert.match(h, /SAMPLE FLEXI CAP FUND 31\.5 × ₹120\.00\/- · Kite/);
  assert.match(h, /Kite · synced/);
  assert.ok(views.invest().includes('data-delh="m"') && !views.invest().includes('data-delh="kite:'), 'only hand-added holdings can be removed by hand');
});

test('result card: green for success, red for errors, with a 10-second bar; tap closes it', async () => {
  await fresh([]);
  app.notice(true, 'Holdings synced', '12 holdings from Kite');
  let h = nodes['#notice'].innerHTML;
  assert.ok(h.includes('notice ok') && h.includes('animation-duration:10000ms') && h.includes('data-act="noticeclose"'));
  assert.match(text(h), /Holdings synced 12 holdings from Kite/);
  await tap({ act: 'noticeclose' });
  assert.equal(nodes['#notice'].innerHTML, '');
  app.notice(false, 'Kite sync failed', 'That sync link expired.');
  assert.ok(nodes['#notice'].innerHTML.includes('notice bad'));
});

test('holdings: a total typed as "avg cost" is read as the total; editing saves units + total invested', async () => {
  await fresh([]);
  S.doc.holdings = { m: { id: 'm', type: 'mf', code: '118834', name: 'Sample Large & Midcap Fund', qty: 901.398, avg: 164926, updatedAt: 1 } };
  S.prices['mf118834'] = 184.59;
  S.tab = 'invest';
  let h = text(views.invest());
  assert.match(h, /₹1,66,389 ▲ ₹1,463/, "value 1,66,389 against 1,64,926 invested: a gain, not a loss of crores");
  assert.doesNotMatch(h, /99\.9%/);
  await tap({ edith: 'm' });
  assert.ok(sheet().includes('name="invested"') && sheet().includes('value="164926"'));
  await submit('holding', { id: 'm', type: 'mf', code: '118834', qty: '901.398', invested: '150000' });
  assert.equal(S.sheet, null);
  assert.deepEqual([S.doc.holdings.m.invested, Math.round(S.doc.holdings.m.avg * 100) / 100], [150000, 166.41]);
  assert.match(text(views.invest()), /▲ ₹16,389/);
});

test('unlock: a device that has its vault copy but not yet the salt gets the salt from the server (passphrase with @)', async () => {
  const salt = C.randB64(16), pass = 'my@pass word 2026', k = await C.deriveKeys(pass, salt);
  await fresh([tx('a', today, 10, 'dr', 'Tea')]);
  idb.clear(); idb.set('vault', { ver: 3, dirty: false, blob: await C.encrypt(k.encKey, S.doc) });
  Object.assign(S, { encKey: null, authToken: null, doc: null, bits: null });
  const real = globalThis.fetch;
  globalThis.fetch = async url => (url === '/api/salt' ? { ok: true, status: 200, json: async () => ({ salt }) } : real(url));
  try { await submit('unlock', { pass }); } finally { globalThis.fetch = real; }
  assert.equal(nodes['#status'].textContent, '');
  assert.equal(S.authToken, k.authToken);
  assert.equal(idb.get('salt'), salt, 'kept for offline unlocks from now on');
});

test('lock: passphrase opens this device\'s copy offline; Face ID / Touch ID through a passkey; auto-lock when idle', async () => {
  const salt = C.randB64(16), k = await C.deriveKeys('correct horse battery', salt);
  await fresh([tx('a', today, 10, 'dr', 'Tea')]);
  idb.set('vault', { ver: 3, dirty: false, blob: await C.encrypt(k.encKey, S.doc) }); idb.set('salt', salt);
  Object.assign(S, { encKey: null, authToken: null, doc: null, bits: null, bio: null });
  await submit('unlock', { pass: 'wrong passphrase!' });
  assert.match(nodes['#status'].textContent, /Wrong passphrase/);
  assert.equal(S.encKey, null, 'a wrong passphrase leaves the app locked');
  await submit('unlock', { pass: 'correct horse battery' });
  assert.equal(S.authToken, k.authToken);
  assert.ok(S.doc.txns.a && S.bits, 'opened offline from the local copy');

  // a passkey whose PRF secret comes on the second prompt (as in Chrome), then unlock with it
  const prf = crypto.getRandomValues(new Uint8Array(32)), asked = [];
  navigator.credentials = {
    create: async o => (asked.push(o.publicKey.authenticatorSelection.userVerification), { rawId: new Uint8Array([7, 7]).buffer, getClientExtensionResults: () => ({ prf: { enabled: true } }) }),
    get: async o => (asked.push(o.publicKey.userVerification), { getClientExtensionResults: () => ({ prf: { results: { first: prf.buffer } } }) }),
  };
  globalThis.PublicKeyCredential = function () {};
  await tap({ act: 'bio' }); await settle();
  assert.match(nodes['#status'].textContent, /Almost done/);
  await tap({ act: 'bio' }); await settle();
  assert.ok(S.bio.wrapped && idb.get('bio').wrapped);
  assert.deepEqual(asked, ['required', 'required'], 'Face ID / Touch ID is always required');
  S.tab = 'settings'; assert.match(text(views.settings()), /Touch ID|Face ID|biometrics/);

  await tap({ act: 'lock' }); await settle();
  assert.deepEqual(idb.get('keys'), { noticeToken: k.noticeToken }, 'locked: no vault key, and no token that can change the server copy');
  await tap({ act: 'biounlock' }); await settle();
  const back = idb.get('keys');
  assert.equal(back.authToken, k.authToken);
  assert.equal((await C.decrypt(back.encKey, idb.get('vault').blob)).txns.a.desc, 'Tea', 'the passkey gave back the same vault key');

  // idle past the auto-lock time, then the app comes back to the foreground: it locks
  Object.assign(S, { encKey: back.encKey, authToken: back.authToken, noticeToken: back.noticeToken });
  await tap({ act: 'lockmins', mins: '1' });
  assert.equal(idb.get('lockMins'), 1);
  const now = Date.now; Date.now = () => now() + 2 * 60e3;
  try { document.visibilityState = 'visible'; on.visibilitychange(); await settle(); } finally { Date.now = now; document.visibilityState = 'hidden'; }
  assert.deepEqual(idb.get('keys'), { noticeToken: k.noticeToken });
  delete globalThis.PublicKeyCredential; delete navigator.credentials;
});

test('every screen renders without undefined / NaN', async () => {
  await fresh([tx('a', today, 120, 'dr', 'Go Grab'), tx('b', today, 12500, 'cr', 'NEFT ACME', { acct: 'SC-4567' })]);
  for (const v of Object.keys(views)) assert.doesNotMatch(views[v](), /undefined|NaN|\[object/, v);
  await settle();
});

test('3 wrong passphrases lock this device; the 14-word recovery phrase sets a new passphrase that every device then uses', async () => {
  const { default: worker } = await import('../worker/worker.js');
  const { d1 } = await import('./d1.mjs');
  const env = { DB: d1(), SETUP_CODE: 'code-1' }, real = globalThis.fetch;
  globalThis.fetch = (url, opt = {}) => worker.fetch(new Request('https://finance.test' + url, opt), env, { waitUntil() {} });
  const reset = () => { Object.assign(S, { encKey: null, authToken: null, noticeToken: null, doc: null, bits: null, sheet: null }); nodes['#status'].textContent = ''; };
  const unlock = pass => submit('unlock', { pass, confirm: pass, code: 'code-1' });
  try {
    idb.clear(); reset();
    await unlock('first passphrase 2026'); await settle();
    const words = [...sheet().matchAll(/<li>([a-z]+)<\/li>/g)].map(m => m[1]);
    assert.equal(words.length, 14, 'a new vault shows its recovery phrase straight away');
    assert.ok(S.doc.settings.recoveryAt);
    let blob, name;
    const make = URL.createObjectURL, el0 = document.createElement;
    URL.createObjectURL = b => ((blob = b), 'blob:x');
    document.createElement = () => ({ click() { name = this.download; } });
    try { await tap({ act: 'phrasetxt' }, true); } finally { URL.createObjectURL = make; document.createElement = el0; }
    const txt = await blob.text();
    assert.equal(name, 'hisaabdaar-recovery-phrase.txt');
    assert.deepEqual([...txt.matchAll(/^\s*(\d+)\. ([a-z]+)$/gm)].map(m => [+m[1], m[2]]), words.map((w, i) => [i + 1, w]), 'all 14 words, numbered, in order');
    assert.match(txt, /Forgot your passphrase\?/);
    const shown = S.sheet; await tap({ act: 'sheetclose' }, true); await tap({ act: 'phrasetxt' }, true);
    assert.ok(shown.words && !S.sheet, 'once the sheet is closed there are no words to download');
    S.sheet = shown;
    const otherDevice = new Map(idb); // a second device's copy, made before the passphrase changes

    await tap({ act: 'lock' }); await settle(); reset();
    await unlock('wrong guess one'); assert.match(nodes['#status'].textContent, /Wrong passphrase · 2 tries left/);
    await unlock('wrong guess two'); assert.match(nodes['#status'].textContent, /1 try left/);
    await unlock('wrong guess three'); assert.match(nodes['#status'].textContent, /Too many wrong tries/);
    await unlock('first passphrase 2026');
    assert.match(nodes['#status'].textContent, /Too many wrong tries/, 'even the right passphrase waits');
    assert.equal(S.encKey, null);

    await tap({ act: 'recoverform' });
    assert.ok(nodes['#app'].innerHTML.includes('data-form="recover"'));
    await submit('recover', { phrase: words.slice(0, 13).join(' ') + ' zoo', pass: 'brand new passphrase', confirm: 'brand new passphrase' });
    assert.match(nodes['#status'].textContent, /isn't your recovery phrase/);
    await submit('recover', { phrase: words.join('  ').toUpperCase(), pass: 'brand new passphrase', confirm: 'brand new passphrase' });
    assert.match(nodes['#status'].textContent, /New passphrase set/);
    assert.ok(S.doc && S.encKey && !idb.get('tries'), 'in, and the wrong-try count is cleared');

    idb.clear(); reset(); // a new device
    await unlock('first passphrase 2026'); assert.match(nodes['#status'].textContent, /Wrong passphrase/, 'the old passphrase no longer works');
    await unlock('brand new passphrase'); assert.ok(S.doc?.settings, 'the new one opens the same vault');

    idb.clear(); for (const [k, v] of otherDevice) idb.set(k, v); reset(); // the second device still has the old salt
    navigator.onLine = true;
    await unlock('brand new passphrase'); await settle();
    assert.ok(S.doc?.settings, 'it asks the server, then opens its own copy (the vault key never changed)');
    assert.equal(idb.get('tries'), null);
  } finally { globalThis.fetch = real; navigator.onLine = false; }
});
