// Run: npm test
// SMS + CSV fixtures below are SYNTHETIC, modelled on common ICICI / Standard Chartered formats.
// Replace them with your real (redacted) messages and statement headers as they arrive.
import test from 'node:test';
import assert from 'node:assert/strict';
import { parseSms, parseStatement, parseStatementFile, addTxn, parseDate, buildRules, categorise, merchantKey, isNoise, ownRules, vague, resolveAcct, cleanDesc } from '../web/parse.js';
import { PROFILE as DEFAULTS } from './profile.mjs';
import { enrich, summary, merge, streak, addDays, balances, sipCheck, friends, passThroughs } from '../web/budget.js';

const SMS = [
  ['ICICI Bank Acct XX123 debited for Rs 1,250.00 on 01-Dec-26; SWIGGY credited. UPI:433512345678. Call 18002662 for dispute. SMS BLOCK 123 to 9215676766.', 'AD-ICICIB',
    { date: '2026-12-01', amt: 1250, dir: 'dr', acct: 'ICICI-123', desc: 'SWIGGY', ref: '433512345678' }],
  ['Dear Customer, Acct XX123 is credited with Rs 25,000.00 on 02-Dec-26 from ACME UNIVERSITY. UPI:433512345679-ICICI Bank.', 'AD-ICICIB',
    { date: '2026-12-02', amt: 25000, dir: 'cr', acct: 'ICICI-123', desc: 'ACME UNIVERSITY', ref: '433512345679' }],
  ['ICICI Bank Account XX123 credited:Rs. 40,000.00 on 05-Dec-26. Info NEFT-N123456789-CONTRACT CLIENT LLP. Available Balance is Rs. 61,250.00.', 'AD-ICICIB',
    { date: '2026-12-05', amt: 40000, dir: 'cr', acct: 'ICICI-123', desc: 'CONTRACT CLIENT LLP', bal: 61250 }],
  ['Your a/c XX4567 is debited for INR 499.00 on 03-12-2026 towards UPI/433598765432/NETFLIX. Avl bal INR 10,120.50.', 'VM-SCBANK',
    { date: '2026-12-03', amt: 499, dir: 'dr', acct: 'SC-4567', desc: 'NETFLIX', ref: '433598765432', bal: 10120.5 }],
  ['Dear Client, INR 2,000.00 credited to your a/c XX4567 on 04/12/26 by UPI Ref 433321112222 from jsmith@okaxis.', 'VM-SCBANK',
    { date: '2026-12-04', amt: 2000, dir: 'cr', acct: 'SC-4567', desc: 'jsmith@okaxis', ref: '433321112222' }],
];

test('parses bank SMS', () => {
  for (const [text, from, want] of SMS) {
    const t = parseSms(text, from);
    for (const [k, v] of Object.entries(want)) assert.equal(t?.[k], v, `${k} in: ${text}`);
  }
});

// Real ICICI formats (Dec 2026), names and reference numbers replaced. Note the glued "…676602-Dec-26" ending on the first one.
const REAL = [
  ['ICICI Bank Acct XX321 debited for Rs 30.00 on 02-Dec-26; Go Grab credited. UPI:600000000001. Call 18002662 for dispute. SMS BLOCK 321 to 921567676602-Dec-26', 'Food'],
  ['ICICI Bank Acct XX321 debited for Rs 300.00 on 01-Dec-26; MR JOHN DOE credited. UPI:600000000002. Call 18002662 for dispute. SMS BLOCK 321 to 9215676766', 'Transfer'],
  ['Dear Customer, Acct XX321 is credited with Rs 250.00 on 01-Dec-26 from JANE ROE. UPI:600000000003-ICICI Bank.', 'Income:Other'],
  ['ICICI Bank Acct XX321 debited for Rs 140.00 on 30-Nov-26; Richard Roe Junior credited. UPI:600000000004. Call 18002662 for dispute. SMS BLOCK 321 to 9215676766', 'Other'],
];

// More real ICICI formats: the SIP debit ("Acc", "InfoBIL*…", balance), the bank's SIP notice, local shops.
const REAL2 = [
  ['ICICI Bank Acc XX321 debited Rs. 1,500.00 on 15-Nov-26 InfoBIL*BPAY*0042.Avl Bal Rs. 1.13.To dispute call 18002662 or SMS BLOCK 321 to 9215676766', 'BIL*BPAY*0042', 'Invest:MF'],
  ['ICICI Bank Acct XX321 debited for Rs 205.00 on 28-Nov-26; SHREE MINI MART credited. UPI:600000000021. Call 18002662 for dispute. SMS BLOCK 321 to 9215676766', 'SHREE MINI MART', 'Groceries'],
  ['ICICI Bank Acct XX321 debited for Rs 85.00 on 28-Nov-26; S R Mart credited. UPI:600000000022. Call 18002662 for dispute. SMS BLOCK 321 to 9215676766', 'S R Mart', 'Groceries'],
  ['ICICI Bank Acct XX321 debited for Rs 20.00 on 27-Nov-26; M S SRI SAI JUI credited. UPI:600000000023. Call 18002662 for dispute. SMS BLOCK 321 to 9215676766', 'M S SRI SAI JUI', 'Food'],
  ['ICICI Bank Acct XX321 debited for Rs 1090.00 on 29-Nov-26; Almond House 6 credited. UPI:600000000024. Call 18002662 for dispute. SMS BLOCK 321 to 9215676766', 'Almond House 6', 'Food'],
  ['Dear Customer, Acct XX321 is credited with Rs 20.00 on 29-Nov-26 from JANE ROE. UPI:600000000025-ICICI Bank.', 'JANE ROE', 'Income:Other'],
];

test('real ICICI SMS (2): SIP debit recognised by amount + day, balance captured, shops categorised, bank notice ignored', () => {
  const ts = REAL2.map(([m]) => parseSms(m, ''));
  assert.deepEqual(ts.map(t => t.desc), REAL2.map(r => r[1]));
  assert.deepEqual([ts[0].acct, ts[0].amt, ts[0].bal, ts[0].date], ['ICICI-321', 1500, 1.13, '2026-11-15']);
  const list = enrich(Object.fromEntries(ts.map(t => [t.id, t])), DEFAULTS);
  assert.deepEqual(ts.map(t => list.find(x => x.id === t.id).c), REAL2.map(r => r[2]));
  assert.ok(Math.abs(balances(list, {})['ICICI-321'] - (1.13 - 205 - 85 - 20 - 1090 + 20)) < 1e-9, 'running balance from the SIP SMS onwards');
  const notice = 'Dear Customer, payment of Rs 1500 towards EXAMPLE MUTUAL FUND is scheduled on 15-Nov-26. Please maintain sufficient balance in your ICICI Bank Account XX1321.';
  assert.equal(isNoise(notice), true);
  // a UPI app's alert about an account held at another bank: same account (digits), same payment (UPI ref)
  const sbi = parseSms('Dear SBI User, your A/c X4567-credited by Rs.1 on 02Dec26 transfer from SOME ONE Ref No 600000000099 -SBI', 'SBIUPI-S');
  assert.deepEqual([sbi.acct, resolveAcct(sbi.acct, ['SC-4567', 'ICICI-321'], true), sbi.ref], ['SBI-4567', 'SC-4567', '600000000099']);
  const both = {};
  addTxn(both, parseSms('Your a/c no. XXXXXXX4567 is credited for Rs. 1.00 on 02-12-2026 17:28 and debited from a/c no. XXXXXXXX1321 (UPI Ref no 600000000099)', ''));
  assert.equal(addTxn(both, { ...sbi, acct: 'SC-4567' }), false, 'counted once');
  assert.equal(parseSms(notice, ''), null);
});

