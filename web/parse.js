// Bank SMS + statement CSV parsing and categorising. Pure functions, tested in test/parse.test.mjs.
// ponytail: regexes are generic heuristics, tuned on real ICICI / Standard Chartered SMS and checked against the shapes of
// ~40 Indian banks' messages (research notes only: no code or test data from other projects is included here).
// Unparsed SMS are kept in the vault (doc.unparsed) so a new format never loses data; add a fixture + tweak when one shows up.

const AMT = /(?:rs\.?|inr|₹)\s*([\d,]+(?:\.\d+)?)/i;
// Direction: verbs ("debited"), or debit / credit used as a label ("Dr. INR 260", "UPI debit:", "CREDIT with amount", "an NEFT
// credit of INR"), never the nouns in "credit card", "debit card" or a trailing "Bal Rs 2,000 CR".
const DR = /(?<![a-z])(?:debited|spent|paid|sent|withdrawn|transferred|used at|dr\b\.?(?!\s*card)|debit(?=\s*[:\-]|\s+(?:with|of|for|by)\b))/i;
const CR = /(?<![a-z])(?:credited|received|deposited|refunded|reversed|reversal|cr\b\.?(?=\s*(?:to|from|inr|rs|₹)\b)|credit(?=\s*[:\-]|\s+(?:with|of|for|in)\b))/i;
// A spend in another currency: the only rupee figure is then usually the card limit, so don't guess.
const FX = /\b(?:usd|eur|gbp|aed|sgd|aud|cad|jpy|chf|sar|thb|myr)\s*[\d,]+(?:\.\d+)?/i;
// Outgoing transfer phrased as the other side being credited: "…has been credited to the HDFC A/c XX6956 of JANE DOE"
const OUT = /credited to (?:the )?(?:[a-z]+ )?(?:a\/c|account)\s*(?:no\.?\s*)?[x*\d]+ of\b/i;
// No debit/credit word at all: phrasings that only ever describe money going out
const DR2 = /\bpayment of\b|thank you for using\b|\bdone at\b|\btransaction of\b.{0,60}\b(?:is successful|was made)\b|\bmade using your\b|\bamt:.{0,30}\bby\b|\btxn of\b.{0,40}\bat\b|\bfrom (?:your )?a\/?c\.?\s*(?:no\.?\s*)?[x*\d]+\s+to\b/i;
// a/c XX1234, Acct XXX123, A/c No **1111, account 123xxxx7655, A/C 2134***12345, A/c X7477
const ACC = /\b(?:a\/c|acct|account|acc|ac)\.?\s*(?:no\.?\s*)?(?:\d{0,6}[x*]+)?(\d{3,6})\b/i;
// cards: "Credit Card ending 5667", "card xx5555", "CC 1111": spends go to a card account
// Each mask run ([x*]+) must end at a space or digit, so "card xxxx…x!" can't be split many ways (that backtracked for ever).
const CARD = /\b(?:card|cc)\b(?:\s*(?:no\.?|ending(?: with)?|[x*]+(?=[\s\d])))*\s*(\d{4})\b/i;
const REF = /\bupi[\/:\s-]*(?:rev[\/:\s-]*)?(?:ref(?:erence)?\.?\s*(?:no\.?)?\s*:?\s*)?(\d{12})\b|\bref(?:erence)?\.?\s*(?:no\.?)?\s*:?\s*(\d{12})\b/i;
// "Avl Bal Rs 1.13", "AvlBal:Rs1234.56", "Bal INR 1,234.56", "CLR BAL 1800.63CR", "Final balance is Rs." (never a card's "Avl Lmt")
const BAL = /\b(?:(?:avl|avail(?:able)?|clr|current|final)\.?\s*)?bal(?:ance)?\b\.?(?:\s*is)?\s*:?\s*(?:rs\.?|inr|₹)?\s*([\d,]+(?:\.\d+)?)/i;
const SKIP = /\botp\b|one.?time.?password|requested money|has requested|collect request|will be (?:debited|credited)|is due|due (?:on|by)|declined|failed|unsuccessful|insufficient|e-?mandate (?:is )?(?:registered|set)|is scheduled on|maintain sufficient balance|successfully credited towards your .{0,40}card|settled in \d+ seconds|could not be processed|payment request|\bis revoked\b|block your .{0,40}for transactions|mandate is successfully created|mandate (?:is )?(?:created|registered)|refund (?:has been )?initiated|\bfolio\b|\boffers?\b.{0,40}\binterest\b|no salary credits/i;
const BAL_ONLY = /balance is (?:rs|inr|₹)|has avl bal of|account balance|available balance for/i; // balance alerts: noise only when nothing moved
const DESC = [
  /;\s*([^.;]+?)\s+credited/i, // ICICI: "...; SWIGGY credited."
  /([\w.\-]+@[a-z]+)\b/i, // VPA
  /\binfo[:\s]*([^.]+?)(?=\.|$)/i, // "Info NEFT-...-NAME." / "InfoBIL*BPAY*0042."
  /\b(?:to|from|towards|at)\s+(?!your\b|a\/c\b|ac\b)(.+?)(?=\s*(?:[.;]\s|[.;]?$|\bon\s|\bref\b|\bavl\b))/i,
];
const MON = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12 };

