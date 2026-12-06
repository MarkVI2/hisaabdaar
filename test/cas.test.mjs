// CAS import: a small PDF built here the way CDSL's is (Type0 font with a ToUnicode map, Flate streams, /Contents pointing
// at an array object, text inside a form XObject), read by web/pdf.js, parsed and checked against holdings. Fake data only.
import test from 'node:test';
import assert from 'node:assert/strict';
import { deflateSync } from 'node:zlib';
import { readFileSync } from 'node:fs';
import { readPdf } from '../web/pdf.js';
import { parseCas } from '../web/parse.js';
import { mergeCas } from '../web/budget.js';

const hex = s => '<' + [...s].map(c => c.charCodeAt(0).toString(16).padStart(4, '0')).join('') + '>';
const text = lines => 'BT /F1 9 Tf\n' + lines.map((l, i) => `1 0 0 1 40 ${800 - i * 12} Tm ${hex(l)} Tj`).join('\n') + '\nET';
function pdf(pageLines, formLines) {
  const stream = (dict, body) => { const z = deflateSync(Buffer.from(body, 'latin1')); return [`<<${dict}/Filter/FlateDecode/Length ${z.length}>>\nstream\n`, z, '\nendstream']; };
  const objs = {
    1: ['<</Type/Catalog/Pages 2 0 R>>'], 2: ['<</Type/Pages/Count 1/Kids[ 3 0 R ]>>'],
    3: ['<</Type/Page/Parent 2 0 R/Resources 4 0 R/Contents 5 0 R/MediaBox[0 0 595 842]>>'],
    4: ['<</Font<</F1 6 0 R >>/XObject<</X1 9 0 R >>>>'], 5: ['[ 7 0 R  10 0 R ]'],
    6: ['<</Type/Font/Subtype/Type0/BaseFont/Fake/Encoding/Identity-H/ToUnicode 8 0 R>>'],
    7: stream('', text(pageLines)),
    8: stream('', '/CIDInit /ProcSet findresource begin\nbegincmap\n1 begincodespacerange <0000> <ffff> endcodespacerange\n2 beginbfrange\n<0020> <007e> <0020>\n<20b9> <20b9> <20b9>\nendbfrange\nendcmap'),
    9: stream('/Type/XObject/Subtype/Form/BBox[0 0 595 842]/Resources<</Font<</F1 6 0 R >>>>', text(formLines)),
    10: stream('', 'q /X1 Do Q'),
  };
  const parts = ['%PDF-1.7\n'];
  for (const [n, body] of Object.entries(objs)) parts.push(`${n} 0 obj\n`, ...body, '\nendobj\n');
  parts.push('trailer\n<</Root 1 0 R/Size 11>>\n%%EOF');
  return new Uint8Array(Buffer.concat(parts.map(p => (typeof p === 'string' ? Buffer.from(p, 'latin1') : p))));
}

const PAGE = [
  'CONSOLIDATED ACCOUNT STATEMENT (CAS)', 'Total Portfolio Value across investments Rs 9,550.00 as on 31-10-2026',
  'BO ID : 1', 'DP Name : ACME SECURITIES LIMITED', 'DP ID : 11  CLIENT ID : 22',
  'STATEMENT OF TRANSACTIONS', 'INE000A01029 SAMPLE INDUSTRIES LIMITED#EQUITY SHARES INITIAL PUBLIC OFFERING CREDIT 05-10-2026 0.000 5.000 -- 5.000 1.20',
  'HOLDING STATEMENT AS ON 31-10-2026', 'ISIN Security Current Bal Free Bal Market Price Value',
  'INE000A01011', 'EXAMPLE POWER LIMITED # EQUITY SHARES', '100.000', '--', '--', '--', '100.000', '25.5000', '2,550.00',
  'BO ID : 2', 'DP Name : ZERODHA BROKING LIMITED', 'DP ID : 33',
  'INE000A01029 SAMPLE INDUSTRIES LIMITED#NEW EQUITY SHARES WITH FACE VALUE RS.2/- 5.000 -- -- -- 5.000 400.0000 2,000.00',
];
const FORM = [ // the mutual-fund page, drawn through a form XObject
  'MUTUAL FUND UNITS HELD WITH MF/RTA', 'ABC1 - Example Flexi Cap Fund (formerly Example Equity Fund) - Direct Plan',
  'ISIN : INF000A01AB1 UCC : MFX1', 'Opening Balance 90.000', '05-10-2026 SIP 1000.00 100.00 100.00 10.000 .05 0 0', 'Closing Balance 100.000',
  'MUTUAL FUND UNITS HELD AS ON 31-10-2026', 'ABC1 - Example Flexi Cap Fund - Direct Plan INF000A01AB1 12345 67/8 DIRECT 100.000 50.00 4,000.00 5,000.00 0 .5 0 1,000.00 25.00',
];