test('real ICICI SMS: parsed and categorised (self transfer by name, vending = food, person-named shop needs one correction)', () => {
  const s = { ...DEFAULTS, selfMatch: 'john doe' }, ts = REAL.map(([m]) => parseSms(m, ''));
  assert.deepEqual(ts.map(t => [t.date, t.dir, t.amt, t.acct]), [['2026-12-02', 'dr', 30, 'ICICI-321'], ['2026-12-01', 'dr', 300, 'ICICI-321'],
    ['2026-12-01', 'cr', 250, 'ICICI-321'], ['2026-11-30', 'dr', 140, 'ICICI-321']]);
  assert.deepEqual(ts.map(t => t.desc), ['Go Grab', 'MR JOHN DOE', 'JANE ROE', 'Richard Roe Junior']);
  const list = enrich(Object.fromEntries(ts.map(t => [t.id, t])), s);
  assert.deepEqual(ts.map(t => list.find(x => x.id === t.id).c), REAL.map(r => r[1]));
  const taught = enrich(Object.fromEntries(ts.map(t => [t.id, t])), s, { [merchantKey('Richard Roe Junior')]: { cat: 'Food', updatedAt: 1 } });
  assert.equal(taught.find(x => x.desc === 'Richard Roe Junior').c, 'Food');
  assert.equal(summary(list, s, '2026-12-02').spentBefore, 0, 'self transfer is not spending');
});

// Real Standard Chartered formats (Dec 2026), refs and account digits replaced. No bank name and no payee name in them.
const SC_REAL = [
  ['Your a/c XX4567 is debited for Rs. 250.00 on 01-12-2026 17:54 and credited to a/c XX0091 (UPI Ref no 600000000011).Plz call 18002586465 if not done by you.', '2026-12-01', 'dr', 250, 'A/c 0091', 'Other'],
  ['Your a/c no. XXXXXXX4567 is credited for Rs. 300.00 on 01-12-2026 13:00 and debited from a/c no. XXXXXXXX1321 (UPI Ref no 600000000002)', '2026-12-01', 'cr', 300, 'A/c 1321', 'Transfer'],
  ['Your a/c XX4567 is debited for Rs. 300.00 on 01-12-2026 10:42 and credited to a/c XX1321 (UPI Ref no 600000000012).Plz call 18002586465 if not done by you.', '2026-12-01', 'dr', 300, 'A/c 1321', 'Transfer'],
  ['Your a/c XX4567 is debited for Rs. 65.00 on 29-11-2026 21:38 and credited to a/c XX0092 (UPI Ref no 600000000013).Plz call 18002586465 if not done by you.', '2026-11-29', 'dr', 65, 'A/c 0092', 'Other'],
];

test('real SC SMS: detected by helpline / sender, own-account transfers caught from the other account number', () => {
  const ts = SC_REAL.map(([m], i) => parseSms(m, i === 1 ? 'AX-SCBANK' : '')); // the credit SMS has no helpline: relies on sender ID
  assert.deepEqual(ts.map(t => [t.date, t.dir, t.amt, t.acct, t.desc]), SC_REAL.map(r => [r[1], r[2], r[3], 'SC-4567', r[4]]));
  const icici = parseSms(REAL[1][0], ''); // ICICI side of the 13:00 transfer, same UPI ref, opposite direction
  const all = Object.fromEntries([...ts, icici].map(t => [t.id, t]));
  assert.equal(Object.keys(all).length, 5, 'same UPI ref on both sides is kept as two legs');
  const list = enrich(all, DEFAULTS);
  assert.deepEqual(ts.map(t => list.find(x => x.id === t.id).c), SC_REAL.map(r => r[5]));
  assert.equal(list.find(x => x.id === icici.id).c, 'Transfer', 'paired with the SC credit even without selfMatch');
  const taught = enrich(all, DEFAULTS, { [merchantKey('A/c 0091')]: { cat: 'Food', updatedAt: 1 } });
  assert.deepEqual(['A/c 0091', 'A/c 0092'].map(d => taught.find(x => x.desc === d).c), ['Food', 'Other'], 'learning is per payee account');
});

test('ignores OTP, collect requests, unknown banks', () => {
  assert.equal(parseSms('123456 is OTP for txn of INR 500.00 at AMAZON on ICICI Bank card XX9999.', 'ICICIB'), null);
  assert.equal(parseSms('jsmith@okaxis has requested money of Rs 300.00 from you on Google Pay', 'GPAY'), null);
  assert.equal(parseSms('Rs 500 debited from your a/c XX1234 at Some Co-op', 'XYZBNK'), null, 'unknown bank');
  assert.equal(parseSms('Rs 500 debited from your HDFC Bank a/c XX1234 to VPA x@ybl (UPI Ref No 600000000111)', 'AX-HDFCBK').acct, 'HDFC-1234');
  assert.equal(parseSms('Rs.250.00 debited from a/c **5678 to merchant@icici on 03-12-26. UPI Ref 600000000112', 'VM-AXISBK').acct, 'AXIS-5678', 'sender ID wins over a merchant UPI ID');
});

test('parses dates', () => {
  assert.equal(parseDate('on 7-Jan-2027'), '2027-01-07');
  assert.equal(parseDate('31/12/26'), '2026-12-31');
  assert.equal(parseDate('2026-12-09'), '2026-12-09');
  assert.equal(parseDate('nothing here 99/99/99'), null);
});

const ICICI_CSV = `DETAILED STATEMENT
,Transactions List - MR X - INR - Savings Account - XXXXXXXX0123
S No.,Value Date,Transaction Date,Cheque Number,Transaction Remarks,Withdrawal Amount (INR ),Deposit Amount (INR ),Balance (INR )
1,01/12/2026,01/12/2026,-,UPI/433512345678/SWIGGY/swiggy@icici/Payment,"1,250.00",0.00,48750.00
2,03/12/2026,03/12/2026,-,BIL/ONL/000123/ZERODHA BROKING,5000.00,0.00,43750.00
3,03/12/2026,03/12/2026,-,BIL/ONL/000123/ZERODHA BROKING,5000.00,0.00,38750.00
,,,,Opening balance,,,`;

test('statement import + dedupe against SMS', () => {
  const rows = parseStatement(ICICI_CSV, 'ICICI-123');
  assert.equal(rows.length, 3);
  assert.deepEqual([rows[0].amt, rows[0].dir, rows[0].desc, rows[1].desc], [1250, 'dr', 'SWIGGY', 'ZERODHA BROKING']);
  const txns = {};
  assert.equal(addTxn(txns, parseSms(...SMS[0].slice(0, 2))), true);
  assert.equal(addTxn(txns, parseSms(...SMS[0].slice(0, 2))), false, 'same SMS forwarded twice');
  assert.deepEqual(rows.map(r => addTxn(txns, r)), [false, true, true], 'SMS dup skipped, two identical statement rows both kept');
  assert.equal(Object.keys(txns).length, 3);
});

