// Text out of a PDF, for statements such as the CDSL / NSDL CAS. Reads what statement PDFs use: Flate streams, object
// streams, fonts with ToUnicode maps, form XObjects, and password protection (RC4 / AES-128 / AES-256: emailed statements
// are locked with your PAN or date of birth). Loaded only when a PDF is imported. Tested in test/cas.test.mjs.
// ponytail: text comes out in drawing order, one line per positioning step; callers match loosely on whitespace.

const latin1 = b => { let s = ''; for (let i = 0; i < b.length; i += 8192) s += String.fromCharCode(...b.subarray(i, i + 8192)); return s; };
// PDFs arrive from strangers too (any mail can claim to be from a bank), so reading one has hard limits: a crafted file
// must fail with a message, never freeze or exhaust the app. LIMIT: decompressed bytes and parsing steps per PDF.
const LIMIT = { bytes: 64e6, steps: 5e6 }, tooBig = () => new Error("This PDF is too large or complex to read");
// Some writers leave bytes after the compressed data; keep what came out before the error.
async function inflate(b, room) {
  const r = new Blob([b]).stream().pipeThrough(new DecompressionStream('deflate')).getReader(), parts = [];
  try { for (let c; !(c = await r.read()).done;) { if ((room.bytes -= c.value.length) < 0) { r.cancel(); throw tooBig(); } parts.push(c.value); } }
  catch (e) { if (room.bytes < 0) throw e; }
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  parts.reduce((i, p) => (out.set(p, i), i + p.length), 0);
  return out;
}

// Value of /Key in a dictionary's text: a nested << >>, an [ array ], a reference "12 0 R", a /Name or a number.
function get(dict, key) {
  const m = new RegExp(`/${key}(?![\\w.#-])\\s*`).exec(dict ?? '');
  if (!m) return null;
  const i = m.index + m[0].length;
  if (dict.startsWith('<<', i)) {
    for (let j = i, d = 0; j < dict.length; j++) { // strings skipped whole: "<…CAFE>>>" ends a hex string, then the dict
      if (dict.startsWith('<<', j)) { d++; j++; } else if (dict.startsWith('>>', j)) { if (!--d) return dict.slice(i + 2, j); j++; }
      else if (dict[j] === '<' || dict[j] === '(') j = Math.max(j, pdfString(dict, j)[1] - 1);
    }
  }
  if (dict[i] === '[') return dict.slice(i + 1, dict.indexOf(']', i));
  return dict.slice(i).match(/^(?:\d+\s+\d+\s+R\b|\/?[^\s/<>[\]()]+)/)?.[0] ?? null;
}
// A PDF string at s[i], "(text with \\escapes)" or "<hex>": [its bytes as a latin1 string, the index just after it]
function pdfString(s, i) {
  if (s[i] === '<') { const e = s.indexOf('>', i) < 0 ? s.length : s.indexOf('>', i), h = s.slice(i + 1, e).replace(/\s/g, ''); return [(h.length % 2 ? h + '0' : h).replace(/../g, x => String.fromCharCode(parseInt(x, 16))), e + 1]; }
  let depth = 1, r = '';
  for (i++; i < s.length && depth; i++) {
    const c = s[i];
    if (c === '\\') {
      const n = s[++i], esc = { n: '\n', r: '\r', t: '\t', b: '\b', f: '\f' }[n];
      if (esc) r += esc;
      else if (/[0-7]/.test(n)) { const o = s.slice(i).match(/^[0-7]{1,3}/)[0]; r += String.fromCharCode(parseInt(o, 8) & 255); i += o.length - 1; }
      else if (n === '\r' || n === '\n') { if (n === '\r' && s[i + 1] === '\n') i++; }
      else r += n;
    } else if (c === '(') { depth++; r += c; } else if (c === ')') { if (--depth) r += c; } else r += c;
  }
  return [r, i];
}
const strOf = (dict, key) => { const m = new RegExp(`/${key}\\s*(?=[(<])`).exec(dict ?? ''); return m ? pdfString(dict, m.index + m[0].length)[0] : null; };