const num = s => +String(s).replace(/[^\d.]/g, '') || 0;
const pad = n => String(n).padStart(2, '0');
export const localDate = (ms = Date.now()) => new Date(ms - new Date(ms).getTimezoneOffset() * 6e4).toISOString().slice(0, 10);

export function parseDate(s) {
  const ok = (y, m, d) => {
    y = +y < 100 ? 2000 + +y : +y;
    return m >= 1 && m <= 12 && d >= 1 && d <= 31 && y > 1990 ? `${y}-${pad(m)}-${pad(d)}` : null;
  };
  for (const m of s.matchAll(/(\d{4})-(\d{2})-(\d{2})/g)) { const r = ok(m[1], +m[2], +m[3]); if (r) return r; }
  for (const m of s.matchAll(/(\d{1,2})[-\/ ]([A-Za-z]{3})[a-z]*[-\/ ,]+(\d{2,4})/g)) { const r = ok(m[3], MON[m[2].toLowerCase()], +m[1]); if (r) return r; }
  for (const m of s.matchAll(/(\d{1,2})[-\/.](\d{1,2})[-\/.](\d{2,4})/g)) { const r = ok(m[3], +m[2], +m[1]); if (r) return r; } // Indian dd/mm
  return null;
}

// "UPI/433512345678/SWIGGY/swiggy@icici/Payment" -> "SWIGGY"
// "UPI/6335…/ CAMPUS FOOD COURT/0000000A0" -> "CAMPUS FOOD COURT", "NEFT|HDFCN5202…148 ACME LTD" -> "ACME LTD".
// Reference-like tokens (8+ chars containing a digit) and rail prefixes are dropped.
// A UPI reversal reads "UPI/REV/<original ref>/<your account>/<your UPI ID>/GO GRAB/…": skip markers like REV / COMPLAIN and
// prefer a name over a UPI ID (a UPI ID is used only when it's the only name there is, e.g. a transfer to yourself).
export const cleanDesc = s => {
  const parts = s.split(/[\/|]/)
    .map(x => x.replace(/\b[a-z0-9]*\d[a-z0-9]{7,}\b/gi, ' ').replace(/^\s*(neft|imps|rtgs|upi)\b[-\s]*/i, '').replace(/[-\s]{2,}/g, ' ').replace(/^[-\s,]+|[-\s,]+$/g, ''))
    .filter(x => /[a-z]{3}/i.test(x) && !/^(upi|neft|imps|rtgs|bil|bpay|onl|mmt|ib|cam|rev|reversal|complain|payment.*)$/i.test(x));
  return parts.find(x => !x.includes('@')) ?? parts[0] ?? s.trim();
};

// SC's SMS never name the bank; its helpline number (1800 258 6465) is the signature.
// Which bank sent this? The SMS sender ID (e.g. "AX-HDFCBK") is the reliable signal; the text is the fallback, with UPI IDs
// removed first so "merchant@icici" in an HDFC message doesn't read as ICICI. Add a line here to support another bank.
const BANKS = [
  ['ICICI', /icici/i], ['SC', /stan\s?ch|standard chartered|\bscb|\bsc ?bank|\bsc\.com\b|18002586465|\byour a\/c (?:no\.\s*)?x+\d+ is (?:debited|credited) for\b/i],
  ['HDFC', /hdfc/i], ['SBI', /\bsbi|state bank|cbssbi/i], ['AXIS', /axis ?b/i], ['KOTAK', /kotak/i], ['IDFC', /idfc/i], ['YES', /yes ?b(an)?k/i],
  ['INDUSIND', /indusind|indusb/i], ['BOB', /bank of baroda|bobtxn|bobsms|\bbaroda/i], ['PNB', /\bpnb|punjab national|punbn/i],
  ['PSB', /punjab ?(&|and) ?sind|psbank|\bpsb\d/i], ['CANARA', /canara|canbnk/i], ['UNION', /union bank|unionb|\buboi/i],
  ['AU', /\bau ?(small finance|bank)|aubank/i], ['FEDERAL', /federal bank|fedbnk|fedfib|fedsms/i], ['IDBI', /idbi/i],
  ['CENTRAL', /central bank of india|centbk|\bcboi/i], ['IOB', /indian overseas|iobchn|\biob\b/i], ['INDIAN', /indian ?bank|indbnk|indianbk/i],
  ['BOI', /\bbank of india|boiind|boibnk/i], ['UCO', /\buco[ -]|ucobnk|ucobank|uco bank/i], ['BANDHAN', /bandhan/i], ['EQUITAS', /equitas|equtas|equts/i],
  ['UJJIVAN', /ujjivan/i], ['JANA', /jana ?(sfb|small)|janabk/i], ['SURYODAY', /suryoday|ssfbnk/i], ['UTKARSH', /utkarsh|utksfb/i],
  ['SIB', /south indian bank|\bsib(sms|bank)?\b/i], ['KARNATAKA', /karnataka ?bank|kblbnk|ktkbank|karbank/i], ['KVB', /karur vysya|\bkvb/i],
  ['TMB', /tamilnad mercantile|tmbank|- ?tmb\b/i], ['CUB', /city union|cubank|cubltd/i], ['DHANLAXMI', /dhanlaxmi|dhanbk/i],
  ['SARASWAT', /saraswat|sarbnk/i], ['KERALA', /kerala gramin|kgbank|kelbnk/i], ['RBL', /\brbl\b|rblbnk/i], ['HSBC', /hsbc/i],
  ['DBS', /\bdbs\b|dbsbnk/i], ['CITI', /citibank|\bciti\b/i], ['DOP', /india post|dopbnk|\bippb\b|\bdop-/i],
  ['AIRTEL', /airtel payments|airbnk/i], ['JIO', /jio payments|jiopbs/i], ['SLICE', /\bslice\b|slcbnk|slceit/i], ['JUPITER', /jupiter|\bcsb bank|edge csb/i],
];
export const BANK_NAMES = BANKS.map(([b]) => b);
export const bankOf = (text, from = '') => {
  const body = String(text).replace(/[\w.-]+@[\w.-]+/g, ' ');
  for (const src of [from, body]) for (const [b, re] of BANKS) if (src && re.test(src)) return b;
  return null;
};
// SC: "...and credited to a/c XX0053" / "...debited from a/c no. XXXXXXXX1321": the other side's account.
const CP = /(?:credited to|debited from)\s+a\/c\s*(?:no\.?\s*)?[x*]*(\d{3,6})/i;

