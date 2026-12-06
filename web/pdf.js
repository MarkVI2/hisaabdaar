// Text out of a PDF, for statements such as the CDSL / NSDL CAS. Reads what statement PDFs use: Flate streams, object
// streams, fonts with ToUnicode maps, form XObjects. Not encrypted PDFs: open one with its password, then Share → Print →
// save the copy. Loaded only when a PDF is imported. Tested in test/cas.test.mjs.
// ponytail: text comes out in drawing order, one line per positioning step; callers match loosely on whitespace.

const latin1 = b => { let s = ''; for (let i = 0; i < b.length; i += 8192) s += String.fromCharCode(...b.subarray(i, i + 8192)); return s; };
// Some writers leave bytes after the compressed data; keep what came out before the error.
async function inflate(b) {
  const r = new Blob([b]).stream().pipeThrough(new DecompressionStream('deflate')).getReader(), parts = [];
  try { for (let c; !(c = await r.read()).done;) parts.push(c.value); } catch {}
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
    for (let j = i, d = 0; j < dict.length; j++) {
      if (dict.startsWith('<<', j)) { d++; j++; } else if (dict.startsWith('>>', j)) { if (!--d) return dict.slice(i + 2, j); j++; }
    }
  }
  if (dict[i] === '[') return dict.slice(i + 1, dict.indexOf(']', i));
  return dict.slice(i).match(/^(?:\d+\s+\d+\s+R\b|\/?[^\s/<>[\]()]+)/)?.[0] ?? null;
}
const refNo = v => v?.match(/^(\d+)\s+\d+\s+R$/)?.[1];
const refs = v => [...String(v ?? '').matchAll(/(\d+)\s+\d+\s+R/g)].map(m => m[1]);
const named = d => Object.fromEntries([...String(d ?? '').matchAll(/\/([^\s/<>[\]()]+)\s+(\d+)\s+\d+\s+R/g)].map(m => [m[1], m[2]]));

export async function readPdf(bytes) {
  const src = latin1(bytes);
  if (!src.startsWith('%PDF')) throw new Error("That file isn't a PDF");
  if (/\/Encrypt\b/.test(src)) throw new Error('This PDF is locked with a password. Open it, then Share → Print → save that copy and import it.');
  const objs = {};
  const re = /(\d+)\s+\d+\s+obj\b/g;
  for (let m; (m = re.exec(src));) {
    const n = m[1], at = re.lastIndex, end = src.indexOf('endobj', at), s = src.indexOf('stream', at);
    if (s < 0 || s > end || end < 0) { objs[n] = { dict: src.slice(at, end < 0 ? undefined : end) }; continue; }
    let d0 = s + 6;
    if (src[d0] === '\r') d0++;
    if (src[d0] === '\n') d0++;
    const dict = src.slice(at, s), len = +(dict.match(/\/Length\s+(\d+)(?!\s+\d+\s+R)/)?.[1] ?? -1);
    const e = len >= 0 && /^\s*endstream/.test(src.slice(d0 + len, d0 + len + 12)) ? d0 + len : src.indexOf('endstream', d0);
    objs[n] = { dict, raw: bytes.subarray(d0, e) };
    re.lastIndex = e;
  }
  const data = async n => { const o = objs[n]; if (!o?.raw) return ''; if (o.text == null) o.text = /FlateDecode/.test(o.dict) ? latin1(await inflate(o.raw)) : /\/Filter/.test(o.dict) ? '' : latin1(o.raw); return o.text; };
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
      for (const b of s.matchAll(/beginbfchar([\s\S]*?)endbfchar/g)) for (const [, k, v] of b[1].matchAll(/<([\da-f]+)>\s*<([\da-f]*)>/gi)) map[parseInt(k, 16)] = u(v);
      for (const b of s.matchAll(/beginbfrange([\s\S]*?)endbfrange/g)) {
        for (const [, a, z, v] of b[1].matchAll(/<([\da-f]+)>\s*<([\da-f]+)>\s*(<[\da-f]*>|\[[^\]]*\])/gi)) {
          const lo = parseInt(a, 16), list = v.startsWith('[') && [...v.matchAll(/<([\da-f]*)>/gi)].map(x => x[1]);
          for (let c = lo; c <= parseInt(z, 16) && c - lo < 65536; c++) {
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
    const str = () => { // literal string at s[at.i] === '('
      let depthP = 1, r = '';
      for (at.i++; at.i < s.length && depthP; at.i++) {
        const c = s[at.i];
        if (c === '\\') {
          const n = s[++at.i], esc = { n: '\n', r: '\r', t: '\t', b: '\b', f: '\f' }[n];
          if (esc) r += esc;
          else if (/[0-7]/.test(n)) { const o = s.slice(at.i).match(/^[0-7]{1,3}/)[0]; r += String.fromCharCode(parseInt(o, 8)); at.i += o.length - 1; }
          else if (n === '\r' || n === '\n') { if (n === '\r' && s[at.i + 1] === '\n') at.i++; }
          else r += n;
        } else if (c === '(') { depthP++; r += c; } else if (c === ')') { if (--depthP) r += c; } else r += c;
      }
      return r;
    };
    while (at.i < s.length) {
      const c = s[at.i];
      if (/\s/.test(c)) { at.i++; continue; }
      if (c === '%') { const e = s.indexOf('\n', at.i); at.i = e < 0 ? s.length : e; continue; }
      if (c === '(') { stack.push({ s: str() }); continue; }
      if (c === '<' && s[at.i + 1] !== '<') { const e = s.indexOf('>', at.i), h = s.slice(at.i + 1, e).replace(/\s/g, ''); stack.push({ s: (h.length % 2 ? h + '0' : h).replace(/../g, x => String.fromCharCode(parseInt(x, 16))) }); at.i = e + 1; continue; }
      if (c === '<' || c === '>') { at.i += 2; continue; } // << >> of a marked-content dictionary
      if (c === '[') { stack.push('['); at.i++; continue; }
      if (c === ']') { const k = stack.lastIndexOf('['); stack.push({ a: stack.splice(k).slice(1) }); at.i++; continue; }
      const tok = s.slice(at.i).match(/^\/?[^\s/<>[\]()%{}]+/)?.[0] ?? s[at.i];
      at.i += tok.length;
      if (tok[0] === '/' || /^[+-]?[\d.]+$/.test(tok)) { stack.push(tok[0] === '/' ? tok.slice(1) : +tok); continue; }
      const nl = () => { if (out && !out.endsWith('\n')) out += '\n'; };
      if (tok === 'BI') { at.i = s.indexOf('EI', s.indexOf('ID', at.i)) + 2; } // inline image: skip its bytes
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
  const pages = [], walk = (n, res, d = 0) => {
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