// ---- password protection (the PDF "Standard" security handler) ----
const bytesOf = s => Uint8Array.from(s, c => c.charCodeAt(0) & 255);
const cat = (...a) => { const o = new Uint8Array(a.reduce((n, x) => n + x.length, 0)); a.reduce((i, x) => (o.set(x, i), i + x.length), 0); return o; };
const same = (a, b) => a.length === b.length && a.every((x, i) => x === b[i]);
const PAD = bytesOf(String.fromCharCode(...'28bf4e5e4e758a4164004e56fffa01082e2e00b6d0683e802f0ca9fe6453697a'.match(/../g).map(h => parseInt(h, 16))));
function md5(data) { // RFC 1321, for the older (RC4 / AES-128) handlers; WebCrypto has no MD5
  const K = Array.from({ length: 64 }, (_, i) => Math.floor(Math.abs(Math.sin(i + 1)) * 2 ** 32) >>> 0);
  const R = [7, 12, 17, 22, 5, 9, 14, 20, 4, 11, 16, 23, 6, 10, 15, 21];
  const n = ((data.length + 8) >> 6) + 1, w = new Uint32Array(n * 16);
  for (let i = 0; i < data.length; i++) w[i >> 2] |= data[i] << ((i % 4) * 8);
  w[data.length >> 2] |= 0x80 << ((data.length % 4) * 8);
  w[n * 16 - 2] = (data.length * 8) >>> 0; w[n * 16 - 1] = Math.floor(data.length / 2 ** 29);
  let [a0, b0, c0, d0] = [0x67452301, 0xefcdab89, 0x98badcfe, 0x10325476];
  for (let j = 0; j < n * 16; j += 16) {
    let [a, b, c, d] = [a0, b0, c0, d0];
    for (let i = 0; i < 64; i++) {
      const r = i >> 4, f = [(b & c) | (~b & d), (d & b) | (~d & c), b ^ c ^ d, c ^ (b | ~d)][r], g = [i, 5 * i + 1, 3 * i + 5, 7 * i][r] % 16;
      const x = (a + f + K[i] + w[j + g]) >>> 0, s = R[r * 4 + (i % 4)];
      [a, d, c, b] = [d, c, b, (b + ((x << s) | (x >>> (32 - s)))) >>> 0];
    }
    [a0, b0, c0, d0] = [(a0 + a) >>> 0, (b0 + b) >>> 0, (c0 + c) >>> 0, (d0 + d) >>> 0];
  }
  return new Uint8Array(new Uint32Array([a0, b0, c0, d0]).buffer);
}
function rc4(key, data) {
  const S = Uint8Array.from({ length: 256 }, (_, i) => i), out = new Uint8Array(data.length);
  for (let i = 0, j = 0; i < 256; i++) { j = (j + S[i] + key[i % key.length]) & 255; [S[i], S[j]] = [S[j], S[i]]; }
  for (let k = 0, i = 0, j = 0; k < data.length; k++) { i = (i + 1) & 255; j = (j + S[i]) & 255; [S[i], S[j]] = [S[j], S[i]]; out[k] = data[k] ^ S[(S[i] + S[j]) & 255]; }
  return out;
}
const aesKey = (k, use) => crypto.subtle.importKey('raw', k, 'AES-CBC', false, [use]);
const aesDecrypt = async (k, iv, ct) => new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-CBC', iv }, await aesKey(k, 'decrypt'), ct));
// No-padding AES-CBC (the AES-256 handler's key steps), from WebCrypto's padded mode: encrypt and drop the padding block;
// to decrypt, first append the block that a padded encryption would have ended with.
const aesEncryptRaw = async (k, iv, pt) => new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-CBC', iv }, await aesKey(k, 'encrypt'), pt)).slice(0, pt.length);
const aesDecryptRaw = async (k, iv, ct) => aesDecrypt(k, iv, cat(ct, (await aesEncryptRaw(k, ct.slice(-16), new Uint8Array(16).fill(16)))));
const sha = async (n, d) => new Uint8Array(await crypto.subtle.digest('SHA-' + n, d));
async function hash2B(pw, salt, udata = new Uint8Array()) { // ISO 32000-2, algorithm 2.B
  let k = await sha(256, cat(pw, salt, udata));
  for (let i = 0; ; i++) {
    const one = cat(pw, k, udata), k1 = new Uint8Array(one.length * 64);
    for (let r = 0; r < 64; r++) k1.set(one, r * one.length);
    const e = await aesEncryptRaw(k.slice(0, 16), k.slice(16, 32), k1);
    k = await sha([256, 384, 512][e.slice(0, 16).reduce((a, b) => a + b, 0) % 3], e);
    if (i >= 63 && e.at(-1) <= i - 32) return k.slice(0, 32);
  }
}
// The file key for one of the passwords (or none), then a function that decrypts object n's stream bytes with it.
async function unlocker(enc, id0, passwords) {
  const R = +get(enc, 'R'), aes = /\/AESV[23]\b/.test(enc), O = bytesOf(strOf(enc, 'O') ?? ''), U = bytesOf(strOf(enc, 'U') ?? '');
  for (const p of passwords) {
    let key = null;
    if (R >= 5) {
      const pw = new TextEncoder().encode(p).slice(0, 127), h = (salt, ...rest) => (R === 5 ? sha(256, cat(pw, salt)) : hash2B(pw, salt, ...rest));
      if (same(await h(U.slice(32, 40)), U.slice(0, 32))) key = await aesDecryptRaw(await h(U.slice(40, 48)), new Uint8Array(16), bytesOf(strOf(enc, 'UE') ?? ''));
    } else {
      const n = R === 2 ? 5 : +get(enc, 'V') >= 4 ? 16 : (+get(enc, 'Length') || 40) / 8, P = new Uint8Array(4);
      new DataView(P.buffer).setInt32(0, +get(enc, 'P'), true);
      const pw32 = cat(bytesOf(p.slice(0, 32)), PAD).slice(0, 32), meta = R >= 4 && /\/EncryptMetadata\s+false/.test(enc) ? new Uint8Array(4).fill(255) : new Uint8Array();
      let h = md5(cat(pw32, O.slice(0, 32), P, id0, meta));
      if (R >= 3) for (let i = 0; i < 50; i++) h = md5(h.slice(0, n));
      const k = h.slice(0, n);
      let x = R === 2 ? rc4(k, PAD) : rc4(k, md5(cat(PAD, id0)));
      if (R >= 3) for (let i = 1; i <= 19; i++) x = rc4(k.map(b => b ^ i), x);
      if (same(x.slice(0, R === 2 ? 32 : 16), U.slice(0, R === 2 ? 32 : 16))) key = k;
    }
    if (!key) continue;
    return async (n, g, d) => {
      const k = R >= 5 ? key : md5(cat(key, new Uint8Array([n, n >> 8, n >> 16, g, g >> 8]), aes ? bytesOf('sAlT') : new Uint8Array())).slice(0, Math.min(key.length + 5, 16));
      return aes ? aesDecrypt(k, d.slice(0, 16), d.slice(16)).catch(() => new Uint8Array()) : rc4(k, d);
    };
  }
  return null;
}

