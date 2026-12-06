// Budget math, transfer detection and vault merge. Pure functions, tested in test/parse.test.mjs.
import { buildRules, categorise, localDate, merchantKey, isFriend, vague, taught, isCashIn, reread } from './parse.js';

// Neutral starting point for a new vault; onboarding (and Settings) fill in each person's own setup.
// Internal names keep "stipend" (main income) and "contract" (side income); what you call them is incomeName / sideIncomeName.
export const DEFAULTS = {
  onboarded: false,
  incomeName: 'Salary', // what you call your main income: Salary, Stipend, Pension…
  sideIncomeName: 'Freelance', // and side income: Freelance, Contract work…
  spendPct: 30, // % of the main income you may spend, in the month after it arrives
  graceDays: 5, // main income credited on the 1st-5th (a late payment) still funds that same month
  stipendBank: '', // non-UPI credits into this bank = main income (only while no sender is named)
  contractBank: '', // non-UPI credits into this bank = side income
  contractSpendPct: 0, // % of side income you may spend (rest goes to the pool)
  mfFixed: 0, // first ₹ of the pool to mutual funds each month
  stocksPct: 50, // % of the remaining pool to stocks/ETFs, rest to emergency fund
  selfMatch: '', // your name as banks print it (e.g. "john"), so self transfers never count as spending
  stipendMatch: '',
  contractMatch: '',
  rules: '', // your own extra rules (pattern => Category per line); the built-in Indian merchant list (parse.js) always applies after them,
  sipDay: 0, // SIP debit day of the month (0 = no SIP reminder)
  sipAmount: 0,
  sipBank: '', // the SIP is debited from here
  sipBuffer: 500, // keep this much extra for day-to-day UPI from the same account
  updatedAt: 0,
};

// Picking one of these marks only that payment; it never teaches the payee (a gift from a shop you normally eat at).
export const ONE_OFF = new Set(['Gifts', 'Other', 'Pass-through']);

export const CATS = ['Food', 'Groceries', 'Transport', 'Travel', 'Shopping', 'Bills', 'Entertainment', 'Education', 'Health', 'Rent', 'Gifts', 'Cash', 'Other', 'Transfer', 'Lending', 'Pass-through',
  'Invest:MF', 'Invest:Stocks', 'Invest:Emergency', 'Income:Stipend', 'Income:Contract', 'Income:Other'];

// Debit + credit of the same amount between two different own accounts within a day = internal transfer.
// ponytail: O(n²) per call, fine for a few thousand txns; index by amount if it ever feels slow.
export function transferIds(list) {
  const ids = new Set(), day = 864e5;
  for (const d of list) {
    if (d.dir !== 'dr') continue;
    const c = list.find(c => c.dir === 'cr' && !ids.has(c.id) && c.amt === d.amt && c.acct !== d.acct && Math.abs(Date.parse(c.date) - Date.parse(d.date)) <= day);
    if (c) ids.add(d.id).add(c.id);
  }
  return ids;
}

// Adds effective category `c`: manual > transfer pairing (only for unmatched txns) > rules.
// A payee's category is only a default. Ask about this payment anyway when the payee has been "mixed" (you gave one of its
// payments a different category), or when money comes FROM a payee you normally pay (a refund? their payment to you?).
function askAgain(t, learned) {
  const l = taught(t, learned);
  if (!l || l.friend) return false;
  return !!l.mixed || (t.dir === 'cr' && !/^(Income:|Invest:)|^(Transfer|Lending)$/.test(l.cat));
}