export const idOf = t => (t.ref ? `upi:${t.ref}:${t.dir}` : `h:${t.acct}|${t.date}|${t.dir}|${t.amt}`);

// OTPs, collect requests, mandate notices, balance-only alerts: not transactions
export const isNoise = text => { const s = String(text).normalize('NFKC'); return SKIP.test(s) || (BAL_ONLY.test(s) && !DR.test(s) && !CR.test(s)); };

// Banks send from registered headers (AX-HDFCBK); an ordinary phone number writing "debited" is a scam or a prank, and
// the Shortcut forwards any SMS with that word. Such a message stays in Unrecognised and never becomes a transaction.
const PHONE = /^\+?[\d\s()-]{10,}$/;
// Bank alert emails written as labelled fields (Standard Chartered: "UPI Ref. No. : 6338… From VPA : you@oksbi … Payee Name:
// Go Grab Currency: INR Amount: 80.00 … Transaction Status: COMPLETED Transaction Type: DR"). The UPI reference is the one
// the bank's SMS carries, so the SMS and the email of one payment are one transaction (same id), whichever comes first.
// Only the other side's name and UPI ID are kept: your own UPI ID is in every one and would read as a self-transfer.
const LABELS = 'UPI Ref\\.? No\\.?|From VPA|Payer Name|To VPA|Payee Name|Currency|Amount|Remarks|Transaction Date|Transaction Status|Transaction Type|Reason for Failure';
const field = (s, k) => s.match(new RegExp(`\\b(?:${k})\\s*:\\s*(.*?)\\s*(?=\\b(?:${LABELS})\\s*:|\\(|$)`, 'i'))?.[1];
function parseLabelled(s, from, at) {
  const type = field(s, 'Transaction Type'), amt = num(field(s, 'Amount') ?? ''), ref = field(s, 'UPI Ref\\.? No\\.?')?.match(/\d{12}/)?.[0];
  if (!/^(?:DR|CR)\b/i.test(type ?? '') || !amt || !ref) return undefined; // some other kind of message
  const bank = bankOf(s, from), dr = /^DR/i.test(type);
  if (!bank || !/^(?:completed|success)/i.test(field(s, 'Transaction Status') ?? 'completed')) return null;
  const name = field(s, dr ? 'Payee Name' : 'Payer Name'), vpa = field(s, dr ? 'To VPA' : 'From VPA');
  const t = { date: parseDate(field(s, 'Transaction Date') ?? '') || localDate(at), amt, dir: dr ? 'dr' : 'cr', acct: `${bank}-?`,
    desc: cleanDesc(name || vpa || 'UPI'), ref, raw: ['UPI', ref, name, vpa].filter(Boolean).join('/'), src: 'email', at, updatedAt: Date.now() };
  return { ...t, id: idOf(t) };
}

