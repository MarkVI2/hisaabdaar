// What's coming up: card bills from statement SMS, payments that recur monthly, deposits maturing, and the bank money
// left once they're paid. Fake data only.
import test from 'node:test';
import assert from 'node:assert/strict';
import { parseCardBill, parseSms } from '../web/parse.js';
import { enrich, recurring, cardBills, upcoming, projected } from '../web/budget.js';
import { PROFILE as DEFAULTS } from './profile.mjs';

test('card bill SMS: total, minimum and due date in the wordings banks use; spends, EMIs and phone numbers are not bills', () => {
  const read = ([from, text]) => (b => b && [b.acct, b.total, b.min ?? null, b.due])(parseCardBill(text, from, 0));
  assert.deepEqual([
    ['HDFCBK', 'Your HDFC Bank Credit Card XX1234 statement is generated. Total due: Rs.5,432.10, Min due: Rs.272.00, Due date: 05-01-2027.'],
    ['ICICIT', 'ICICI Bank Credit Card XX4321 Statement is sent to your email. Total of Rs 12,345.00 or minimum of Rs 620.00 is due by 15-Jan-27.'],
    ['SBICRD', 'E-stmt for SBI Credit Card ending 5678 dated 20/12/2026 has been sent. Total Amt Due Rs 3,210; Min Amt Due Rs 200; Payable by 09/01/2027.'],
    ['AXISBK', 'Statement for Axis Bank Credit Card no. XX8765: Total Amount Due INR 4,000.00, Minimum Amount Due INR 200.00. Due Date: 10-01-2027'],
    ['HDFCBK', 'Reminder: your HDFC Bank card XX1234 bill of Rs 5,432.10 is due on 05-Jan-27. Pay now to avoid charges.'],
  ].map(read), [
    ['HDFC-CARD1234', 5432.1, 272, '2027-01-05'], ['ICICI-CARD4321', 12345, 620, '2027-01-15'], ['SBI-CARD5678', 3210, 200, '2027-01-09'],
    ['AXIS-CARD8765', 4000, 200, '2027-01-10'], ['HDFC-CARD1234', 5432.1, null, '2027-01-05']]);
  for (const m of [['HDFCBK', 'Rs.500 spent on HDFC Bank Card x1234 at AMAZON on 2026-12-01.'], ['HDFCBK', 'Your loan EMI of Rs 5,000 is due on 05-01-2027 for a/c XX1111'],
    ['+919999999999', 'HDFC credit card XX1234 total due Rs 99,999 due date 01-01-2027']]) assert.equal(read(m), null, m[1]);
  
  assert.equal(parseSms('Rs.500 spent on HDFC Bank Card x1234 at AMAZON', 'HDFCBK').acct, 'HDFC-CARD1234', 'spends go to the same card account as its bill');
});

const tx = (id, date, amt, dir, desc, extra = {}) => ({ id, date, amt, dir, acct: 'ICICI-321', desc, raw: '', updatedAt: 1, ...extra });
const L = txs => enrich(Object.fromEntries(txs.map(t => [t.id, t])), DEFAULTS);

test('recurring: same payee, similar amount and day two months running; paid, due, overdue; one-offs and dismissed payees are not', () => {
  const list = L([
    tx('n1', '2026-10-15', 649, 'dr', 'NETFLIX'), tx('n2', '2026-11-16', 649, 'dr', 'NETFLIX'), // due 16 Dec
    tx('g1', '2026-10-01', 299, 'dr', 'JIO RECHARGE'), tx('g2', '2026-11-01', 299, 'dr', 'JIO RECHARGE'), // due 1 Dec: overdue on the 10th
    tx('r1', '2026-11-02', 8000, 'dr', 'NOBROKER RENT'), tx('r2', '2026-12-02', 8200, 'dr', 'NOBROKER RENT'), // paid this month
    tx('s1', '2026-10-10', 250, 'dr', 'SWIGGY'), tx('s2', '2026-11-25', 260, 'dr', 'SWIGGY'), // different day: not a bill
    tx('a1', '2026-09-03', 99, 'dr', 'SPOTIFY'), tx('a2', '2026-10-03', 99, 'dr', 'SPOTIFY'), // missed November: stopped
    tx('u1', '2026-10-12', 500, 'dr', 'UBER'), tx('u2', '2026-11-12', 510, 'dr', 'UBER'),
  ]);
  const r = Object.fromEntries(recurring(list, '2026-12-10', ['uber']).map(x => [x.name, [x.due, x.status, x.amt]]));
  assert.deepEqual(r, { NETFLIX: ['2026-12-16', 'upcoming', 649], 'JIO RECHARGE': ['2026-12-01', 'overdue', 299], 'NOBROKER RENT': ['2027-01-02', 'paid', 8200] });
  assert.equal(recurring(list, '2026-12-03').find(x => x.name === 'JIO RECHARGE').status, 'upcoming', 'within 3 days of the usual day it is still just due');
});

test('card bills: paid once payments since the statement cover it; unpaid ones lower what is left before the next income', () => {
  const bills = { 'HDFC-CARD1234': { acct: 'HDFC-CARD1234', total: 5000, min: 250, due: '2026-12-20', at: Date.parse('2026-12-01T10:00') } };
  const before = L([tx('s', '2026-11-30', 30000, 'cr', 'ACME TECHNOLOGIES', { acct: 'SC-4567', bal: 40000 }), tx('n1', '2026-11-15', 649, 'dr', 'NETFLIX'), tx('n2', '2026-10-15', 649, 'dr', 'NETFLIX')]);
  assert.equal(cardBills(before, bills, '2026-12-10')[0].status, 'upcoming');
  const doc = { bills, anchors: {}, settings: {}, items: { f: { id: 'f', kind: 'FD', name: 'SBI FD', value: 50000, maturity: '2026-12-28', updatedAt: 1 } } };
  const pr = projected(before, doc, '2026-12-10');
  assert.equal(pr.next, '2026-12-30', 'a month after the last salary');
  assert.deepEqual(pr.due.map(u => u.name), ['NETFLIX', 'HDFC card ••1234'], 'the FD maturing is money in, not a payment');
  assert.equal(pr.left, 40000 - 649 - 5000);
  assert.deepEqual(upcoming(before, doc, '2026-12-10').map(u => u.name), ['NETFLIX', 'HDFC card ••1234', 'SBI FD matures']);
  const paid = L([...Object.values(Object.fromEntries(before.map(t => [t.id, t]))), tx('p', '2026-12-05', 5000, 'dr', 'CRED CLUB', { raw: 'UPI/CRED/credit card bill' })]);
  assert.equal(cardBills(paid, bills, '2026-12-10')[0].status, 'paid', 'a bank payment to CRED after the statement');
  assert.equal(cardBills(before, bills, '2026-12-21')[0].status, 'overdue');
});