const tx = (id, date, amt, dir, acct, desc) => ({ id, date, amt, dir, acct, desc, raw: '', updatedAt: 1 });
// Real-life shape: stipend paid in arrears by NEFT into SC (12,500 pro-rata on 30 Nov), contract pay by NEFT into ICICI.
const S = { ...DEFAULTS };
const txns = Object.fromEntries([
  tx('a', '2026-11-30', 12500, 'cr', 'SC-4567', 'NEFT-ACME UNIVERSITY'),
  tx('b', '2026-12-04', 10000, 'cr', 'ICICI-123', 'NEFT-CLIENT LLP'),
  tx('u', '2026-12-03', 500, 'cr', 'SC-4567', 'UPI/433500000001/jsmith@okaxis'), // friend repaying: not stipend
  tx('c', '2026-12-05', 1000, 'dr', 'ICICI-123', 'SWIGGY'),
  tx('d', '2026-12-02', 1500, 'dr', 'ICICI-123', 'BSE STAR MF'),
  tx('e', '2026-12-06', 3000, 'dr', 'ICICI-123', 'IMPS-SELF'), // moved to SC: must not look like stipend
  tx('f', '2026-12-06', 3000, 'cr', 'SC-4567', 'IMPS-SELF'),
  tx('g', '2026-12-11', 200, 'dr', 'SC-4567', 'CHAI POINT'),
  tx('h', '2026-11-30', 999, 'dr', 'SC-4567', 'last month'),
].map(t => [t.id, t]));

test('income tagged by account: NEFT into SC = stipend, into ICICI = contract, UPI and own transfers are not', () => {
  const c = Object.fromEntries(enrich(txns, S).map(t => [t.id, t.c]));
  assert.deepEqual([c.a, c.b, c.u, c.e, c.f], ['Income:Stipend', 'Income:Contract', 'Income:Other', 'Transfer', 'Transfer']);
  const notPay = ['4 1234567 NACH CR IW: ACME', 'Credit Interest', 'INT.PD:01-10-2026 TO 31-12-2026', 'REFUND ZOMATO'].map(desc => tx('z', '2026-11-12', 4, 'cr', 'SC-4567', desc));
  assert.deepEqual(notPay.map(t => enrich({ z: t }, S)[0].c), Array(4).fill('Income:Other'), 'dividends, interest, refunds are not stipend');
});

test('December runs on the stipend received 30 Nov; contract feeds the pool only', () => {
  const r = summary(enrich(txns, S), S, '2026-12-11');
  assert.equal(r.stipend, 12500);
  assert.deepEqual(r.stipendFrom, ['2026-11-30']);
  assert.ok(Math.abs(r.budget - 3750) < 1e-9); // 30% of 12,500
  assert.ok(Math.abs(r.pool - (12500 * 0.7 + 10000)) < 1e-9);
  assert.equal(r.spentBefore, 1000); // transfer, MF and last month excluded
  assert.equal(r.daysLeft, 21);
  assert.ok(Math.abs(r.allowance - 2750 / 21) < 1e-9);
  assert.equal(r.targets['Invest:MF'], 1500);
  assert.equal(r.actual['Invest:MF'], 1500);
});

test('the full 20k landing on 31 Dec funds January, not December', () => {
  const t2 = { ...txns, j: tx('j', '2026-12-31', 20000, 'cr', 'SC-4567', 'NEFT-ACME UNIVERSITY') };
  assert.equal(summary(enrich(t2, S), S, '2026-12-31').budget, (12500 * 30) / 100);
  assert.equal(summary(enrich(t2, S), S, '2027-01-02').budget, 6000);
  // a late payment on 2 Jan still funds January (grace days), and is not counted again in February
  const late = { k: tx('k', '2027-01-02', 20000, 'cr', 'SC-4567', 'NEFT-ACME UNIVERSITY') };
  assert.deepEqual(['2027-01-10', '2027-02-10'].map(d => summary(enrich(late, S), S, d).budget), [6000, 0]);
});

test('no stipend yet, small pool, last day, overspent', () => {
  const r = summary([], S, '2026-12-31');
  assert.deepEqual([r.budget, r.daysLeft, r.allowance], [0, 1, 0]);
  const small = summary(enrich({ s: tx('s', '2026-11-30', 2000, 'cr', 'SC-1', 'NEFT') }, S), S, '2026-12-31');
  assert.deepEqual(small.targets, { 'Invest:MF': 1400, 'Invest:Stocks': 0, 'Invest:Emergency': 0 }); // the pool (70%) is below the MF amount
  const over = summary(enrich({ s: tx('s', '2026-11-30', 10000, 'cr', 'SC-1', 'NEFT'), x: tx('x', '2026-12-01', 5000, 'dr', 'SC-1', 'x') }, S), S, '2026-12-10');
  assert.equal(over.allowance, 0);
});

test('auto-categorises Indian merchants, ignores bank boilerplate, learns from corrections', () => {
  const rules = buildRules(DEFAULTS);
  const cat = (desc, raw = '', dir = 'dr', learned) => categorise({ desc, raw, dir }, rules, learned);
  assert.equal(cat('SWIGGY'), 'Food');
  assert.equal(cat('SWIGGY INSTAMART'), 'Groceries');
  assert.equal(cat('x', 'UPI/1/x/blinkit.payu@hdfcbank/Pay'), 'Groceries'); // via VPA
  assert.equal(cat('IRCTC CF'), 'Travel');
  assert.equal(cat('RAPIDO'), 'Transport');
  assert.equal(cat('NETFLIX'), 'Entertainment');
  assert.equal(cat('AMAZON PRIME VIDEO'), 'Entertainment');
  assert.equal(cat('COLA HOUSE'), 'Other', 'ola needs a word boundary');
  assert.equal(cat('jsmith@okaxis', 'Available Balance is Rs 10. Call for dispute'), 'Other', 'boilerplate never matches');
  const learned = { [merchantKey('jsmith@okaxis')]: { cat: 'Food', updatedAt: 1 } };
  assert.equal(cat('jsmith@okaxis', '', 'dr', learned), 'Food');
  assert.equal(cat('jsmith@okaxis', '', 'cr', learned), 'Income:Other', 'a learned spend category never applies to money received');
});

test('streak counts days within allowance, stops at an overspend, ignores days before first txn', () => {
  const list = enrich(txns, S);
  assert.equal(streak(list, S, '2026-12-11'), 5); // 6th..10th; ₹1000 on the 5th beat that day's ~₹148 allowance
  const over = enrich({ ...txns, z: tx('z', '2026-12-09', 3000, 'dr', 'SC-4567', 'PHONE') }, S);
  assert.equal(streak(over, S, '2026-12-11'), 1); // only the 10th
  assert.equal(streak([], S, '2026-12-11'), 0);
  assert.equal(addDays('2026-12-31', 1), '2027-01-01');
});