export function parseSms(text, from = '', at = Date.now()) {
  if (PHONE.test(String(from ?? '').trim())) return null;
  const s = String(text).normalize('NFKC').replace(/\s+/g, ' ').trim(); // NFKC: 𝗌𝗉𝖾𝗇𝗍 (styled letters some banks use) → spent
  const labelled = parseLabelled(s, from, at);
  if (labelled !== undefined) return labelled;
  const amt = s.match(AMT), bank = bankOf(s, from);
  let dr = s.search(DR), cr = s.search(CR);
  if (dr < 0 && cr < 0) dr = s.search(DR2);
  if (SKIP.test(s) || !amt || (dr < 0 && cr < 0) || !bank) return null;
  const fx = s.search(FX);
  if (fx >= 0 && fx < s.search(AMT)) return null; // foreign-currency spend: left for you in "Unrecognised"
  const out = OUT.test(s);
  if (out) { dr = 0; cr = -1; }
  const acctNo = out ? undefined : s.match(ACC)?.[1], card = !acctNo && !out && s.match(CARD)?.[1];
  const t = {
    date: parseDate(s) || localDate(at),
    amt: num(amt[1]),
    dir: cr < 0 || (dr >= 0 && dr < cr) ? 'dr' : 'cr',
    acct: card ? `${bank}-CARD${card}` : `${bank}-${acctNo ?? '?'}`,
    cp: s.match(CP)?.[1],
    desc: cleanDesc(DESC.map(re => s.match(re)?.[1]).find(Boolean) ?? (s.match(CP) ? 'A/c ' + s.match(CP)[1] : s.slice(0, 40))),
    ref: (m => m?.[1] || m?.[2])(s.match(REF)) || undefined,
    bal: s.match(BAL) ? num(s.match(BAL)[1]) : undefined,
    raw: s, src: 'sms', at, updatedAt: Date.now(),
  };
  if (!t.amt) return null;
  return { ...t, id: idOf(t) };
}

// Credit card statement / bill reminder SMS -> the card's bill: { acct, total, min, due }. Banks word these many ways:
// "Total Amount Due Rs 5,432.10, Min Amt Due Rs 272 … Due Date 05-01-2027", "Total of Rs 12,345 or minimum of Rs 620 is due
// by 15-Jan-27", "Payable by 09/01/2027", "your card bill of Rs 5,000 is due on 05-Jan-27".
const MONEY = '\\D{0,15}?(?:rs\\.?|inr|₹)\\s*([\\d,]+(?:\\.\\d+)?)';
export function parseCardBill(text, from = '', at = Date.now()) {
  if (PHONE.test(String(from ?? '').trim())) return null;
  const s = String(text).normalize('NFKC').replace(/\s+/g, ' ');
  if (!/\bdue\b|payable by/i.test(s) || /\botp\b|\bemi\b|\bloan\b/i.test(s)) return null;
  const card = s.match(CARD)?.[1], bank = bankOf(s, from);
  if (!card || !bank || /\bdebit card\b/i.test(s)) return null;
  const amt = re => (m => m && num(m[1]))(s.match(new RegExp(re + MONEY, 'i')));
  const min = amt('\\bmin(?:imum)?\\.?(?: amount| amt\\.?)?(?: due| of)');
  const total = amt('\\b(?:total (?:amount |amt\\.? )?(?:due|outstanding)|total of|(?:card )?bill of|outstanding of)') ?? [...s.matchAll(new RegExp(AMT, 'gi'))].map(m => num(m[1])).find(n => n !== min);
  const due = parseDate(s.match(/(?:due (?:date|by|on)|payable by|pay by)\W{0,3}(.{6,24})/i)?.[1] ?? '');
  return total && due ? { acct: `${bank}-CARD${card}`, total, min, due, at } : null;
}

export function parseCsv(text) {
  const rows = [];
  let row = [], f = '', q = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (q) { if (c !== '"') f += c; else if (text[i + 1] === '"') { f += '"'; i++; } else q = false; }
    else if (c === '"') q = true;
    else if (c === ',') { row.push(f); f = ''; }
    else if (c === '\n' || c === '\r') { if (c === '\r' && text[i + 1] === '\n') i++; row.push(f); rows.push(row); row = []; f = ''; }
    else f += c;
  }
  if (f || row.length) { row.push(f); rows.push(row); }
  return rows;
}

// Finds the header row by its Date / Withdrawal / Deposit columns, so ICICI and SC layouts both work.
// Shared by every statement format. rows: [{ date, amt, dir, raw, bal }], in file order.
function toTxns(rows, acct) {
  const batch = Math.random().toString(36).slice(2, 10); // one per imported file
  if (rows.length > 1 && rows[0].date > rows.at(-1).date) rows = [...rows].reverse(); // make oldest-first
  const seen = {};
  return rows.map((r, i) => {
    const ref = (m => m?.[1] || m?.[2])(r.raw.match(REF)) || undefined;
    const t = { ...r, acct, desc: cleanDesc(r.raw), ref, cp: r.raw.match(/\b\d{9,18}\b/g)?.find(n => n !== ref), src: 'stmt',
      at: Date.parse(r.date) + i, batch, updatedAt: Date.now() }; // + i keeps same-day order for running balances
    const id = idOf(t), n = (seen[id] = (seen[id] || 0) + 1); // identical rows in one file are distinct txns
    return { ...t, id: n > 1 ? `${id}#${n}` : id };
  });
}

