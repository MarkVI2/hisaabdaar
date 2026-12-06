// Builds a tiny genuine .xls (OLE2 + BIFF8) in memory and reads it back, plus the ICICI statement layout on top.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readXls } from '../web/xls.js';
import { parseRows, resolveAcct, addTxn, parseSms } from '../web/parse.js';
import { enrich, balances } from '../web/budget.js';
import { PROFILE as DEFAULTS } from './profile.mjs';

const rec = (type, bytes) => { const b = new Uint8Array(4 + bytes.length), v = new DataView(b.buffer); v.setUint16(0, type, true); v.setUint16(2, bytes.length, true); b.set(bytes, 4); return b; };
const le = (...parts) => { const out = []; for (const [n, size] of parts) { const b = new Uint8Array(size), v = new DataView(b.buffer); size === 2 ? v.setUint16(0, n, true) : size === 4 ? v.setUint32(0, n, true) : v.setFloat64(0, n, true); out.push(...b); } return new Uint8Array(out); };
const str = s => new Uint8Array([...le([s.length, 2]), 0, ...[...s].map(c => c.charCodeAt(0))]); // 8-bit XLUnicodeRichExtendedString
const cat = parts => { const o = new Uint8Array(parts.reduce((a, p) => a + p.length, 0)); let i = 0; for (const p of parts) { o.set(p, i); i += p.length; } return o; };

// Workbook stream: one sheet with an SST whose last string is split across a CONTINUE record.
function workbook(grid) {
  const strings = [...new Set(grid.flat().filter(c => typeof c === 'string'))];
  const long = strings.at(-1), cut = 5; // split the last string after 5 chars
  const sst = cat([le([strings.length, 4], [strings.length, 4]), ...strings.slice(0, -1).map(str), le([long.length, 2]), new Uint8Array([0]), new Uint8Array([...long.slice(0, cut)].map(c => c.charCodeAt(0)))]);
  const cont = new Uint8Array([0, ...[...long.slice(cut)].map(c => c.charCodeAt(0))]); // CONTINUE restarts with a flags byte
  const cells = grid.flatMap((row, r) => row.map((v, c) => v === '' ? null
    : typeof v === 'string' ? rec(0xfd, cat([le([r, 2], [c, 2], [0, 2], [strings.indexOf(v), 4])])) : rec(0x203, cat([le([r, 2], [c, 2], [0, 2], [v, 8])]))).filter(Boolean));
  const bof = dt => rec(0x809, le([0x600, 2], [dt, 2], [0, 4], [0, 4], [0, 4]));
  return cat([bof(5), rec(0xfc, sst), rec(0x3c, cont), rec(0x0a, new Uint8Array()), bof(0x10), ...cells, rec(0x0a, new Uint8Array()), new Uint8Array(4096)]);
}

// OLE2 container: sector 0 = FAT, sector 1 = directory, sectors 2.. = Workbook stream (≥ 4096 bytes, so no mini stream).
function ole(stream) {
  const n = Math.ceil(stream.length / 512), file = new Uint8Array(512 * (3 + n)), v = new DataView(file.buffer);
  file.set([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]);
  v.setUint16(0x1a, 3, true); v.setUint16(0x1c, 0xfffe, true); v.setUint16(0x1e, 9, true); v.setUint16(0x20, 6, true);
  v.setUint32(0x2c, 1, true); v.setUint32(0x30, 1, true); v.setUint32(0x38, 4096, true);
  v.setUint32(0x3c, 0xfffffffe, true); v.setUint32(0x44, 0xfffffffe, true);
  for (let i = 0; i < 109; i++) v.setUint32(0x4c + i * 4, i ? 0xffffffff : 0, true);
  const fat = 512;
  for (let i = 0; i < 128; i++) v.setUint32(fat + i * 4, 0xffffffff, true);
  v.setUint32(fat, 0xfffffffd, true); v.setUint32(fat + 4, 0xfffffffe, true);
  for (let i = 0; i < n; i++) v.setUint32(fat + (2 + i) * 4, i === n - 1 ? 0xfffffffe : 3 + i, true);
  const entry = (o, name, type, start, size) => {
    [...name].forEach((c, i) => v.setUint16(o + i * 2, c.charCodeAt(0), true));
    v.setUint16(o + 0x40, (name.length + 1) * 2, true); file[o + 0x42] = type; v.setUint32(o + 0x74, start, true); v.setUint32(o + 0x78, size, true);
  };
  entry(1024, 'Root Entry', 5, 0xfffffffe, 0);
  entry(1024 + 128, 'Workbook', 2, 2, stream.length);
  file.set(stream, 1536);
  return file;
}