test('balances: anchor + later transactions; unknown until anchored', () => {
  const L = enrich(Object.fromEntries([
    tx('p', '2026-12-01', 100, 'dr', 'ICICI-321', 'A'), tx('q', '2026-12-05', 40, 'dr', 'ICICI-321', 'B'), tx('r', '2026-12-06', 500, 'cr', 'ICICI-321', 'C'),
    tx('s', '2026-12-02', 50, 'dr', 'SC-4567', 'D'),
  ].map(t => [t.id, t])), DEFAULTS);
  assert.deepEqual(balances(L, {}), { 'ICICI-321': null, 'SC-4567': null });
  const anchors = { 'ICICI-321': { bal: 1000, at: Date.parse('2026-12-03'), updatedAt: 1 } };
  assert.deepEqual(balances(L, anchors), { 'ICICI-321': 1000 - 40 + 500, 'SC-4567': null });
  const withSmsBal = enrich({ t: { ...tx('t', '2026-12-07', 10, 'dr', 'ICICI-321', 'E'), bal: 2000 } }, DEFAULTS);
  assert.equal(balances(withSmsBal, anchors)['ICICI-321'], 2000, 'newer SMS balance replaces the older anchor');
});

test('SIP check: remind on the 14th if ICICI cannot cover SIP + buffer; not after it is paid', () => {
  const S2 = { ...DEFAULTS }, at = d => ({ bal: 1200, at: Date.parse(d), updatedAt: 1 });
  const L = enrich({}, S2);
  let c = sipCheck(L, S2, '2026-12-11', { 'ICICI-321': at('2026-12-10') });
  assert.deepEqual([c.due, c.remind, c.bal, c.short, c.need], ['2026-12-15', '2026-12-14', 1200, 800, true]); // 1500 + 500 buffer − 1200
  c = sipCheck(L, S2, '2026-12-11', { 'ICICI-321': { ...at('2026-12-10'), bal: 5000 } });
  assert.deepEqual([c.short, c.need], [0, false]);
  assert.equal(sipCheck(L, S2, '2026-12-11', {}).need, true, 'unknown balance still reminds');
  assert.equal(sipCheck(L, S2, '2026-12-21', {}).due, '2027-01-15', 'after the 15th, next month');
  assert.equal(sipCheck(L, { ...S2, sipDay: 31 }, '2027-02-10', {}).due, '2027-02-28', 'clamped to month end');
  const paid = enrich({ m: tx('m', '2026-12-15', 1500, 'dr', 'ICICI-321', 'BSE STAR MF') }, S2);
  assert.deepEqual(['paid', 'need'].map(k => sipCheck(paid, S2, '2026-12-15', {})[k]), [true, false]);
});

// SC online-banking "Account transactions" .txt export: same fixed-width layout as the real one, fake data.
const scLine = (date, desc, dep, wd, bal) => date.padEnd(16) + desc.padEnd(55) + '\tINR' + (dep ? dep.padStart(28) + bal.padStart(42) : wd.padStart(49) + bal.padStart(21));
const SC_TXT = [
  'Supervalue Savings a/c 99912344567          INR        18,534.38 CR        ', '',
  'Account transactions shown:25/11/2026 To 02/12/2026', '',
  'Date            Transaction                                             Currency                Deposit           Withdrawal      Running Balance',
  scLine('01/12/2026', 'UPI/600000000011/ CAMPUS FOOD COURT/0000000A0', '', '250.00', '18,534.38'),
  scLine('01/12/2026', 'UPI/600000000031/ CAMPUS FOOD COURT/0000000A0', '', '375.00', '18,784.38'),
  scLine('01/12/2026', 'UPI/600000000002/ 999900001321/JOHN.DOE@OKIC', '300.00', '', '19,159.38'),
  scLine('01/12/2026', 'UPI/600000000012/ JOHN DOE/JOHN.DOE@OKIC', '', '300.00', '18,859.38'),
  scLine('30/11/2026', 'NEFT|HDFCN20260000000000001 ACME AEROSPACE P', '12,500.00', '', '19,159.38'),
  scLine('30/11/2026', 'UPI/600000000041/ GO GRAB/PAYTM.D12986753104@PT', '', '80.00', '6,659.38'),
  scLine('25/11/2026', 'UPI/600000000042/ GO GRAB/PAYTM.D12986753104@PT', '', '120.00', '6,739.38'), '',
  'Current Balance\t\t\tINR \t\t18,534.38 CR',
].join('\n');

test('SC .txt export: account from header, directions, payees, stipend, self transfers, dedupe + balance backfill', () => {
  const rows = parseStatementFile(SC_TXT);
  assert.equal(rows.length, 7);
  assert.ok(rows.every(r => r.acct === 'SC-4567'));
  const by = Object.fromEntries(rows.map(r => [r.desc + ' ' + r.amt, r.dir]));
  assert.deepEqual(by, { 'GO GRAB 120': 'dr', 'GO GRAB 80': 'dr', 'ACME AEROSPACE P 12500': 'cr', 'JOHN DOE 300': 'dr',
    'JOHN.DOE@OKIC 300': 'cr', 'CAMPUS FOOD COURT 375': 'dr', 'CAMPUS FOOD COURT 250': 'dr' });
  // SMS first (SC SMS has no payee or balance), then the statement
  const txns = {};
  addTxn(txns, parseSms(SC_REAL[0][0], ''));
  const added = rows.map(r => addTxn(txns, r));
  assert.equal(added.filter(Boolean).length, 6, 'the SMS-captured 250 is not added twice');
  const sms = Object.values(txns).find(t => t.src === 'sms');
  assert.deepEqual([sms.desc, sms.bal], ['CAMPUS FOOD COURT', 18534.38], 'statement fills in payee + balance');
  const s = { ...DEFAULTS, selfMatch: 'john.?doe' }, list = enrich(txns, s);
  const c = d => list.filter(t => t.desc === d).map(t => t.c);
  assert.deepEqual(c('ACME AEROSPACE P'), ['Income:Stipend']);
  assert.deepEqual([...c('JOHN DOE'), ...c('JOHN.DOE@OKIC')], ['Transfer', 'Transfer']);
  assert.equal(balances(list, {})['SC-4567'], 18534.38);
  assert.equal(parseStatementFile(SC_TXT).map(r => addTxn(txns, r)).filter(Boolean).length, 0, 're-import adds nothing');
});

// SC online-banking CSV export: same data as the .txt, different layout (fake data).
const SC_CSV = [
  "Supervalue Savings a/c,'99912344567,INR,\"18,540.38 CR\"", '',
  'Account transactions shown:,01/11/2026 To 02/12/2026', '',
  '\tDate,Transaction,Currency,Deposit,Withdrawal,Running Balance',
  '\t\t02/12/2026,"UPI/600000000051/ 999900001321/JOHN.DOE@OKIC",INR,"1.00","","18,540.38"',
  '\t\t01/12/2026,"UPI/600000000011/ CAMPUS FOOD COURT/0000000A0",INR,"","250.00","18,539.38"',
  '\t\t30/11/2026,"NEFT|HDFCN20260000000000001 ACME AEROSPACE P",INR,"12,500.00","","18,789.38"',
  '\t\t02/11/2026,"UPI/600000000052/ BURRITO RESTAURANTS PRIVATE L",INR,"","374.00","6,289.38"', '',
  '\tCurrent Balance,"INR 18,540.38 CR"',
].join('\n');