// Standard Chartered online banking → Account transactions → download (.txt): fixed width, newest first.
export function parseScTxt(text) {
  const no = text.match(/a\/c\s+(\d{6,})/i)?.[1];
  if (!no) throw new Error('No account number in the SC export header');
  const rows = [];
  for (const line of text.split(/\r?\n/)) {
    const m = line.match(/^(\d{2}\/\d{2}\/\d{4})\s+(.*?)[ \t]+INR([ \t]+[\d,]+\.\d{2})[ \t]+([\d,]+\.\d{2})\s*$/);
    // Deposit and Withdrawal are right-aligned columns: an amount ending early is a deposit.
    if (m) rows.push({ date: parseDate(m[1]), raw: m[2].trim(), amt: num(m[3]), dir: m[3].length < 38 ? 'cr' : 'dr', bal: num(m[4]) });
  }
  // Cross-check direction against the running balance wherever the previous (older) row is known.
  for (let i = rows.length - 2; i >= 0; i--) {
    const d = +(rows[i].bal - rows[i + 1].bal).toFixed(2);
    if (Math.abs(Math.abs(d) - rows[i].amt) < 0.005) rows[i].dir = d > 0 ? 'cr' : 'dr';
  }
  return toTxns(rows, 'SC-' + no.slice(-4));
}