const refNo = v => v?.match(/^(\d+)\s+\d+\s+R$/)?.[1];
const refs = v => [...String(v ?? '').matchAll(/(\d+)\s+\d+\s+R/g)].map(m => m[1]);
const named = d => Object.fromEntries([...String(d ?? '').matchAll(/\/([^\s/<>[\]()]+)\s+(\d+)\s+\d+\s+R/g)].map(m => [m[1], m[2]]));

// passwords: tried in order (no password first); a locked PDF none of them opens throws an error saying so.
export async function readPdf(bytes, passwords = []) {
  const src = latin1(bytes), room = { ...LIMIT }, step = (n = 1) => { if ((room.steps -= n) < 0) throw tooBig(); };
  if (!src.startsWith('%PDF')) throw new Error("That file isn't a PDF");
  const objs = {};
  const re = /(\d+)\s+(\d+)\s+obj\b/g;
  for (let m; (m = re.exec(src));) {
    const n = m[1], gen = +m[2], at = re.lastIndex, end = src.indexOf('endobj', at), s = src.indexOf('stream', at);
    if (s < 0 || s > end || end < 0) { objs[n] = { dict: src.slice(at, end < 0 ? undefined : end) }; continue; }
    let d0 = s + 6;
    if (src[d0] === '\r') d0++;
    if (src[d0] === '\n') d0++;
    const dict = src.slice(at, s), len = +(dict.match(/\/Length\s+(\d+)(?!\s+\d+\s+R)/)?.[1] ?? -1);
    let e = len >= 0 && /^\s*endstream/.test(src.slice(d0 + len, d0 + len + 12)) ? d0 + len : src.indexOf('endstream', d0);
    if (e < 0) e = end < 0 ? src.length : end;
    objs[n] = { dict, gen, raw: bytes.subarray(d0, e) };
    re.lastIndex = e;
  }
  let unlock = null;
  const encRef = [...src.matchAll(/\/Encrypt\s+(\d+)\s+\d+\s+R/g)].at(-1)?.[1], inline = [...src.matchAll(/\/Encrypt\s*<</g)].at(-1);
  if (encRef || inline) {
    const enc = encRef ? objs[encRef]?.dict : get(src.slice(inline.index), 'Encrypt');
    const id = [...src.matchAll(/\/ID\s*\[\s*(?=[(<])/g)].at(-1), id0 = id ? bytesOf(pdfString(src, id.index + id[0].length)[0]) : new Uint8Array();
    if (!/\/Filter\s*\/Standard/.test(enc ?? '')) throw new Error("This PDF is protected in a way I can't open");
    unlock = await unlocker(enc, id0, ['', ...passwords]);
    if (!unlock) throw new Error('This PDF is locked with a password. Add it in Settings → Statement passwords (for a CAS: your PAN in capitals).');
    if (encRef) delete objs[encRef]; // its strings aren't encrypted
  }
  const data = async n => {
    const o = objs[n];
    if (!o?.raw) return '';
    if (o.text == null) {
      const raw = unlock && !/\/Type\s*\/XRef/.test(o.dict) ? await unlock(+n, o.gen, o.raw) : o.raw;
      o.text = /FlateDecode/.test(o.dict) ? latin1(await inflate(raw, room)) : /\/Filter/.test(o.dict) ? '' : latin1(raw);
    }
    return o.text;
  };
  for (const [n, o] of Object.entries(objs)) { // objects packed inside object streams
    if (!/\/Type\s*\/ObjStm/.test(o.dict)) continue;
    const s = await data(n), first = +get(o.dict, 'First'), head = s.slice(0, first).trim().split(/\s+/).map(Number);
    for (let i = 0; i < head.length; i += 2) objs[head[i]] ??= { dict: s.slice(first + head[i + 1], i + 3 < head.length ? first + head[i + 3] : undefined) };
  }
  const dictOf = v => (refNo(v) ? objs[refNo(v)]?.dict : v) ?? '';

  const fonts = {};
  async function font(n) {
    if (fonts[n]) return fonts[n];
    const d = objs[n]?.dict ?? '', map = {}, cm = refNo(get(d, 'ToUnicode'));
    const u = h => String.fromCharCode(...(h.match(/.{1,4}/g) ?? []).map(x => parseInt(x, 16)));
    if (cm) {
      const s = await data(cm);
      const blocks = w => s.split('begin' + w).slice(1).map(b => b.split('end' + w)[0]);
      for (const b of blocks('bfchar')) for (const [, k, v] of b.matchAll(/<([\da-f]+)>\s*<([\da-f]*)>/gi)) { step(); map[parseInt(k, 16)] = u(v); }
      for (const b of blocks('bfrange')) {
        for (const [, a, z, v] of b.matchAll(/<([\da-f]+)>\s*<([\da-f]+)>\s*(<[\da-f]*>|\[[^\]]*\])/gi)) {
          const lo = parseInt(a, 16), list = v.startsWith('[') && [...v.matchAll(/<([\da-f]*)>/gi)].map(x => x[1]);
          for (let c = lo; c <= parseInt(z, 16) && c - lo < 65536; c++) {
            step();
            if (list) map[c] = u(list[c - lo] ?? '');
            else { const t = u(v.slice(1, -1)); map[c] = t.slice(0, -1) + String.fromCharCode(t.charCodeAt(t.length - 1) + c - lo); }
          }
        }
      }
    }
    return (fonts[n] = { two: /\/Type0\b/.test(d), map });
  }
  const decode = (f, s) => {
    let out = '';
    for (let i = 0; i < s.length; i += f?.two ? 2 : 1) {
      const c = f?.two ? (s.charCodeAt(i) << 8) | s.charCodeAt(i + 1) : s.charCodeAt(i);
      out += f?.map[c] ?? (f?.two ? '' : String.fromCharCode(c));
    }
    return out;
  };

  // A content stream's operators, in order; text goes out, one line per move to a new line.
  async function run(content, resDict, depth = 0) {
    const fontRefs = named(dictOf(get(resDict, 'Font'))), xo = named(dictOf(get(resDict, 'XObject')));
    let out = '', f = null, lastY = null;
    const stack = [], at = { i: 0 }, s = content;
    while (at.i < s.length) {
      step();
      const c = s[at.i];
      if (/\s/.test(c)) { at.i++; continue; }
      if (c === '%') { const e = s.indexOf('\n', at.i); at.i = e < 0 ? s.length : e; continue; }
      if (c === '(' || (c === '<' && s[at.i + 1] !== '<')) { const [v, e] = pdfString(s, at.i); stack.push({ s: v }); at.i = e; continue; }
      if (c === '<' || c === '>') { at.i += 2; continue; } // << >> of a marked-content dictionary
      if (c === '[') { stack.push('['); at.i++; continue; }
      if (c === ']') { const k = stack.lastIndexOf('['); stack.push({ a: stack.splice(k).slice(1) }); at.i++; continue; }
      const tok = s.slice(at.i).match(/^\/?[^\s/<>[\]()%{}]+/)?.[0] ?? s[at.i];
      at.i += tok.length;
      if (tok[0] === '/' || /^[+-]?[\d.]+$/.test(tok)) { stack.push(tok[0] === '/' ? tok.slice(1) : +tok); continue; }
      const nl = () => { if (out && !out.endsWith('\n')) out += '\n'; };
      if (tok === 'BI') { const e = s.indexOf('EI', s.indexOf('ID', at.i)); at.i = e < at.i ? s.length : e + 2; } // inline image: skip its bytes
      else if (tok === 'BT') { nl(); lastY = null; }
      else if (tok === 'Tf') f = fontRefs[stack.at(-2)] ? await font(fontRefs[stack.at(-2)]) : null;
      else if (tok === 'Td' || tok === 'TD') { if (stack.at(-1) !== 0) nl(); else out += ' '; }
      else if (tok === 'Tm') { const y = stack.at(-1); if (lastY != null && Math.abs(y - lastY) > 0.5) nl(); else if (lastY != null) out += ' '; lastY = y; }
      else if (tok === 'T*') nl();
      else if (tok === 'Tj' || tok === "'" || tok === '"') { if (tok !== 'Tj') nl(); out += decode(f, stack.at(-1)?.s ?? ''); }
      else if (tok === 'TJ') for (const x of stack.at(-1)?.a ?? []) out += typeof x === 'number' ? (x < -200 ? ' ' : '') : decode(f, x.s ?? '');
      else if (tok === 'Do' && depth < 8) {
        const n = xo[stack.at(-1)], o = objs[n];
        if (o && /\/Subtype\s*\/Form/.test(o.dict)) { nl(); out += await run(await data(n), get(o.dict, 'Resources') ? dictOf(get(o.dict, 'Resources')) : resDict, depth + 1); nl(); }
      }
      stack.length = 0;
    }
    return out;
  }

  // Pages in reading order: walk the page tree from its root.
  const root = Object.keys(objs).find(n => /\/Type\s*\/Pages\b/.test(objs[n].dict) && !/\/Parent\b/.test(objs[n].dict));
  const pages = [], seen = new Set(), walk = (n, res, d = 0) => {
    if (seen.has(n)) return; // a node listed twice, or a loop: once is enough
    seen.add(n); step();
    const dict = objs[n]?.dict ?? '';
    const r = get(dict, 'Resources') ? dictOf(get(dict, 'Resources')) : res;
    if (/\/Type\s*\/Pages\b/.test(dict) && d < 32) for (const k of refs(get(dict, 'Kids'))) walk(k, r, d + 1);
    else pages.push([dict, r]);
  };
  if (root) walk(root, '');
  let text = '';
  for (const [dict, res] of pages) {
    let content = '';
    // /Contents: a stream, an array of streams, or a reference to such an array
    for (const n of refs(get(dict, 'Contents')).flatMap(n => (objs[n]?.raw ? [n] : refs(objs[n]?.dict)))) content += (await data(n)) + '\n';
    text += (await run(content, res)) + '\n';
  }
  return text;
}