test('SC .csv export: account from header, rows, payees, stipend, dedupe with the .txt / SMS', () => {
  const rows = parseStatementFile(SC_CSV);
  assert.equal(rows.length, 4);
  assert.ok(rows.every(r => r.acct === 'SC-4567'));
  assert.deepEqual(rows.map(r => [r.date, r.dir, r.amt, r.desc]), [
    ['2026-11-02', 'dr', 374, 'BURRITO RESTAURANTS PRIVATE L'], ['2026-11-30', 'cr', 12500, 'ACME AEROSPACE P'],
    ['2026-12-01', 'dr', 250, 'CAMPUS FOOD COURT'], ['2026-12-02', 'cr', 1, 'JOHN.DOE@OKIC']]);
  const txns = {};
  addTxn(txns, parseSms(SC_REAL[0][0], '')); // the 250 to the campus food court, by SMS
  assert.deepEqual(rows.map(r => addTxn(txns, r)), [true, true, false, true]);
  assert.equal(parseStatementFile(SC_TXT).map(r => addTxn(txns, r)).filter(t => t).length, 5, 'the .txt export of the same account only adds what the CSV lacked (stipend row matched without a ref)');
  assert.equal(enrich(txns, DEFAULTS).find(t => t.desc === 'ACME AEROSPACE P').c, 'Income:Stipend');
});

test('friends: payee is a friend once; each payment gets its own purpose; lending is not spending; shares back reduce spending', () => {
  const learned = { [merchantKey('JOHN SMITH')]: { friend: true, updatedAt: 1 }, [merchantKey('Jane Doe Smith')]: { friend: true, updatedAt: 1 },
    [merchantKey('Go Grab')]: { cat: 'Food', updatedAt: 1 } };
  const L0 = {
    a: { ...tx('a', '2026-12-01', 500, 'dr', 'ICICI-321', 'JOHN SMITH'), cat: 'Lending' }, // lent to John
    b: { ...tx('b', '2026-12-03', 200, 'cr', 'ICICI-321', 'JOHN SMITH'), cat: 'Lending' }, // John paid some back
    c: { ...tx('c', '2026-12-04', 328, 'dr', 'ICICI-321', 'JANE DOE S'), cat: 'Entertainment' }, // my movie ticket, Jane booked it
    d: { ...tx('d', '2026-12-05', 150, 'cr', 'SC-4567', 'Jane Doe Smith'), cat: 'Food' }, // Jane's half of a dinner I paid
    e: tx('e', '2026-12-05', 300, 'dr', 'SC-4567', 'Food Plaza'), // that dinner (merchant, rule-less here → Other)
    f: tx('f', '2026-12-06', 90, 'dr', 'ICICI-321', 'JOHN SMITH'), // not sorted yet
    g: tx('g', '2026-12-06', 40, 'dr', 'ICICI-321', 'Go Grab'),
  };
  const S2 = { ...DEFAULTS }, L = enrich(L0, S2, learned), by = Object.fromEntries(L.map(t => [t.id, t]));
  assert.deepEqual(['a', 'b', 'c', 'd', 'f', 'g'].map(id => [by[id].c, by[id].friend]),
    [['Lending', true], ['Lending', true], ['Entertainment', true], ['Food', true], ['Other', true], ['Food', false]],
    'friend payments never inherit a category; "JANE DOE S" (cut short) is still Jane');
  const r = summary(L, S2, '2026-12-07');
  assert.equal(r.spentBefore, 328 - 150 + 300 + 90 + 40, 'lending excluded; share back reduces; unsorted friend payment counts (cautious)');
  assert.deepEqual(friends(L).map(g => [g.name, g.net]), [['JOHN SMITH', 300]], 'only Lending moves the friend balance');
  assert.equal(categorise({ desc: 'JOHN SMITH', raw: '', dir: 'dr' }, buildRules(S2), { 'john smith': { cat: 'Friends', updatedAt: 1 } }), 'Other', 'old "Friends" category read as friend');
});

test('unnamed payees (bank name, masked UPI ID, bare code) are not guessed or learned, but the SIP is still recognised', () => {
  const v = ['YES BANK', 'ICICI Bank', 'State Bank', 'XX8885@ptyes', 'XXypay@icici', 'BIL*BPAY*0042', '93 885', ''];
  const named = ['S R Mart', 'SHREE MINI', 'Go Grab', 'CAMPUS FOOD COURT', 'chandankck', 'B81 RATNAD', 'A/c 0053', 'MC DONALDS', 'ONE97 COMM'];
  assert.deepEqual(v.map(vague), v.map(() => true));
  assert.deepEqual(named.map(vague), named.map(() => false));
  const rules = buildRules(DEFAULTS), learned = { [merchantKey('YES BANK')]: { cat: 'Food', updatedAt: 1 } };
  assert.equal(categorise({ desc: 'YES BANK', raw: '', dir: 'dr', acct: 'ICICI-321', amt: 99, date: '2026-12-03' }, rules, learned), 'Other', 'no learned guess');
  assert.equal(categorise({ desc: 'BIL*BPAY*0042', raw: '', dir: 'dr', acct: 'ICICI-321', amt: 1500, date: '2026-12-15' }, rules), 'Invest:MF', 'SIP by amount + day');
  const L = enrich({ y: tx('y', '2026-12-03', 99, 'dr', 'ICICI-321', 'YES BANK') }, DEFAULTS);
  assert.equal(L[0].vague, true);
});

test('broker money both ways is investing (never spending/income); the target counts money in minus payouts', () => {
  const L = enrich(Object.fromEntries([
    tx('f', '2026-12-03', 3000, 'dr', 'SC-4567', 'ZERODHA BROKING LIMITED'), // funding the trading account
    tx('p', '2026-12-09', 1000, 'cr', 'SC-4567', 'ZERODHA BROKING LIMITED-DSCNB A'), // payout back
    tx('m', '2026-12-04', 2000, 'dr', 'SC-4567', 'MONARCH NETWORTH CAPITAL'),
  ].map(t => [t.id, t])), DEFAULTS);
  assert.deepEqual(L.map(t => t.c).sort(), ['Invest:Stocks', 'Invest:Stocks', 'Invest:Stocks']);
  const r = summary(L, DEFAULTS, '2026-12-10');
  assert.deepEqual([r.spentBefore, r.contract, r.actual['Invest:Stocks']], [0, 0, 4000]);
});

test('a payee is only a default: mixed payees and money from a shop are asked about, with the usual guess', () => {
  const learned = { [merchantKey('CAMPUS FOOD COURT')]: { cat: 'Food', updatedAt: 1 } };
  const T = Object.fromEntries([tx('a', '2026-12-01', 250, 'dr', 'SC-4567', 'CAMPUS FOOD COURT'), { ...tx('b', '2026-12-02', 500, 'cr', 'SC-4567', 'CAMPUS FOOD COURT'), raw: 'UPI/600000000071/CAMPUS FOOD COURT/0000000A0' }].map(t => [t.id, t]));
  let L = enrich(T, DEFAULTS, learned), by = Object.fromEntries(L.map(t => [t.id, t]));
  assert.deepEqual([by.a.c, by.a.ask, by.b.c, by.b.ask], ['Food', false, 'Income:Other', true], 'money FROM a food place: asked');
  L = enrich(T, DEFAULTS, { [merchantKey('CAMPUS FOOD COURT')]: { cat: 'Food', mixed: true, updatedAt: 1 } });
  by = Object.fromEntries(L.map(t => [t.id, t]));
  assert.deepEqual([by.a.c, by.a.ask], ['Food', true], 'mixed payee: guessed Food, still asked');
});