// Any supported statement file. CSV needs the account; the SC export names its own.
// Any supported text statement. SC's online banking gives the same data as .txt (fixed width) or .csv; both name their account.
export function parseStatementFile(text, acct) {
  if (!/account transactions shown/i.test(text)) return parseStatement(text, acct);
  if (!/^\s*date,transaction,/im.test(text)) return parseScTxt(text);
  const no = text.match(/a\/c[\s,']+(\d{6,})/i)?.[1]; // "Supervalue Savings a/c,'99912344567,INR,…"
  return parseStatement(text, acct || (no && 'SC-' + no.slice(-4)));
}
export const parseStatement = (text, acct) => parseRows(parseCsv(text.replace(/^﻿/, '')), acct);

// Rows from a CSV or an .xls (see xls.js). The header row is found by its Date / Withdrawal / Deposit columns.
export function parseRows(rows, acct) {
  rows = rows.map(r => r.map(c => String(c ?? '').trim()));
  // the account holder's name ("9999…1321 ( INR )  - JOHN DOE"), so self-transfers can be recognised by name
  const holder = rows.flat().map(c => c.match(/^\d{6,}\s*\(\s*[a-z]{3}\s*\)\s*-\s*(.+)$/i)?.[1]).find(Boolean)?.trim();
  if (!acct && rows.slice(0, 8).some(r => r.some(c => /detailed statement/i.test(c)))) { // ICICI: "Account Number | 1032…1321 ( INR ) - NAME"
    const no = rows.flat().join(' ').match(/account number\s+(\d{6,})/i)?.[1];
    if (no) acct = 'ICICI-' + no.slice(-4);
  }
  const h = rows.findIndex(r => r.some(c => /date/i.test(c)) && r.some(c => /withdraw|debit/i.test(c)) && r.some(c => /deposit|credit/i.test(c)));
  if (h < 0) throw new Error('No header row with Date / Withdrawal / Deposit columns found');
  const H = rows[h].map(c => c.toLowerCase()), col = re => H.findIndex(c => re.test(c));
  const di = [/transaction date|txn date|tran date/, /date/].map(col).find(i => i >= 0);
  const de = col(/remark|narration|description|particular|details|^transaction$/), wi = col(/withdraw|debit/), ci = col(/deposit|credit/), bi = col(/balance/);
  if (!acct) throw new Error('Pick the account this statement belongs to');
  const out = [];
  for (const r of rows.slice(h + 1)) {
    const date = parseDate(r[di] || ''), w = num(r[wi]), c = num(r[ci]);
    if (!date || (!w && !c)) continue; // footers, opening-balance lines
    out.push({ date, amt: w || c, dir: w ? 'dr' : 'cr', raw: r[de] || '', bal: bi >= 0 ? num(r[bi]) : undefined });
  }
  return Object.assign(toTxns(out, acct), { holder });
}

// Consolidated Account Statement (CDSL / NSDL CAS PDF, as text from pdf.js) -> holdings as on its date.
// A holding line is an ISIN followed, before the next ISIN, by units and price whose product is the value (an amount
// invested may sit between them). Transaction rows never multiply out, so they are skipped. The last line per ISIN and
// demat account wins: holdings tables come after the transactions.
const ISIN = /\bIN[EF][A-Z0-9]{9}\b/g;
export function parseCas(text) {
  const s = String(text).replace(/\s+/g, ' ');
  const date = parseDate(s.match(/\bas on\s+(\d{1,2}[-\/ ][\w]{2,3}[-\/ ]\d{4})/i)?.[1] ?? '') ?? undefined;
  const mfStart = s.search(/mutual fund units held|mutual fund folios \(f\)/i);
  const names = {}; // MF: "ABC1 - Example Flexi Cap Fund - Direct Plan ISIN : INF000A01AB1"
  for (const m of s.matchAll(/(?:^|\s)[A-Z0-9]{2,8} - ([^:]{8,160}?)\s*ISIN\s*:\s*(IN[EF][A-Z0-9]{9})/g)) names[m[2]] ??= m[1];
  const hits = [...s.matchAll(ISIN)], out = new Map();
  // demat accounts, found once (looking back from every holding was quadratic in the PDF's length)
  const dps = [...s.matchAll(/DP Name\s*:\s*([^:]{1,200}?)\s+(?:DP |BO |CLIENT |Email|$)/gi)].map(d => [d.index, d[1].trim()]);
  hits.forEach((m, k) => {
    const end = Math.min(hits[k + 1]?.index ?? s.length, m.index + 700), win = s.slice(m.index + 12, end);
    const toks = win.split(' '), nums = toks.map(t => (/^[\d,]*\.?\d+$/.test(t) && /\d/.test(t) ? num(t) : null));
    for (let i = 0; i + 2 < nums.length; i++) {
      const [q, p] = [nums[i], nums[i + 1]];
      if (!(q > 0 && p > 0)) continue;
      const j = [i + 2, i + 3].find(j => nums[j] > 0 && Math.abs(q * p - nums[j]) <= Math.max(1, nums[j] * 0.002));
      if (j == null) continue;
      const dp = m.index < mfStart || mfStart < 0 ? dps.findLast(([at]) => at < m.index)?.[1] : undefined;
      const words = toks.slice(0, i).join(' ').split('#')[0].replace(/\b(?:equity shares|new equity|with face value)\b.*$/i, '').trim();
      const name = (names[m[0]] ?? (/[a-z]{3}/i.test(words.replace(/\bdirect|regular\b/gi, '')) ? words : m[0])).replace(/\s*\(formerly[^)]*\)/i, '').trim();
      out.set(`${m[0]}|${dp ?? ''}`, { isin: m[0], type: m[0][2] === 'F' ? 'mf' : 's', name, qty: q, price: p, value: nums[j], ...(j === i + 3 ? { invested: nums[i + 2] } : {}), ...(dp ? { dp } : {}) });
      break;
    }
  });
  const total = s.match(/total portfolio value[^\d]{0,40}([\d,]+\.\d{2})/i)?.[1]; // the statement's own total, to check against
  return { date, total: total ? num(total) : undefined, holdings: [...out.values()] };
}

// Adds unless already present. Same key from another source (SMS vs statement) or same text = same transaction.
// ponytail: two genuinely identical no-reference txns from one source on one day are kept as id#2, id#3...
// "ICICI-1321" from a statement and "ICICI-321" from SMS are the same account: use the one you already have.
// anyBank: a UPI app's alert (e.g. "Dear SBI User, your A/c X4567…") about an account you hold at another bank is that account.
export function resolveAcct(acct, known, anyBank = false) {
  const [bank, d] = acct.split('-'), digits = k => k.split('-')[1];
  if (d === '?') { const mine = known.filter(k => k.startsWith(bank + '-') && /^\d{3,}$/.test(digits(k))); return mine.length === 1 ? mine[0] : acct; } // a message that names no account
  const same = k => k !== acct && /^\d{3,}$/.test(digits(k)) && /^\d{3,}$/.test(d) && (d.endsWith(digits(k)) || digits(k).endsWith(d));
  return known.find(k => k.startsWith(bank + '-') && same(k)) ?? (anyBank && known.filter(same).length === 1 ? known.find(same) : acct);
}

export function addTxn(txns, t) {
  // Statement rows without a UPI reference (ICICI's export has none) can't match SMS by id: match by account, direction,
  // amount and date (±1 day), each SMS claimed by one row only.
  if (t.src === 'stmt' && !t.ref) {
    const day = 864e5, c = Object.values(txns).find(o => o.src !== 'stmt' && (!o.stmt || o.stmt === t.id) && o.acct === t.acct && o.dir === t.dir
      && Math.abs(o.amt - t.amt) < 0.005 && Math.abs(Date.parse(o.date) - Date.parse(t.date)) <= day);
    if (c) {
      // the statement's order is the bank's real order: take its position (and balance) so running balances line up
      Object.assign(c, { stmt: t.id, at: t.at, updatedAt: Date.now() }, t.bal != null ? { bal: t.bal } : {});
      return false;
    }
  }
  for (let id = t.id, n = 1; ; id = `${t.id}#${++n}`) {
    const old = txns[id];
    if (!old) { txns[id] = { ...t, id }; return true; }
    // ponytail: same date/amount/account in two different files = same transaction; repeats inside one file stay separate
    const otherFile = t.src === 'stmt' && old.src === 'stmt' && t.batch && old.batch !== t.batch && old.claimedBy !== t.batch;
    if (old.src !== t.src || old.raw === t.raw || (t.ref && old.ref === t.ref) || otherFile) {
      if (t.batch) old.claimedBy = t.batch;
      // Same transaction seen again: keep the original, but take the statement's balance and payee name (SC SMS has neither).
      if (t.src === 'stmt') Object.assign(old, { at: t.at, updatedAt: Date.now() }, t.bal != null ? { bal: t.bal } : {});
      if ((t.src === 'stmt' || t.src === 'email') && /^A\/c \d+$/.test(old.desc) && t.desc && !vague(t.desc, t.raw)) Object.assign(old, { desc: t.desc, updatedAt: Date.now() });
      return false;
    }
  }
}

// Rules are [test(t, text), category]. Order: sender regexes > which account a non-UPI credit landed in > merchant rules.
export function buildRules(s) {
  const rx = (r, c) => { try { const x = new RegExp(r, 'i'); return r && c ? [[(t, text) => x.test(text), c]] : []; } catch { return []; } };
  // Salary-style transfers (NEFT/IMPS/RTGS, i.e. not UPI) into the stipend / contract bank.
  const bank = b => t => !!b && t.dir === 'cr' && String(t.acct).startsWith(b + '-') && !/\bupi\b|\bcash\b|\bcam\b|\bcdm\b|\bnach\b|dividend|\bint\.?\s?pd\b|interest|refund|reversal|cashback|reject|zerodha|monarch|nsdl|broking/i.test(`${t.desc} ${t.raw || ''}`);
  return [
    ...rx(s.selfMatch, 'Transfer').map(r => [...r, 'base']), // your own name as banks print it: money to/from yourself
    ...rx(s.stipendMatch, 'Income:Stipend'),
    ...rx(s.contractMatch, 'Income:Contract'),
    [bank(s.stipendMatch ? '' : s.stipendBank), 'Income:Stipend', 'base'], // guess only while no sender is named
    [bank(s.contractMatch ? '' : s.contractBank), 'Income:Contract', 'base'],
    // The SIP: exact SIP amount, from the SIP bank, within 2 days of the SIP day (ICICI shows it only as "BIL*BPAY*…").
    [t => !!+s.sipAmount && t.dir === 'dr' && String(t.acct).startsWith(s.sipBank + '-') && t.amt === +s.sipAmount && Math.abs(+t.date.slice(8) - s.sipDay) <= 2, 'Invest:MF', 'base'],
    ...(ownRules(s) + '\n' + BUILTIN_RULES).split('\n').flatMap(l => rx(...l.split('=>').map(x => x.trim()))),
  ];
}

// "SWIGGY", "Swiggy Ltd 2" -> "swiggy", "swiggy ltd"; VPAs kept whole. Key for learned categories.
// Long digit runs (reference numbers) dropped; short ones kept so "A/c 0053" and "A/c 0051" stay different payees.
export const merchantKey = desc => String(desc ?? '').toLowerCase().replace(/\d{5,}/g, ' ').replace(/[^a-z0-9@.]+/g, ' ').trim();
// Built-in Indian merchant list: first match wins, so specific lines come first (Instamart is groceries before Swiggy is food).
export const BUILTIN_RULES = `\\batm\\b|cash withdrawal|cash wdl|\\bcwdr?\\b|nfs ?cash|\\bnfs\\b => Cash
credit ?card (?:bill|payment)|card ?bill|\\bcc ?(?:bill|payment)|\\bcred\\b|cred ?club|\\bcheq\\b|sbi ?card|\\bonecard\\b|slice ?bill => Transfer
bse ?star|mf utilit|mirae|ppfas|parag parikh|\\bmf\\b|\\bcams\\b|kfin|mutual fund => Invest:MF
zerodha|monarch|indian clearing|\\biccl\\b|nse clearing|upstox|groww|angel ?one|\\bdhan\\b => Invest:Stocks
emergency => Invest:Emergency
\\bmovies?\\b|netflix|spotify|hotstar|jiocinema|prime ?video|youtube|apple\\.com|google ?play|bookmyshow|\\bpvr\\b|inox|district|steam|playstation|sonyliv|zee5|gaana => Entertainment
\\bmini ?mart\\b|\\bmart\\b|general store|provision|blinkit|grofers|zepto|instamart|bigbasket|bbnow|dmart|avenue supermarts|jiomart|reliance (fresh|smart|retail)|more retail|spencer|nature.?s basket|grocer|kirana|supermarket|milkbasket|country delight|dunzo => Groceries
swiggy|zomato|eatsure|almond house|go ?grab|vending|juice|\\bjui\\b|\\btea\\b|tiffin|\\bhotel\\b|bhavan|sweets|snacks|bakers|domino|pizza|mc ?donald|\\bkfc\\b|burger|subway|starbucks|\\bchai|cafe|coffee|restaurant|dhaba|bakery|biryani|haldiram|barbeque|canteen|mess\\b => Food
irctc|makemytrip|goibibo|cleartrip|yatra|ixigo|redbus|abhibus|indigo|interglobe|air ?india|akasa|spicejet|\\boyo\\b|airbnb|booking\\.com|agoda|zostel => Travel
uber|\\bola\\b|olacabs|rapido|namma ?yatri|blusmart|metro|dmrc|bmrc|fastag|petrol|fuel|\\bhpcl\\b|\\bbpcl\\b|\\biocl\\b|indian ?oil|parking => Transport
airtel|\\bjio\\b|vodafone|\\bvi\\b|bsnl|act fibernet|hathway|electricity|bescom|tata ?power|msedcl|\\bbses\\b|tneb|indane|bharat ?gas|broadband|recharge|postpaid|\\bdth\\b|tata ?play|insurance|\\blic\\b => Bills
udemy|coursera|unacademy|byju|upgrad|college|university|school|tuition|\\bexam|\\bfees?\\b|kindle => Education
apollo|pharmeasy|\\b1mg\\b|netmeds|medplus|pharmacy|chemist|hospital|clinic|diagnostic|practo|cult\\.?fit|\\bgym\\b => Health
amazon|flipkart|myntra|ajio|meesho|nykaa|tata ?cliq|croma|reliance digital|decathlon|ikea|lenskart|snapdeal => Shopping
\\brent\\b|landlord|nobroker|\\bpg\\b|hostel => Rent
\\bgifts?\\b|ferns ?n ?petals|\\bigp\\b|archies => Gifts`;
// Settings used to store a full copy of the built-in list; such a copy is ignored so built-in improvements reach you.
export const ownRules = s => (/swiggy\|zomato/.test(s?.rules || '') ? '' : s?.rules || '');

const TWO_WAY = new Set(['Transfer', 'Lending', 'Pass-through']);
// Income:* only for credits; investing goes both ways (funding a trading account / a payout back from it)
const fits = (c, t) => TWO_WAY.has(c) || c.startsWith('Invest:') || c.startsWith('Income:') === (t.dir === 'cr');

// Order: what you taught it (learned) > rules. Rules see the merchant name + any UPI VPA, never bank boilerplate.
// What you taught about this payee, also when a bank cut the name short ("RICHARD RO" in ICICI's export = "Richard Roe Junior").
// Entries are { cat } for shops and services, { friend: true } for people you lend to / split with.
export function taught(t, learned = {}) {
  const key = merchantKey(t.desc);
  // own keys only: a payee called "constructor" must not find Object.prototype's
  let l = (Object.hasOwn(learned, key) ? learned[key] : undefined) ?? (key.length >= 8 ? Object.entries(learned).find(([k, v]) => !v.deleted && k.length >= 8 && (k.startsWith(key) || key.startsWith(k)))?.[1] : undefined);
  if (l?.cat === 'Friends') l = { ...l, friend: true }; // briefly a category; now a property of the payee
  return l && !l.deleted ? l : null;
}
// Statement rows saved before a parser fix keep their old reading; UPI reversals are re-read so they pair with their payment.
export const reread = t => (t.src === 'stmt' && /^upi\/rev\//i.test(t.raw || '') ? { ...t, desc: cleanDesc(t.raw), ref: (m => m?.[1] || m?.[2])(t.raw.match(REF)) || t.ref } : t);

export const isFriend = (t, learned) => !!taught(t, learned)?.friend;
// Cash paid into your account (a deposit machine / branch): whose money it was can't be told from the message, so it's asked.
export const isCashIn = t => t.dir === 'cr' && /\bcash\b|\bcam\b|\bcdm\b|cash ?dep/i.test(`${t.desc} ${t.raw || ''}`);

// The bank didn't say who this was: only a bank's name ("YES BANK"), a masked UPI ID ("XX8885@ptyes"), or a bare code
// ("BIL*BPAY*0042"). Nothing to learn from, so these are asked about one payment at a time.
export const vague = (d, raw = '') => {
  const s = String(d ?? '').trim();
  if (/^a\/c \d+$/i.test(s)) return false; // SC: "paid to a/c XX0053" is a stable payee
  if (/(?:^|[^\w.])(?!xx)[a-z][\w.-]*@[a-z]+/i.test(raw)) return false; // an unmasked UPI ID names the payee
  return !s || /^x{2,}/i.test(s) || !/[a-z]{3}/i.test(s) || (!/\s/.test(s) && /\d/.test(s))
    || /^(?:[a-z.]+\s){0,3}(?:bank|bk)(?:\s(?:ltd|limited))?\.?$/i.test(s) || /^(?:na|n\/a|upi|neft|imps|payment|transfer)$/i.test(s);
};

export function categorise(t, rules, learned = {}) {
  const unknown = t.dir === 'cr' ? 'Income:Other' : 'Other';
  if (vague(t.desc, t.raw)) { for (const [test, c, base] of rules) if (base && fits(c, t) && test(t, '')) return c; return unknown; }
  const l = taught(t, learned);
  if (l?.friend) return unknown; // a friend: what it was for is asked per payment
  if (l && fits(l.cat, t)) return l.cat;
  // payee name + UPI ID only: never bank boilerplate, never your own UPI note ("movie" says why you paid, not whom)
  const text = `${t.desc} ${(t.raw || '').match(/[\w.-]+@[a-z]+/gi)?.join(' ') ?? ''}`;
  for (const [test, c] of rules) if (fits(c, t) && test(t, text)) return c;
  return t.dir === 'cr' ? 'Income:Other' : 'Other';
}