export function enrich(txns, s, learned = {}) {
  const rules = buildRules(s);
  const out = Object.values(txns).filter(t => !t.deleted).map(reread)
    .map(t => ({ ...t, c: (t.cat === 'Friends' ? 'Lending' : t.cat) || categorise(t, rules, learned), friend: isFriend(t, learned), vague: vague(t.desc, t.raw), cashIn: isCashIn(t), ask: !t.cat && (isCashIn(t) || askAgain(t, learned)) }));
  // Transfer candidates: anything not explained by you (manual/learned) or a merchant/sender rule. The "credit into stipend bank"
  // guess is weaker than a matching debit from your other account, so it doesn't block pairing.
  const weak = buildRules({ ...s, stipendBank: '', contractBank: '' }), loose = new Set(['Other', 'Income:Other']);
  const tr = transferIds(out.filter(t => !t.cat && !t.friend && !t.acct.startsWith('cash') && loose.has(categorise(t, weak, learned))));
  // The SMS names the other account and it is one of yours (ICICI shows 3 digits, SC 4, so compare by suffix).
  // ponytail: a 3-digit suffix could collide with a stranger's account; manual category wins if it ever does.
  const own = [...new Set(out.map(t => t.acct.split('-')[1]).filter(d => /^\d{3,}$/.test(d)))];
  const mine = cp => cp && own.some(o => cp.endsWith(o) || o.endsWith(cp));
  for (const t of out) if (tr.has(t.id) || (!t.cat && mine(t.cp))) t.c = 'Transfer';
  // Refunds: money back from the payee you just paid, same amount, same account, within 30 days (a failed vend, a returned
  // order). It takes the payment's category, so the two cancel out in spending. Partial refunds stay with you to sort.
  const same = (a, b) => { const x = merchantKey(a.desc), y = merchantKey(b.desc); return x && (x === y || (Math.min(x.length, y.length) >= 6 && (x.startsWith(y) || y.startsWith(x)))); };
  const paired = new Set();
  const named = t => [s.stipendMatch, s.contractMatch].some(r => { try { return r && new RegExp(r, 'i').test(t.desc); } catch { return false; } });
  for (const c of out.filter(t => t.dir === 'cr' && !t.cat && !named(t)).sort((a, b) => a.date.localeCompare(b.date))) {
    // same payee, or the same UPI reference as the payment (a UPI reversal carries the original's reference)
    const d = out.find(d => d.dir === 'dr' && !paired.has(d.id) && d.acct === c.acct && Math.abs(d.amt - c.amt) < 0.005 && (same(d, c) || (c.ref && c.ref === d.ref))
      && d.date <= c.date && Date.parse(c.date) - Date.parse(d.date) <= 30 * 864e5 && spendOf(d) > 0);
    if (d) { paired.add(d.id); Object.assign(c, { c: d.c, refund: true, ask: false }); }
  }
  return out.sort((a, b) => b.date.localeCompare(a.date) || (b.at || 0) - (a.at || 0));
}