test('settings keep only your own rules; an old saved copy of the built-in list is ignored', () => {
  const t = desc => categorise({ desc, raw: '', dir: 'dr' }, buildRules({ ...DEFAULTS, rules: 'acme canteen => Food' }));
  assert.deepEqual([t('ACME CANTEEN'), t('Go Grab'), t('MC DONALDS')], ['Food', 'Food', 'Food']);
  const oldCopy = { ...DEFAULTS, rules: 'swiggy|zomato|blinkit => Food\namazon => Shopping' }; // what Settings used to save
  assert.equal(ownRules(oldCopy), '');
  assert.equal(categorise({ desc: 'S R Mart', raw: '', dir: 'dr' }, buildRules(oldCopy)), 'Groceries', 'built-in list still applies');
});

// Message shapes of ~40 Indian banks / cards / wallets, written from scratch with fake values (sender IDs are the banks' real
// public SMS headers). [sms, sender, expected { dir, amt, acct, desc? }] — or null when it is not a transaction.
const SHAPES = [
  ['Mr John Doe, Acct XXX321 Dr. INR 260.00 on 06/07/26 to CORNER STORE; UPI: 600000000201; Bal INR 1,234.56.Not you? SMS BLOCKUPI to 9999999999-CanaraBank', 'AD-CANBNK', { dir: 'dr', amt: 260, acct: 'CANARA-321', desc: 'CORNER STORE', bal: 1234.56 }],
  ['Rs.80.00 Dr. from A/c XX123456 on 12-11-2026. AvlBal:Rs1234.56. Ref:600000000202 -Bank of Baroda', 'BOBTXN', { dir: 'dr', amt: 80, acct: 'BOB-123456' }],
  ['Cr INR 5,000.00 to A/c X4541 12-MAY-2026', 'AUBANK', { dir: 'cr', amt: 5000, acct: 'AU-4541' }],
  ['UPI debit:Rs.599.00 A/c X7777, 16-10-26 16:25:29 RRN: 600000000203 Bal:Rs.2345.89 -South Indian Bank', 'SIBSMS', { dir: 'dr', amt: 599, acct: 'SIB-7777' }],
  ['Account No. XXXXXXXX1234 CREDIT with amount Rs. 550.00 on 02-03-2026. Balance: Rs.4000.00. [S600000204]', 'DOPBNK', { dir: 'cr', amt: 550, acct: 'DOP-1234' }],
  ['John Doe, there is an NEFT credit of INR 48,000.00 in your account 123xxxx7655 on 1/11/2026.Available Balance:INR 97,000.00 -StanChart', 'SCBANK', { dir: 'cr', amt: 48000, acct: 'SC-7655' }],
  ['Hi,Rs.1100credited in your A/c XX3223 on 15JAN2026 13:03:07 using cash deposit machine. Bal: Rs.1181.90', 'FEDBNK', { dir: 'cr', amt: 1100, acct: 'FEDERAL-3223' }],
  ['Rs.90.00 𝗌𝗉𝖾𝗇𝗍 𝗈𝗇 𝗒𝗈𝗎𝗋 𝖲𝖡𝖨 𝖢𝗋𝖾𝖽𝗂𝗍 𝖢𝖺𝗋𝖽 𝖾𝗇𝖽𝗂𝗇𝗀 5667 at GOURMET CAFE on 13/02/26.', 'SBICRD', { dir: 'dr', amt: 90, acct: 'SBI-CARD5667', desc: 'GOURMET CAFE' }],
  ['Spent INR 1568 using Axis Bank Card no. XX1234 on 24-10-26 11:07:10 IST at BLINKIT. Avl limit: INR 50000', 'AXISBK', { dir: 'dr', amt: 1568, acct: 'AXIS-CARD1234', desc: 'BLINKIT' }],
  ['Transaction Reversed!On HDFC Bank CREDIT Card xx5555 Amt: Rs.862.16 By AMAZON On 2026-08-21', 'HDFCBK', { dir: 'cr', amt: 862.16, acct: 'HDFC-CARD5555' }],
  ['A transaction of Rs. 2,379.11 was made using your HDFC Bank Credit Card ending 4321 at shop.pay@axis via UPI 600000000205 on 16/11/26', 'HDFCBK', { dir: 'dr', amt: 2379.11, acct: 'HDFC-CARD4321' }],
  ['Your A/c No.XXXX1111 is debited with Rs.487.21 on 09-10-2026 06:19 PM and UTIB A/c linked to corner.shop@axl is credited (UPI Ref.600000000206).Current AVBL bal is Rs.1234.73 - TMB', 'TMBANK', { dir: 'dr', amt: 487.21, acct: 'TMB-1111', desc: 'corner.shop@axl' }],
  ['John Doe, Your acct XX005 is credited with INR 8.00 on 13-Jun-26 from NPCI BHIM. UPI Ref no 600000000207 . JANA SFB', 'JANABK', { dir: 'cr', amt: 8, acct: 'JANA-005' }],
  ['A/c XX1234 Debited with Rs.2000.00 on 21-09-2026 by UCO-UPI.Avl Bal Rs.11111.11', 'UCOBNK', { dir: 'dr', amt: 2000, acct: 'UCO-1234', bal: 11111.11 }],
  ['PSB600000000208 A/C No **1111 Credited with Rs 500--NEFT/ACME SCHOOL (CLR BAL 1800.63CR)(19-03-2026 06:51:51) Punjab&Sind Bank', 'PSBANK', { dir: 'cr', amt: 500, acct: 'PSB-1111' }],
  ['Rs 553.00 spent on your Suryoday SFB CC 1111 on 20-10-2026 at 23:38:50. Avl Lmt 41628.18', 'SSFBNK', { dir: 'dr', amt: 553, acct: 'SURYODAY-CARD1111' }],
  ['HSBC: Dear HSBC Customer, your NEFT transaction with reference number HSBCN600000209 for INR 1,500.00 has been credited to the HDFC A/c XXXXXXXXXX6956 of JANE ROE on 01-01-2026.', 'HSBCIN', { dir: 'dr', amt: 1500, acct: 'HSBC-?' }],
  // not transactions
  ['Payment of Rs.5000 has been successfully credited towards your ICICI Bank Credit Card. Your payment was settled in 3 seconds - CRED', 'CREDIN', null],
  ['Your UPI-Mandate is successfully created towards Google for Rs.1500.00 from A/c No.XXXXXX4356.', 'PNBSMS', null],
  ['Your A/C 2134***12345 has Avl BAL of INR 1,234.56 as on 05/10/26 04:10 AM. - IndusInd Bank', 'INDUSB', null],
  ['Payment request of INR 500.00 from merchant@upi. Ignore if already paid.', 'YESBNK', null],
  ['UPI AutoPay for StreamCo from slice a/c XX2743 for Rs. 1,999 is revoked.', 'SLCEIT', null],
  ['USD 11.80 spent using ICICI Bank Card XX7004 on 03-Sep-26 on CODE TOOLS. Avl Limit: INR 1,95,899.53.', 'ICICIT', null],
];