// ICICI "DETAILED STATEMENT" layout (fake data)
const GRID = [
  ['DETAILED STATEMENT'],
  ['Account Number', '999900001321 ( INR )  - JOHN DOE'],
  ['S No.', 'Value Date', 'Transaction Date', 'Cheque Number', 'Transaction Remarks', 'Withdrawal Amount(INR)', 'Deposit Amount(INR)', 'Balance(INR)'],
  ['1', '15/11/2026', '15/11/2026', '', 'BIL/BPAY/000000000999/EXAMPLE MF/EXMF0000-A0', '1500.00', '0.00', '1.13'],
  ['2', '21/11/2026', '21/11/2026', '', 'UPI/FRIEND NAM/XX07-1@okicici/UPI/ICIC', '0.00', '3000.00', '3001.13'],
  ['3', '22/11/2026', '22/11/2026', '', 'UPI/S R Mart/XX6179@ybl/UPI/YES BANK L', '85.00', '0.00', '2916.13'],
  ['4', '23/11/2026', '23/11/2026', '', 'UPI/Jane Doe S/XXtick@pingpay/movie/St', 328, 0, 2588.13],
  ['5', '24/11/2026', '24/11/2026', '', 'CAM/40412SRY/CASH DEP-Other/24-11-26/8', '0.00', '4000.00', '6588.13'],
  ['', '', '', '', 'd41e6a08d3acc0ba78017'],
];

test('readXls reads a genuine BIFF8 file: strings (incl. one split across CONTINUE), numbers, empty cells', () => {
  const rows = readXls(ole(workbook(GRID)));
  assert.equal(rows[1][1], '999900001321 ( INR )  - JOHN DOE');
  assert.equal(rows[6][4], 'UPI/Jane Doe S/XXtick@pingpay/movie/St');
  assert.equal(rows[6][5], 328);
  assert.equal(rows.at(-1)[4], 'd41e6a08d3acc0ba78017', 'string split across CONTINUE');
  assert.throws(() => readXls(new Uint8Array(600)), /Not an .xls/);
});

test('ICICI statement: account from header, matched to the SMS account, ref-less rows dedupe against SMS', () => {
  const rows = parseRows(readXls(ole(workbook(GRID))));
  assert.equal(rows.length, 5);
  assert.equal(rows[0].acct, 'ICICI-1321');
  assert.equal(rows.holder, 'JOHN DOE', "holder's name from the header (for self-transfers)");
  assert.equal(resolveAcct('ICICI-1321', ['SC-4567', 'ICICI-321']), 'ICICI-321');
  assert.equal(resolveAcct('ICICI-1321', ['SC-4567']), 'ICICI-1321');
  const txns = {};
  addTxn(txns, parseSms('ICICI Bank Acct XX321 debited for Rs 85.00 on 22-Nov-26; S R Mart credited. UPI:600000000022. Call 18002662 for dispute.', ''));
  const fixed = rows.map(r => ({ ...r, acct: resolveAcct(r.acct, ['ICICI-321']) }));
  assert.deepEqual(fixed.map(r => addTxn(txns, r)), [true, true, false, true, true], 'the S R Mart row was already captured by SMS');
  assert.equal(fixed.map(r => addTxn(txns, r)).filter(Boolean).length, 0, 're-import adds nothing');
  const L = enrich(txns, DEFAULTS), c = d => L.find(t => t.desc === d)?.c;
  assert.deepEqual([c('EXAMPLE MF'), c('S R Mart'), c('Jane Doe S'), c('CASH DEP-Other'), c('FRIEND NAM')],
    ['Invest:MF', 'Groceries', 'Other', 'Income:Other', 'Income:Other'], 'your UPI note ("movie") is not the payee; cash deposit is not contract pay');
  assert.equal(balances(L, {})['ICICI-321'], 6588.13, 'balance follows the statement order');
});