// Your note on a payment; #words in it are tags ("dinner #goa"). A tag's payments add up like a trip or project budget.
export const tagsOf = t => [...new Set(String(t.note || '').toLowerCase().match(/#[\p{L}\p{N}_-]+/gu) ?? [])];
// Invested in a period: money put into investments minus money taken back out.
export const investedOf = ts => ts.reduce((a, t) => a + (/^Invest:/.test(t.c) ? (t.dir === 'dr' ? t.amt : -t.amt) : 0), 0);

const sumAll = a => a.reduce((x, t) => x + t.amt, 0);
export const fundsMonth = (date, grace = 5) => (+date.slice(8) <= grace ? date.slice(0, 7) : addDays(date.slice(0, 8) + '28', 7).slice(0, 7));

// Settings as stored, completed with defaults. Vaults made before onboarding existed were set up for a stipend.
export const withDefaults = (s = {}) => ({ ...DEFAULTS, ...(s.stipendBank && !('incomeName' in s) ? { incomeName: 'Stipend', sideIncomeName: 'Contract', onboarded: true } : {}), ...s });

// Spending = debits in spending categories. A credit in one (a refund, a friend paying back their share of dinner) reduces it.
// Lending (money lent / borrowed / repaid between you and a friend), transfers, investing and income are not spending.
// Pass-through: someone else's money moving through your account (a friend deposits cash, you send it on by UPI).
const notSpend = c => c === 'Transfer' || c === 'Lending' || c === 'Pass-through' || /^(Invest|Income):/.test(c);
export const spendOf = t => (notSpend(t.c) ? 0 : t.dir === 'dr' ? t.amt : -t.amt);
export const isSpend = t => spendOf(t) !== 0;
export const sumSpend = a => a.reduce((x, t) => x + spendOf(t), 0);

// Running balance per friend (+ = they owe you). A name a bank cut short (ICICI: 10 chars) joins the full one.
// Money that came in and went straight back out: a payment out matched by credits into the same account, same total,
// within 3 days before it (e.g. two cash deposits of 2,000 + 1,000, then 3,000 by UPI to a friend). Only ever a suggestion.
// Credits considered: cash deposits, friends, unknown senders (never your salary, transfers or refunds you've sorted).
export function passThroughs(list, dismissed = []) {
  const day = 864e5, out = [], used = new Set();
  const inOk = t => t.dir === 'cr' && (t.c === 'Income:Other' || t.c === 'Lending') && (!t.cat || t.cat === 'Lending');
  const outOk = t => t.dir === 'dr' && !dismissed.includes(t.id) && t.c !== 'Pass-through' && !/^(Transfer|Invest:)/.test(t.c);
  for (const d of [...list].filter(outOk).sort((a, b) => a.date.localeCompare(b.date))) {
    const near = list.filter(c => inOk(c) && !c.refund && !used.has(c.id) && merchantKey(c.desc) !== merchantKey(d.desc) && c.acct === d.acct && c.date <= d.date && Date.parse(d.date) - Date.parse(c.date) <= 3 * day);
    // one credit of the same amount, or all of one day's credits adding up to it
    const one = near.find(c => Math.abs(c.amt - d.amt) < 0.005);
    const byDay = Object.values(Object.groupBy?.(near, c => c.date) ?? near.reduce((g, c) => ((g[c.date] ??= []).push(c), g), {}));
    const many = byDay.find(g => g.length > 1 && g.length <= 4 && Math.abs(g.reduce((a, c) => a + c.amt, 0) - d.amt) < 0.005);
    const ins = one ? [one] : many;
    if (!ins) continue;
    ins.forEach(c => used.add(c.id));
    out.push({ out: d, ins });
  }
  return out;
}

export function friends(list) {
  const groups = [];
  for (const t of list) {
    if (t.c !== 'Lending') continue;
    const k = merchantKey(t.desc);
    let g = groups.find(g => g.k === k || (Math.min(g.k.length, k.length) >= 6 && (g.k.startsWith(k) || k.startsWith(g.k))));
    if (!g) groups.push((g = { k, name: t.desc, net: 0, n: 0 }));
    if (t.desc.length > g.name.length) g.name = t.desc;
    g.net += t.dir === 'dr' ? t.amt : -t.amt;
    g.n++;
  }
  return groups.filter(g => Math.abs(g.net) >= 1).sort((x, y) => Math.abs(y.net) - Math.abs(x.net));
}

export function summary(list, s, today) {
  const m = list.filter(t => t.date.startsWith(today.slice(0, 7)));
  const sum = f => m.filter(f).reduce((a, t) => a + t.amt, 0);
  // Paid in arrears: a stipend received in month M funds spending in month M+1.
  const month = today.slice(0, 7), funds = list.filter(t => t.dir === 'cr' && t.c === 'Income:Stipend' && fundsMonth(t.date, s.graceDays) === month);
  const stipend = sumAll(funds);
  const contract = sum(t => t.dir === 'cr' && t.c === 'Income:Contract');
  const budget = (stipend * s.spendPct + contract * s.contractSpendPct) / 100;
  const pool = stipend + contract - budget;
  const spentBefore = sumSpend(m.filter(t => t.date < today)), spentToday = sumSpend(m.filter(t => t.date === today));
  const [y, mo, d] = today.split('-').map(Number);
  const daysLeft = new Date(y, mo, 0).getDate() - d + 1;
  const allowance = Math.max(0, (budget - spentBefore) / daysLeft);
  const mf = Math.min(s.mfFixed, pool), stocks = ((pool - mf) * s.stocksPct) / 100;
  const targets = { 'Invest:MF': mf, 'Invest:Stocks': stocks, 'Invest:Emergency': pool - mf - stocks };
  // invested this month = money put in minus money taken back out (a broker payout counts against the target)
  const actual = Object.fromEntries(Object.keys(targets).map(k => [k, sum(t => t.dir === 'dr' && t.c === k) - sum(t => t.dir === 'cr' && t.c === k)]));
  return { stipend, stipendFrom: funds.map(t => t.date), contract, budget, pool, spentBefore, spentToday, allowance,
    leftToday: allowance - spentToday, monthLeft: budget - spentBefore - spentToday, daysLeft, targets, actual };
}

export const addDays = (iso, k) => { const [y, m, d] = iso.split('-').map(Number); return new Date(Date.UTC(y, m - 1, d + k)).toISOString().slice(0, 10); };

// Consecutive days this month (before today, since the first transaction) spent within that day's allowance.
export function streak(list, s, today) {
  const first = list.at(-1)?.date ?? today;
  let n = 0;
  for (let d = addDays(today, -1); d.startsWith(today.slice(0, 7)) && d >= first; d = addDays(d, -1)) {
    const r = summary(list, s, d);
    if (r.spentToday > r.allowance) break;
    n++;
  }
  return n;
}

// Order key: transaction date first, then when it reached us (statement rows of one day share a timestamp).
const ord = (date, at) => `${date}|${String(at || 0).padStart(15, '0')}`;

// Estimated balance per bank account: latest known balance (SMS "Avl Bal", statement row, or one you set), then every
// transaction after it. ICICI debit SMS carry no balance, so this is what keeps the numbers current.
// ponytail: a statement row's balance is lost if that row was already captured by SMS; re-set the balance if it drifts.
export function balances(list, anchors = {}) {
  const out = {};
  for (const a of new Set([...list.map(t => t.acct), ...Object.keys(anchors)])) {
    if (a.startsWith('cash')) continue;
    const ts = list.filter(t => t.acct === a);
    const set = anchors[a] && !anchors[a].deleted ? anchors[a] : null;
    let anchor = set ? { bal: set.bal, k: ord(localDate(set.at), set.at) } : null;
    for (const t of ts) if (t.bal != null && (!anchor || ord(t.date, t.at) >= anchor.k)) anchor = { bal: t.bal, k: ord(t.date, t.at), id: t.id };
    if (!anchor) { out[a] = null; continue; } // account seen, balance unknown
    out[a] = ts.filter(t => t.id !== anchor.id && ord(t.date, t.at) >= anchor.k).reduce((b, t) => b + (t.dir === 'cr' ? t.amt : -t.amt), anchor.bal);
  }
  return out;
}

const monthAfter = m => addDays(m + '-28', 7).slice(0, 7);
// Day dom of month m ("2026-02", 31 -> "2026-02-28")
export const dateIn = (m, dom) => { const [y, mo] = m.split('-').map(Number); return `${m}-${String(Math.min(dom, new Date(y, mo, 0).getDate())).padStart(2, '0')}`; };

// Will the SIP bank cover the next SIP? due = next SIP date, remind = the day before.
export function sipCheck(list, s, today, anchors) {
  if (!s.sipAmount || !s.sipDay || !s.sipBank) return null;
  let due = dateIn(today.slice(0, 7), s.sipDay);
  if (today > due) due = dateIn(monthAfter(today.slice(0, 7)), s.sipDay);
  const inBank = a => String(a).startsWith(s.sipBank + '-');
  const paid = list.some(t => t.dir === 'dr' && t.c === 'Invest:MF' && inBank(t.acct) && t.date >= addDays(due, -3) && t.date <= due);
  const bals = Object.entries(balances(list, anchors)).filter(([a]) => inBank(a)).map(([, b]) => b);
  const bal = bals.length && bals.every(b => b != null) ? bals.reduce((a, b) => a + b, 0) : null;
  const short = paid || bal == null ? 0 : Math.max(0, s.sipAmount + (s.sipBuffer || 0) - bal);
  return { due, remind: addDays(due, -1), paid, bal, short, need: !paid && (bal == null || short > 0) };
}

// Payments that repeat every month (rent, subscriptions, the SIP): the same payee in the last two months, about the same
// amount (±15%) on about the same day (±5). Paid this month = next one due next month; otherwise due this month, and
// overdue 3 days after. Stops showing once a month is missed. skip: payees you said aren't recurring.
// ponytail: two months is enough to guess; a coincidence (two similar food orders) is dismissed with "Not a bill".
export function recurring(list, today, skip = []) {
  const by = {}, month = today.slice(0, 7), prev = addDays(month + '-01', -1).slice(0, 7);
  for (const t of list) {
    if (t.dir !== 'dr' || t.friend || t.refund || /^(Transfer|Lending|Pass-through|Cash)$/.test(t.c) || (t.vague && /Other$/.test(t.c))) continue;
    const k = merchantKey(t.desc), m = t.date.slice(0, 7);
    if (!k || skip.includes(k) || m > month) continue;
    const g = (by[k] ??= {});
    if (!g[m] || t.amt > g[m].amt) g[m] = t; // one a month: the largest
  }
  const out = [];
  for (const [key, g] of Object.entries(by)) {
    const [b, a] = Object.keys(g).sort().slice(-2).map(m => g[m]), last = a?.date.slice(0, 7);
    if (!b || monthAfter(b.date.slice(0, 7)) !== last || (last !== month && last !== prev)) continue;
    if (Math.abs(a.amt - b.amt) > 0.15 * Math.max(a.amt, b.amt) || Math.abs(+a.date.slice(8) - +b.date.slice(8)) > 5) continue;
    const due = dateIn(last === month ? monthAfter(month) : month, +a.date.slice(8));
    out.push({ key, name: a.desc, amt: a.amt, c: a.c, due, status: last === month ? 'paid' : today > addDays(due, 3) ? 'overdue' : 'upcoming' });
  }
  return out;
}

// Credit card bills from statement SMS (parseCardBill). Paid = payments since the statement add up to it: credits to the
// card, or a bank debit sorted as a transfer that names a card ("CRED", "credit card bill").
export function cardBills(list, bills = {}, today) {
  return Object.values(bills).filter(b => !b.deleted && b.due >= addDays(today, -45)).map(b => {
    const from = localDate(b.at);
    const paid = list.filter(t => t.date >= from && ((t.acct === b.acct && t.dir === 'cr')
      || (t.dir === 'dr' && t.c === 'Transfer' && !t.acct.includes('-CARD') && /card|\bcc\b|\bcred\b/i.test(`${t.desc} ${t.raw || ''}`)))).reduce((a, t) => a + t.amt, 0);
    return { key: b.acct, name: b.acct.replace('-CARD', ' card ••'), amt: b.total, min: b.min, due: b.due, card: true, status: paid >= b.total - 1 ? 'paid' : today > b.due ? 'overdue' : 'upcoming' };
  });
}

// Everything with a date coming up: recurring payments, card bills, deposits maturing in the next 30 days.
export function upcoming(list, doc, today) {
  const fds = Object.values(doc.items || {}).filter(i => !i.deleted && i.maturity >= today && i.maturity <= addDays(today, 30))
    .map(i => ({ key: i.id, name: `${i.name || i.kind} matures`, amt: i.value, due: i.maturity, status: 'upcoming', inflow: true }));
  return [...recurring(list, today, doc.settings?.notRecurring), ...cardBills(list, doc.bills, today), ...fds].sort((a, b) => a.due.localeCompare(b.due));
}

// Bank money left once what falls due before your next income is paid. Next income = a month after the last one
// (end of this month if none, or if it is late).
export function projected(list, doc, today) {
  const inc = list.find(t => t.dir === 'cr' && t.c === 'Income:Stipend'); // list is newest first
  let next = inc && dateIn(monthAfter(inc.date.slice(0, 7)), +inc.date.slice(8));
  if (!next || next <= today) next = dateIn(today.slice(0, 7), 31);
  const bank = Object.entries(balances(list, doc.anchors)).reduce((x, [a, b]) => x + (b != null && !a.includes('-CARD') ? b : 0), 0);
  const due = upcoming(list, doc, today).filter(u => !u.inflow && u.status !== 'paid' && u.due <= next);
  return { next, bank, due, left: bank - due.reduce((a, u) => a + u.amt, 0) };
}

// Things you own or owe outside your bank and demat accounts, entered by hand (FD, PPF, EPF, NPS, gold, a loan…).
export const ITEM_KINDS = ['FD', 'PPF', 'EPF', 'NPS', 'Gold', 'Property', 'Other asset', 'Loan'];
export const itemValue = i => (i.kind === 'Loan' ? -i.value : i.value);

// What a holding cost you. Newer holdings store the total invested; older hand-added ones stored a per-unit cost, and a
// per-unit cost more than 10× today's price was almost certainly the total typed into that field.
// A CAS gives demat holdings without a cost: null, so they add to value but not to profit and loss.
export const costOf = (h, price) => h.invested ?? (h.avg == null ? null : price && h.avg > price * 10 ? h.avg : h.avg * h.qty);

// Holdings from a Kite sync replace the previous Kite ones (sold = removed); holdings you added by hand are untouched.
export function mergeKite(holdings = {}, k, now = Date.now()) {
  const out = { ...holdings }, seen = new Set();
  for (const x of k.stocks || []) { const id = 'kite:' + x.symbol; seen.add(id); out[id] = { id, src: 'kite', type: 's', code: x.symbol + (x.exchange === 'BSE' ? '.BO' : '.NS'), name: x.symbol, qty: x.qty, avg: x.avg, lastPrice: x.price, updatedAt: now }; }
  for (const x of k.mf || []) { const id = 'kite:mf:' + x.symbol; seen.add(id); out[id] = { id, src: 'kite', type: 'mf', code: x.symbol, name: x.fund, qty: x.qty, avg: x.avg, lastPrice: x.price, updatedAt: now }; }
  for (const [id, h] of Object.entries(out)) if (h.src === 'kite' && !h.deleted && !seen.has(id)) out[id] = { ...h, deleted: true, updatedAt: now };
  return out;
}

// A CAS (see parseCas) checked against your holdings. resolved: ISIN -> { code } from /api/quote (AMFI scheme code or NSE
// symbol), so a line matches a Kite or hand-added holding by the same code. Matched lines are reported, not added twice;
// a Zerodha line that Kite doesn't show is reported (Sync from Kite), not added. Other lines replace the last CAS import.
export function mergeCas(holdings = {}, cas, resolved = {}, now = Date.now()) {
  const out = { ...holdings }, report = [], live = Object.values(holdings).filter(h => !h.deleted && h.src !== 'cas');
  const kite = live.some(h => h.src === 'kite' && h.type === 's');
  for (const [id, h] of Object.entries(out)) if (h.src === 'cas' && !h.deleted) out[id] = { ...h, deleted: true, updatedAt: now };
  for (const l of cas.holdings) {
    const code = String(resolved[l.isin]?.code || l.isin).toUpperCase();
    const same = live.filter(h => [code, l.isin].includes(String(h.code).toUpperCase()) || h.isin === l.isin);
    const have = same.reduce((a, h) => a + +h.qty, 0), row = { name: l.name, type: l.type, dp: l.dp, qty: l.qty, value: l.value };
    if (same.length) { report.push({ ...row, status: same.some(h => h.src === 'kite') ? 'kite' : 'hand', have, ok: Math.abs(have - l.qty) < 0.001 }); continue; }
    if (kite && /zerodha/i.test(l.dp || '')) { report.push({ ...row, status: 'notkite' }); continue; }
    const id = `cas:${l.isin}:${(l.dp || 'folio').replace(/[^a-z]/gi, '').slice(0, 12).toLowerCase()}`;
    out[id] = { id, src: 'cas', type: l.type, code, isin: l.isin, name: resolved[l.isin]?.name || l.name, qty: l.qty, lastPrice: l.price, dp: l.dp, asOf: cas.date,
      ...(l.invested ? { invested: l.invested, avg: l.invested / l.qty } : {}), updatedAt: now };
    report.push({ ...row, status: 'added' });
  }
  return { holdings: out, report };
}

// Per-record last-write-wins. Deletes are tombstones (deleted: true) so they sync too.
export function merge(a, b) {
  const lww = (x, y) => (!x || (y && (y.updatedAt || 0) > (x.updatedAt || 0)) ? y : x);
  const map = k => { const o = { ...a[k] }; for (const [id, v] of Object.entries(b[k] || {})) o[id] = lww(o[id], v); return o; };
  return { ...a, txns: map('txns'), holdings: map('holdings'), items: map('items'), bills: map('bills'), docs: map('docs'), unparsed: map('unparsed'), learned: map('learned'), anchors: map('anchors'), settings: lww(a.settings, b.settings), inbox: lww(a.inbox, b.inbox) };
}