test('message shapes of ~40 Indian banks: direction, amount, account (incl. cards), payee; non-transactions ignored', () => {
  for (const [sms, from, want] of SHAPES) {
    const t = parseSms(sms, from);
    if (want === null) { assert.equal(t, null, sms); continue; }
    assert.ok(t, `not parsed: ${sms}`);
    for (const [k, v] of Object.entries(want)) assert.equal(t[k], v, `${k} in: ${sms}`);
  }
  // paying a card bill from the bank is a transfer (the card's own spends are the spending)
  const pay = parseSms('ICICI Bank Acct XX321 debited for Rs 5000.00 on 05-Dec-26; CRED Club credited. UPI:600000000210.', 'ICICIT');
  assert.equal(enrich({ p: pay }, DEFAULTS)[0].c, 'Transfer');
});

test('pass-through: cash deposits passed on to a friend are suggested, and once confirmed are neither spending nor income', () => {
  const T = Object.fromEntries([
    tx('c1', '2026-12-02', 2000, 'cr', 'ICICI-321', 'CAM* *CA'), tx('c2', '2026-12-02', 1000, 'cr', 'ICICI-321', 'CAM* *CA'), // friend deposits cash
    { ...tx('o', '2026-12-02', 3000, 'dr', 'ICICI-321', 'JOHN SMITH'), cat: 'Gifts' }, // you send it on by UPI
    tx('n', '2026-12-04', 450, 'dr', 'ICICI-321', 'Go Grab'), // unrelated
  ].map(t => [t.id, t]));
  const L = enrich(T, DEFAULTS), p = passThroughs(L);
  assert.equal(p.length, 1);
  assert.deepEqual([p[0].out.id, p[0].ins.map(c => c.id).sort()], ['o', ['c1', 'c2']], 'two deposits adding up to the payment');
  assert.equal(passThroughs(L, ['o']).length, 0, '"No" is remembered');
  const before = summary(L, DEFAULTS, '2026-12-05').spentBefore;
  for (const id of ['o', 'c1', 'c2']) T[id] = { ...T[id], cat: 'Pass-through' };
  const L2 = enrich(T, DEFAULTS), after = summary(L2, DEFAULTS, '2026-12-05');
  assert.deepEqual([before, after.spentBefore], [3450, 450], 'the 3,000 is no longer spending');
  assert.equal(passThroughs(L2).length, 0);
  // a salary credit followed by a same-amount payment is never suggested
  const S2 = { ...DEFAULTS, stipendMatch: 'acme' };
  const L3 = enrich(Object.fromEntries([tx('s', '2026-12-01', 5000, 'cr', 'SC-4567', 'NEFT ACME LTD'), tx('r', '2026-12-02', 5000, 'dr', 'SC-4567', 'LANDLORD')].map(t => [t.id, t])), S2);
  assert.equal(passThroughs(L3).length, 0);
});

test('refunds: a failed vend paid back by the same payee cancels the spend; partial refunds and other payees are not paired', () => {
  const T = Object.fromEntries([
    tx('p', '2026-12-02', 30, 'dr', 'ICICI-321', 'Go Grab'), tx('r', '2026-12-02', 30, 'cr', 'ICICI-321', 'Go Grab'), // vend failed, money back
    tx('p2', '2026-12-02', 40, 'dr', 'ICICI-321', 'Go Grab'), tx('r2', '2026-12-04', 25, 'cr', 'ICICI-321', 'Go Grab'), // partial: asked
    tx('x', '2026-12-03', 60, 'cr', 'ICICI-321', 'JOHN SMITH'), // different payee, same day: not a refund
  ].map(t => [t.id, t]));
  const L = enrich(T, DEFAULTS), by = Object.fromEntries(L.map(t => [t.id, t]));
  assert.deepEqual([by.r.c, by.r.refund, by.r.ask], ['Food', true, false]);
  assert.equal(by.r2.refund, undefined);
  assert.equal(by.x.refund, undefined);
  assert.equal(summary(L, DEFAULTS, '2026-12-05').spentBefore, 40 - 0, 'the refunded 30 nets out; the 40 stays (partial refund not assumed)');
  assert.equal(passThroughs(L).length, 0, 'money back from the same payee is never "pass-through"');
  // a returned order is refunded weeks later: within 30 days it still pairs, after that it's asked about
  const late = enrich(Object.fromEntries([tx('o', '2026-11-01', 999, 'dr', 'ICICI-321', 'Myntra'), tx('b', '2026-11-21', 999, 'cr', 'ICICI-321', 'Myntra'),
    tx('o2', '2026-09-01', 500, 'dr', 'ICICI-321', 'Ajio'), tx('b2', '2026-10-15', 500, 'cr', 'ICICI-321', 'Ajio')].map(t => [t.id, t])), DEFAULTS);
  assert.deepEqual(late.filter(t => t.refund).map(t => t.id), ['b']);
});

test('funding one account from another to pay for something: the transfer is not spending, the purchase counts once', () => {
  const sms = [
    ['Your a/c XX4567 is debited for Rs. 500.00 on 03-12-2026 10:00 and credited to a/c XX1321 (UPI Ref no 600000000401).Plz call 18002586465 if not done by you.', 'VM-SCBANK'],
    ['Dear Customer, Acct XX321 is credited with Rs 500.00 on 03-Dec-26 from JOHN DOE. UPI:600000000402-ICICI Bank.', 'ICICIT'],
    ['ICICI Bank Acct XX321 debited for Rs 500.00 on 03-Dec-26; SWIGGY credited. UPI:600000000403. Call 18002662 for dispute.', 'ICICIT'],
  ].map(([m, from]) => parseSms(m, from));
  const L = enrich(Object.fromEntries(sms.map(t => [t.id, t])), { ...DEFAULTS, selfMatch: 'john doe' });
  assert.deepEqual(L.map(t => [t.acct, t.dir, t.c]).sort(), [['ICICI-321', 'cr', 'Transfer'], ['ICICI-321', 'dr', 'Food'], ['SC-4567', 'dr', 'Transfer']]);
  assert.equal(summary(L, DEFAULTS, '2026-12-04').spentBefore, 500, 'counted once');
});

test('UPI reversal (SC statement "UPI/REV/…"): payee read correctly, paired with the original payment as a refund', () => {
  const csv = ["Supervalue Savings a/c,'99912344567,INR,\"1,000.00 CR\"", '', 'Account transactions shown:,16/11/2026 To 16/11/2026', '',
    '\tDate,Transaction,Currency,Deposit,Withdrawal,Running Balance',
    '\t\t16/11/2026,"UPI/REV/600000000501/99912344567/JOHN.DOE@OKSBI/GO GRAB/SCBL0000001/COMPLAIN/600000000501/SCB 1, MAIN ROAD/",INR,"170.00","","1,000.00"',
    '\t\t16/11/2026,"UPI/600000000501/ GO GRAB/PAYTM.D1234567890@PT",INR,"","170.00","830.00"'].join('\n');
  const rows = parseStatementFile(csv), txns = {};
  rows.forEach(r => addTxn(txns, r));
  assert.deepEqual(rows.map(r => r.desc).sort(), ['GO GRAB', 'GO GRAB'], '"REV" is a marker, not the payee');
  const L = enrich(txns, DEFAULTS), cr = L.find(t => t.dir === 'cr');
  assert.deepEqual([cr.c, cr.refund], ['Food', true]);
  assert.equal(summary(L, DEFAULTS, '2026-11-20').spentBefore, 0);
  assert.equal(passThroughs(L).length, 0);
  assert.equal(cleanDesc('UPI/600000000002/ 999900001321/JOHN.DOE@OKIC'), 'JOHN.DOE@OKIC', 'a UPI ID is used when it is the only name');
  assert.equal(rows.find(r => r.dir === 'cr').ref, '600000000501', 'the reversal carries the original UPI reference');
  // a reversal saved by an older version (payee "REV", no reference) is re-read and still pairs
  const old = Object.fromEntries(Object.values(txns).map(t => [t.id, t.dir === 'cr' ? { ...t, desc: 'REV', ref: undefined } : t]));
  const L2 = enrich(old, DEFAULTS);
  assert.deepEqual([L2.find(t => t.dir === 'cr').desc, L2.find(t => t.dir === 'cr').refund], ['GO GRAB', true]);
});