test('CAS PDF: every holding with its account, units, price and value; transaction rows are not holdings', async () => {
  const cas = parseCas(await readPdf(pdf(PAGE, FORM)));
  assert.equal(cas.date, '2026-10-31');
  assert.equal(cas.total, 9550);
  assert.deepEqual(cas.holdings.map(h => [h.isin, h.name, h.dp ?? 'folio', h.qty, h.price, h.value, h.invested]), [
    ['INE000A01011', 'EXAMPLE POWER LIMITED', 'ACME SECURITIES LIMITED', 100, 25.5, 2550, undefined],
    ['INE000A01029', 'SAMPLE INDUSTRIES LIMITED', 'ZERODHA BROKING LIMITED', 5, 400, 2000, undefined],
    ['INF000A01AB1', 'Example Flexi Cap Fund - Direct Plan', 'folio', 100, 50, 5000, 4000],
  ]);
  assert.equal(cas.holdings.reduce((a, h) => a + h.value, 0), cas.total, "adds up to the statement's total");
});

// The same statement locked by MuPDF (mutool clean -E …) with every scheme banks and depositories use: RC4 40 and 128 bit,
// AES-128, AES-256; and one with only an owner password, which opens without asking.
test('CAS PDF: password-locked statements open with the right password from the list, and only with it', async () => {
  const fixture = f => new Uint8Array(readFileSync(new URL(`fixtures/cas-${f}.pdf`, import.meta.url)));
  for (const f of ['rc4-40', 'rc4-128', 'aes-128', 'aes-256']) {
    assert.equal(parseCas(await readPdf(fixture(f), ['not it', 'EXAMP1234X'])).total, 9550, f);
    await assert.rejects(readPdf(fixture(f), ['examp1234x']), /locked with a password\. Add it in Settings/, `${f}: a wrong password`);
  }
  assert.equal(parseCas(await readPdf(fixture('owner-only'))).holdings.length, 3);
  await assert.rejects(readPdf(new TextEncoder().encode('hello')), /isn't a PDF/);
});

test('CAS merge: Kite and hand-added holdings are matched, not doubled; new lines added; a re-import replaces the last', async () => {
  const cas = parseCas(await readPdf(pdf(PAGE, FORM)));
  const have = {
    'kite:SAMPLE': { id: 'kite:SAMPLE', src: 'kite', type: 's', code: 'SAMPLE.NS', qty: 5, updatedAt: 1 },
    'h:1': { id: 'h:1', type: 'mf', code: '100001', qty: 90, invested: 3600, updatedAt: 1 },
  };
  const resolved = { INE000A01029: { code: 'SAMPLE.NS' }, INF000A01AB1: { code: '100001', name: 'Example Flexi Cap Fund - Direct Plan - Growth' } }; // Example Power: not found
  const { holdings, report } = mergeCas(have, cas, resolved, 5);
  assert.deepEqual(report.map(r => [r.name, r.status, r.ok]), [
    ['EXAMPLE POWER LIMITED', 'added', undefined], ['SAMPLE INDUSTRIES LIMITED', 'kite', true], ['Example Flexi Cap Fund - Direct Plan', 'hand', false]]);
  assert.equal(report[2].have, 90, 'units you entered, to compare with the 100 in the statement');
  const added = Object.values(holdings).filter(h => h.src === 'cas');
  assert.deepEqual(added.map(h => [h.code, h.qty, h.lastPrice, h.asOf, h.invested]), [['INE000A01011', 100, 25.5, '2026-10-31', undefined]]);
  assert.equal(holdings['kite:SAMPLE'].qty, 5, 'Kite holding untouched');

  // Kite doesn't show a Zerodha line: reported, not added (Kite is the live source for that account)
  const r2 = mergeCas({ 'kite:OTHER': { id: 'kite:OTHER', src: 'kite', type: 's', code: 'OTHER.NS', qty: 1 } }, cas, {}, 6).report;
  assert.equal(r2.find(r => r.isin === 'INE000A01029' || /SAMPLE/.test(r.name)).status, 'notkite');

  // next month's CAS without Example Power: the old CAS line goes, nothing else changes
  const next = { ...cas, holdings: cas.holdings.filter(h => h.isin !== 'INE000A01011') };
  const again = mergeCas(holdings, next, resolved, 7).holdings;
  assert.ok(Object.values(again).filter(h => h.src === 'cas').every(h => h.deleted));
  assert.equal(Object.values(again).filter(h => !h.deleted).length, 2);
});

// Pentest regressions: PDFs reach the app from any email that passes as a bank's, and every device reads them on sync.
// A crafted file must end in text or a clear error, quickly, never a frozen app. (A regression hangs the run; still visible.)
test('crafted PDFs (unclosed strings, loops, fan-out, decompression bomb) fail fast instead of freezing the app', async () => {
  const enc = s => new TextEncoder().encode(s), doc = body => enc('%PDF-1.4\n' + body + '\n%%EOF');
  const obj = (n, dict, data) => data == null ? `${n} 0 obj\n<<${dict}>>\nendobj\n` : `${n} 0 obj\n<<${dict} /Length ${data.length}>>\nstream\n${data}\nendstream\nendobj\n`;
  const tree = (content, res = '') => obj(1, '/Type /Pages /Kids [2 0 R]') + obj(2, `/Type /Page /Parent 1 0 R /Contents 3 0 R ${res}`) + obj(3, '', content);
  const font = map => tree('BT /F 1 Tf (a) Tj ET', '/Resources << /Font << /F 6 0 R >> >>') + obj(6, '/Type /Font /ToUnicode 7 0 R') + obj(7, '', map);
  const z = deflateSync(Buffer.alloc(200e6));
  const bomb = Buffer.concat([Buffer.from(`%PDF-1.4\n${obj(1, '/Type /Pages /Kids [2 0 R]')}${obj(2, '/Type /Page /Parent 1 0 R /Contents 3 0 R')}3 0 obj\n<< /Filter /FlateDecode /Length ${z.length} >>\nstream\n`), z, Buffer.from('\nendstream\nendobj\n%%EOF')]);
  const cases = {
    'unclosed hex string': doc(tree('BT <414243 Tj ET')),
    'inline image without EI': doc(tree('BT (a) Tj ET BI /W 1 ID xyz')),
    'stream without endstream': enc('%PDF-1.4\n1 0 obj\n<< /Length 999999 >>\nstream\nabc\nendobj\n'),
    'unclosed string in a dictionary': doc('1 0 obj\n<< /Type /Pages /Kids [2 0 R] /Resources << /Font <abc >>\nendobj\n'),
    'page tree loop': doc(obj(1, '/Type /Pages /Kids [4 0 R]') + obj(4, `/Type /Pages /Parent 1 0 R /Kids [${'4 0 R '.repeat(4)}]`)),
    'form drawing itself 50×50…': doc(tree('/X Do '.repeat(50), '/Resources << /XObject << /X 5 0 R >> >>') + obj(5, ' /Subtype /Form /Resources << /XObject << /X 5 0 R >> >>', '/X Do '.repeat(50))),
    '20,000 full-range font maps': doc(font('beginbfrange\n' + '<0000> <ffff> <0041>\n'.repeat(20000) + 'endbfrange')),
    'font map never closed': doc(font('beginbfchar '.repeat(60000))),
    '200 MB of zeros, compressed': bomb,
  };
  for (const [name, bytes] of Object.entries(cases)) {
    const t0 = performance.now();
    await readPdf(bytes).catch(e => assert.match(e.message, /too large or complex/, name));
    assert.ok(performance.now() - t0 < 3000, `${name}: ${Math.round(performance.now() - t0)} ms`);
  }
});

test('a CAS with thousands of holdings is read in linear time', () => {
  const s = 'DP Name : X ' + 'a '.repeat(50000) + Array.from({ length: 2000 }, (_, i) => `INE00000${String(i).padStart(4, '0')} 2 3 6`).join(' ');
  const t0 = performance.now();
  assert.equal(parseCas(s).holdings.length, 2000);
  assert.ok(performance.now() - t0 < 300, `${Math.round(performance.now() - t0)} ms`);
});
