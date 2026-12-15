import { readdirSync, readFileSync, openSync, writeSync, closeSync } from 'node:fs';

// Flatten a JSON array of objects into dotted-column CSV, least CPU wins.
//
// Two engines share one output builder:
//  - a single-pass scanner over the input text (no object graph is built):
//    keys resolve through a trie of dotted paths, plain strings are slices
//    of the input, arrays are copied as their own text less whitespace
//    between tokens (the input guarantees that equals JSON.stringify),
//    and CSV quoting flags are collected while scanning, so a plain string
//    only needs a comma check (it cannot hold a raw quote, LF or CR);
//  - JSON.parse plus a trie walk, which wins when the text is dense with
//    backslash escapes (the C++ parser decodes them faster than JS can),
//    unless the table is wide/sparse, where the scanner's advantage grows.
// A cheap sample of the first bytes picks the engine.
//
// Rows are stored as flat [columnIndex, cellText, ...] pairs. Columns are
// sorted once at the end (default JS sort = UTF-16 code-unit order); sparse
// rows are assembled from comma runs instead of filling a full-width array,
// dense rows fill a reused array and join. Output is appended to a rope
// string and written in batches.

const NEED = /[,"\n\r]/;
function quote(s) {
  if (!NEED.test(s)) return s;
  if (s.indexOf('"') < 0) return '"' + s + '"';
  return '"' + s.replace(/"/g, '""') + '"';
}
function quoteStr(s) {
  if (s.length > 24) {
    if (s.indexOf(',') < 0 && s.indexOf('"') < 0 && s.indexOf('\n') < 0 && s.indexOf('\r') < 0) return s;
  } else if (!NEED.test(s)) return s;
  if (s.indexOf('"') < 0) return '"' + s + '"';
  return '"' + s.replace(/"/g, '""') + '"';
}
function quoteArr(s) {
  // JSON.stringify text never holds a raw LF or CR.
  if (s.indexOf(',') < 0 && s.indexOf('"') < 0) return s;
  if (s.indexOf('"') < 0) return '"' + s + '"';
  return '"' + s.replace(/"/g, '""') + '"';
}

function buildAndWrite(rows, names, colIndex, fd) {
  const sorted = names.slice().sort();
  const n = sorted.length;
  const pos = new Array(n);
  for (let i = 0; i < n; i++) pos[colIndex[sorted[i]]] = i;
  const runs = new Array(n + 1);
  runs[0] = '';
  for (let i = 1; i <= n; i++) runs[i] = runs[i - 1] + ',';
  const cells = new Array(n);
  let out = sorted.map(quote).join(',') + '\n';
  let batched = 1;
  for (let r = 0; r < rows.length; r++) {
    const pairs = rows[r];
    const k = pairs.length >> 1;
    let line;
    if (n === 0) {
      line = '';
    } else if (k === 0) {
      line = runs[n - 1];
    } else if (k * 3 < n && k <= 64) {
      for (let i = 0; i < pairs.length; i += 2) pairs[i] = pos[pairs[i]];
      for (let i = 2; i < pairs.length; i += 2) {
        const pp = pairs[i], tt = pairs[i + 1];
        let j = i - 2;
        while (j >= 0 && pairs[j] > pp) { pairs[j + 2] = pairs[j]; pairs[j + 3] = pairs[j + 1]; j -= 2; }
        pairs[j + 2] = pp; pairs[j + 3] = tt;
      }
      line = '';
      let emitted = 0;
      for (let i = 0; i < pairs.length; i += 2) {
        const pp = pairs[i];
        line += runs[pp - emitted + (emitted ? 1 : 0)] + pairs[i + 1];
        emitted = pp + 1;
      }
      if (emitted < n) line += runs[n - emitted];
    } else if (k * 3 < n) {
      const keys = new Float64Array(k);
      for (let i = 0, j = 0; i < pairs.length; i += 2, j++) keys[j] = pos[pairs[i]] * 1048576 + j;
      keys.sort();
      line = '';
      let emitted = 0;
      for (let j = 0; j < k; j++) {
        const key = keys[j];
        const idx = key % 1048576;
        const pp = (key - idx) / 1048576;
        line += runs[pp - emitted + (emitted ? 1 : 0)] + pairs[idx * 2 + 1];
        emitted = pp + 1;
      }
      if (emitted < n) line += runs[n - emitted];
    } else {
      cells.fill('');
      for (let i = 0; i < pairs.length; i += 2) cells[pos[pairs[i]]] = pairs[i + 1];
      line = cells.join(',');
    }
    out += line + '\n';
    if (++batched >= 256 || out.length >= 131072) {
      writeSync(fd, out);
      out = '';
      batched = 0;
    }
  }
  if (out) writeSync(fd, out);
}

// ---- engine 1: JSON.parse + trie walk (escape-dense input) ----
function solveParse(text, fd) {
  const data = JSON.parse(text);
  const colIndex = Object.create(null);
  const names = [];
  const root = { c: Object.create(null), n: '', col: -1 };
  const rows = new Array(data.length);
  function register(child) {
    let idx = colIndex[child.n];
    if (idx === undefined) { idx = names.length; colIndex[child.n] = idx; names.push(child.n); }
    child.col = idx;
  }
  function walk(o, node, pairs) {
    for (const k in o) {
      const v = o[k];
      let child = node.c[k];
      if (child === undefined) {
        child = { c: Object.create(null), n: node.n ? node.n + '.' + k : k, col: -1 };
        node.c[k] = child;
      }
      const t = typeof v;
      if (t === 'string') { if (child.col < 0) register(child); pairs.push(child.col, quoteStr(v)); }
      else if (t === 'object') {
        if (v === null) { if (child.col < 0) register(child); pairs.push(child.col, ''); }
        else if (Array.isArray(v)) { if (child.col < 0) register(child); pairs.push(child.col, quoteArr(JSON.stringify(v))); }
        else walk(v, child, pairs);
      } else { if (child.col < 0) register(child); pairs.push(child.col, '' + v); }
    }
  }
  for (let i = 0; i < data.length; i++) { const pairs = []; walk(data[i], root, pairs); rows[i] = pairs; }
  buildAndWrite(rows, names, colIndex, fd);
}

// ---- engine 2: single-pass scanner (everything else) ----
const HEX = new Array(128).fill(0);
for (let i = 0; i < 10; i++) HEX[48 + i] = i;
for (let i = 0; i < 6; i++) { HEX[97 + i] = 10 + i; HEX[65 + i] = 10 + i; }
const ESC = new Array(128).fill('');
ESC[34] = '"'; ESC[92] = '\\'; ESC[47] = '/'; ESC[98] = '\b';
ESC[102] = '\f'; ESC[110] = '\n'; ESC[114] = '\r'; ESC[116] = '\t';

function solveScan(text, fd) {
  const s = text, len = s.length;
  let p = 0, qNeed = false, qHas = false;
  const colIndex = Object.create(null);
  const names = [];
  const root = { c: Object.create(null), lk: [], ln: [], n: '', col: -1 };
  const rows = [];

  function register(child) {
    let idx = colIndex[child.n];
    if (idx === undefined) { idx = names.length; colIndex[child.n] = idx; names.push(child.n); }
    child.col = idx;
  }
  function skipWs() { while (p < len && s.charCodeAt(p) <= 32) p++; }

  // Decode a string token starting at its opening quote. For values, quotes
  // are doubled on the way out so the CSV writer needs no second scan.
  function decodeFrom(start, forKey) {
    let i = start + 1, seg = i, out = '';
    qNeed = false; qHas = false;
    for (;;) {
      const c = s.charCodeAt(i);
      if (c === 34) {
        if (i > seg) { const part = s.slice(seg, i); if (!qNeed && part.indexOf(',') >= 0) qNeed = true; out += part; }
        p = i + 1;
        return out;
      }
      if (c === 92) {
        if (i > seg) { const part = s.slice(seg, i); if (!qNeed && part.indexOf(',') >= 0) qNeed = true; out += part; }
        const e = s.charCodeAt(i + 1);
        if (e === 117) {
          const code = (HEX[s.charCodeAt(i + 2)] << 12) | (HEX[s.charCodeAt(i + 3)] << 8) |
            (HEX[s.charCodeAt(i + 4)] << 4) | HEX[s.charCodeAt(i + 5)];
          if (code === 34) { qNeed = true; out += forKey ? '"' : '""'; }
          else {
            out += String.fromCharCode(code);
            if (code === 44 || code === 10 || code === 13) qNeed = true;
          }
          i += 6;
        } else {
          if (e === 34) { qNeed = true; out += forKey ? '"' : '""'; }
          else {
            out += ESC[e];
            if (e === 110 || e === 114) qNeed = true;
          }
          i += 2;
        }
        seg = i;
        continue;
      }
      i++;
    }
  }
  // Long escaped strings decode faster in the C++ parser.
  function decodeJson(start) {
    let end = s.indexOf('"', start + 1);
    while (s.charCodeAt(end - 1) === 92) {
      let bs = 0, j = end - 1;
      while (s.charCodeAt(j) === 92) { bs++; j--; }
      if ((bs & 1) === 0) break;
      end = s.indexOf('"', end + 1);
    }
    p = end + 1;
    const out = JSON.parse(s.slice(start, end + 1));
    qHas = out.indexOf('"') >= 0;
    qNeed = qHas || out.indexOf(',') >= 0 || out.indexOf('\n') >= 0 || out.indexOf('\r') >= 0;
    return out;
  }
  function scanValueString() {
    const start = p;
    const end = s.indexOf('"', start + 1);
    const inner = s.slice(start + 1, end);
    if (inner.indexOf('\\') < 0) {
      p = end + 1;
      qNeed = inner.indexOf(',') >= 0;
      qHas = false;
      return inner;
    }
    if (inner.length > 200) return decodeJson(start);
    return decodeFrom(start, false);
  }
  function scanKey() {
    const start = p;
    const end = s.indexOf('"', start + 1);
    const inner = s.slice(start + 1, end);
    if (inner.indexOf('\\') < 0) { p = end + 1; return inner; }
    return decodeFrom(start, true);
  }
  // Copy an array as its own text less whitespace between tokens; collect
  // the CSV quoting flags on the way (any string, or any comma outside one).
  function scanArray() {
    const start = p;
    let depth = 0, hasWs = false;
    qNeed = false; qHas = false;
    while (p < len) {
      const c = s.charCodeAt(p);
      if (c === 34) {
        qNeed = true; qHas = true;
        p++;
        while (p < len) { const d = s.charCodeAt(p); if (d === 92) { p += 2; continue; } p++; if (d === 34) break; }
        continue;
      }
      if (c === 91 || c === 123) depth++;
      else if (c === 93 || c === 125) { depth--; p++; if (depth === 0) break; continue; }
      else if (c === 44) qNeed = true;
      else if (c <= 32) hasWs = true;
      p++;
    }
    if (!hasWs) return s.slice(start, p);
    let out = '', i = start;
    while (i < p) {
      const c = s.charCodeAt(i);
      if (c === 34) {
        let j = i + 1;
        while (j < p) { const d = s.charCodeAt(j); if (d === 92) { j += 2; continue; } j++; if (d === 34) break; }
        out += s.slice(i, j); i = j; continue;
      }
      if (c <= 32) { i++; continue; }
      let j = i + 1;
      while (j < p) { const d = s.charCodeAt(j); if (d === 34 || d <= 32) break; j++; }
      out += s.slice(i, j); i = j;
    }
    return out;
  }

  function parseObject(node, pairs) {
    p++; // {
    if (s.charCodeAt(p) <= 32) skipWs();
    if (s.charCodeAt(p) === 125) { p++; return; }
    for (;;) {
      let child;
      if (node.lk.length <= 10) {
        // Match a known key against the raw text: no slice, no hash.
        child = undefined;
        const lk = node.lk, ln = node.ln;
        for (let i = 0; i < lk.length; i++) {
          const key = lk[i];
          if (s.startsWith(key, p + 1) && s.charCodeAt(p + 1 + key.length) === 34) {
            child = ln[i];
            p += key.length + 2;
            break;
          }
        }
        if (child === undefined) {
          const k = scanKey();
          child = node.c[k];
          if (child === undefined) {
            child = { c: Object.create(null), lk: [], ln: [], n: node.n ? node.n + '.' + k : k, col: -1 };
            node.c[k] = child;
            lk.push(k); ln.push(child);
          }
        }
      } else {
        const k = scanKey();
        child = node.c[k];
        if (child === undefined) {
          child = { c: Object.create(null), lk: [], ln: [], n: node.n ? node.n + '.' + k : k, col: -1 };
          node.c[k] = child;
          node.lk.push(k); node.ln.push(child);
        }
      }
      if (s.charCodeAt(p) <= 32) skipWs();
      p++; // :
      if (s.charCodeAt(p) <= 32) skipWs();
      const c = s.charCodeAt(p);
      if (c === 123) {
        parseObject(child, pairs);
      } else if (c === 91) {
        let txt = scanArray();
        if (qNeed) txt = qHas ? '"' + txt.replace(/"/g, '""') + '"' : '"' + txt + '"';
        if (child.col < 0) register(child);
        pairs.push(child.col, txt);
      } else if (c === 34) {
        let txt = scanValueString();
        if (qNeed) txt = qHas ? '"' + txt.replace(/"/g, '""') + '"' : '"' + txt + '"';
        if (child.col < 0) register(child);
        pairs.push(child.col, txt);
      } else {
        const start = p;
        while (p < len) { const d = s.charCodeAt(p); if (d === 44 || d === 125 || d <= 32) break; p++; }
        const tok = s.slice(start, p);
        if (child.col < 0) register(child);
        pairs.push(child.col, tok === 'null' ? '' : tok);
      }
      if (s.charCodeAt(p) <= 32) skipWs();
      if (s.charCodeAt(p) === 44) {
        p++;
        if (s.charCodeAt(p) <= 32) skipWs();
        continue;
      }
      p++; // }
      return;
    }
  }

  if (s.charCodeAt(p) <= 32) skipWs();
  p++; // [
  if (s.charCodeAt(p) <= 32) skipWs();
  if (s.charCodeAt(p) !== 93) {
    for (;;) {
      const pairs = [];
      parseObject(root, pairs);
      rows.push(pairs);
      if (s.charCodeAt(p) <= 32) skipWs();
      if (s.charCodeAt(p) === 44) {
        p++;
        if (s.charCodeAt(p) <= 32) skipWs();
        continue;
      }
      break;
    }
  }
  buildAndWrite(rows, names, colIndex, fd);
}

const fileName = readdirSync('/input')[0];
const id = fileName.endsWith('.in') ? fileName.slice(0, -3) : fileName;
const text = readFileSync('/input/' + fileName).toString('utf8');
const fd = openSync('/output/' + id + '.out', 'w');

// Pick the engine from a sample: escape-dense text goes to JSON.parse,
// unless many distinct keys say the table is wide and sparse.
const sample = text.length > 8192 ? text.slice(0, 8192) : text;
let bs = 0, idx = -1;
const hi = sample.length * 0.09;
while ((idx = sample.indexOf('\\', idx + 1)) >= 0) { bs++; if (bs > hi) break; }
let useParse = bs > hi;
if (!useParse && bs > sample.length * 0.04) {
  const matches = sample.match(/"(?:[^"\\]|\\.)*"\s*:/g);
  useParse = (matches ? new Set(matches).size : 0) < 90;
}
if (useParse) solveParse(text, fd);
else solveScan(text, fd);
closeSync(fd);