test('merge is last-write-wins per record, tombstones sync', () => {
  const a = { txns: { x: { updatedAt: 1, cat: 'Food' }, y: { updatedAt: 5 } }, holdings: {}, settings: { updatedAt: 2, spendPct: 30 } };
  const b = { txns: { x: { updatedAt: 3, cat: 'Bills' }, y: { updatedAt: 4, deleted: true } }, settings: { updatedAt: 1 } };
  const m = merge(a, b);
  assert.equal(m.txns.x.cat, 'Bills');
  assert.equal(m.txns.y.deleted, undefined);
  assert.equal(m.settings.spendPct, 30);
});

// Pentest regressions: the Shortcut forwards any SMS with "debited" in it, from anyone, so message text is hostile input.
test('a crafted SMS cannot freeze the parser (it runs on every launch, on every device)', () => {
  // ponytail: a regression here hangs the run instead of failing it; that is still a visible failure
  for (const text of [`ICICI Rs 5 debited card ${'x'.repeat(4000)}!`, `ICICI Rs 5 debited card ${'*'.repeat(4000)}!`, `ICICI Rs 5 debited to ${'1a'.repeat(1900)}_`]) {
    const t0 = performance.now();
    parseSms(text, '');
    assert.ok(performance.now() - t0 < 200, text.slice(0, 40));
  }
  assert.equal(parseSms('HDFC Bank: Rs 500 spent on Credit Card XX5555 at AMAZON on 01-12-26', '').acct, 'HDFC-CARD5555', 'card numbers still read');
});

test('a payee named after an Object property ("constructor") is an ordinary payee', () => {
  const t = parseSms('ICICI Bank Acct XX321 credited with Rs 5000.00 on 01-Dec-26; from constructor. UPI:123456789012', '');
  assert.equal(t.desc, 'constructor');
  assert.equal(enrich({ [t.id]: t }, DEFAULTS, {})[0].c, 'Income:Other');
});

test('an SMS from an ordinary phone number is never a transaction (banks send from headers like AD-ICICIB)', () => {
  const text = SMS[0][0];
  for (const from of ['+91 98765 43210', '+919876543210', '09876543210']) assert.equal(parseSms(text, from), null, from);
  assert.ok(parseSms(text, 'AD-ICICIB') && parseSms(text, ''), 'a bank header, or no sender (pasted by hand), still parses');
});

// Standard Chartered's UPI alert email, as the mailbox script sends it (first 600 characters, spaces collapsed). Fake data.
const scMail = ({ ref, payee, to, amt, date = '01/12/2026 17:54:10', type = 'DR', status = 'COMPLETED', payer = 'MR JOHN DOE', from = 'john.doe@oksbi' }) =>
  `Alerts December 1, 2026, 05:54 PM <http://www.sc.com/in> Dear Valued Customer, Your UPI payment has been successfully credited to the beneficiary bank account. UPI Ref. No. : ${ref} From VPA : ${from} Payer Name: ${payer} To VPA : ${to} Payee Name: ${payee} Currency: INR Amount: ${amt} Remarks: UPI Transaction Date: ${date} Transaction Status: ${status} Transaction Type: ${type} Reason for Failure : NA For additional assistance kindly email us through our online banking channel (Please use the Reference Number mentioned above in y`.slice(0, 600);

test('SC UPI alert email: read from its fields; the same payment by SMS and by email is one transaction, either order', () => {
  const mail = scMail({ ref: '600000000011', payee: 'Go Grab', to: 'paytm.d000000000@pty', amt: '250.00' });
  const e = parseSms(mail, 'Standard Chartered <upi@sc.com>');
  assert.deepEqual([e.acct, e.dir, e.amt, e.date, e.desc, e.ref, e.src, e.raw], ['SC-?', 'dr', 250, '2026-12-01', 'Go Grab', '600000000011', 'email', 'UPI/600000000011/Go Grab/paytm.d000000000@pty']);
  assert.equal(resolveAcct(e.acct, ['SC-4567', 'ICICI-321', 'SC-CARD1111'], true), 'SC-4567', 'no account in the email: your only SC account');
  assert.equal(resolveAcct(e.acct, ['SC-4567', 'SC-9999'], true), 'SC-?', 'two SC accounts: not guessed');
  const sms = parseSms(SC_REAL[0][0], ''); // the same 250, by SMS: "credited to a/c XX0091 (UPI Ref no 600000000011)"
  const a = {};
  assert.deepEqual([addTxn(a, sms), addTxn(a, { ...e, acct: 'SC-4567' })], [true, false], 'SMS first: the email adds nothing');
  assert.deepEqual(Object.values(a).map(t => [t.src, t.desc]), [['sms', 'Go Grab']], "…but names the payee the SMS didn't");
  const b = {};
  assert.deepEqual([addTxn(b, { ...e, acct: 'SC-4567' }), addTxn(b, sms)], [true, false], 'email first: the SMS adds nothing');
  // your own UPI ID is in every email: a payment to a shop must not read as a self-transfer, one to yourself must
  const s = { ...DEFAULTS, selfMatch: 'john.?doe' };
  const self = parseSms(scMail({ ref: '600000000013', payee: 'MR JOHN DOE', to: 'john.doe@okicici', amt: '1,770.00', date: '04/12/2026 19:59:23' }), '<upi@sc.com>');
  const L = enrich(Object.fromEntries([{ ...e, acct: 'SC-4567' }, { ...self, acct: 'SC-4567' }].map(t => [t.id, t])), s);
  assert.deepEqual(L.map(t => [t.desc, t.amt, t.c]), [['MR JOHN DOE', 1770, 'Transfer'], ['Go Grab', 250, 'Food']]);
  // money in, and payments that didn't go through
  const inn = parseSms(scMail({ ref: '600000000014', payee: 'MR JOHN DOE', to: 'john.doe@oksbi', from: 'jane@okaxis', payer: 'JANE ROE', amt: '500.00', type: 'CR' }), '<upi@sc.com>');
  assert.deepEqual([inn.dir, inn.desc], ['cr', 'JANE ROE']);
  const failed = scMail({ ref: '600000000015', payee: 'Go Grab', to: 'x@pty', amt: '80.00', status: 'FAILED' });
  assert.equal(parseSms(failed, '<upi@sc.com>'), null);
  assert.equal(isNoise(failed), true, 'a failed payment is dropped, not listed as unrecognised');
});
