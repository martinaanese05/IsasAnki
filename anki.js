// Reads an Anki export (.apkg / .colpkg) in the browser.
// Libraries are only downloaded when she actually imports something.
// Reads an Anki export (.apkg deck / .colpkg whole collection) in the browser.
// The file is read piece by piece, so even multi-GB collections work without loading everything into memory.
const ANKI_LIBS = {
  sql: 'https://cdn.jsdelivr.net/npm/sql.js@1.10.3/dist/sql-wasm.js',
  zstd: 'https://cdn.jsdelivr.net/npm/fzstd@0.1.1/umd/index.js',
};
const loadScript = src => new Promise((res, rej) => {
  if (document.querySelector(`script[src="${src}"]`)) return res();
  const s = document.createElement('script'); s.src = src; s.onload = res; s.onerror = () => rej(new Error('Could not load ' + src + ' (are you online?)')); document.head.appendChild(s);
});

async function readAnki(file) {
  await Promise.all(Object.values(ANKI_LIBS).map(loadScript));
  const SQL = await initSqlJs({ locateFile: f => 'https://cdn.jsdelivr.net/npm/sql.js@1.10.3/dist/' + f });
  return parseAnki(await openAnkiZip(file), { SQL, fzstd });
}
async function openAnkiZip(file) {
  let zip = await openZip(file);
  // a normal .zip that has the Anki export inside it: open the inner file without unzipping
  if (!['collection.anki21b', 'collection.anki21', 'collection.anki2'].some(n => zip.has(n))) {
    const inner = zip.names.filter(n => /\.(colpkg|apkg)$/i.test(n) && !n.startsWith('__MACOSX'));
    if (!inner.length) throw new Error('No Anki file (.colpkg or .apkg) found inside this zip');
    zip = await openZip(await zip.blob(inner[0]));
  }
  return zip;
}

// Minimal random-access ZIP reader (stored + deflate, ZIP64), using file.slice()
async function openZip(file) {
  const rd = async (a, b) => new DataView(await file.slice(a, b).arrayBuffer());
  const tailStart = Math.max(0, file.size - 65600), tail = await rd(tailStart, file.size);
  let e = -1;
  for (let i = tail.byteLength - 22; i >= 0; i--) if (tail.getUint32(i, true) === 0x06054b50) { e = i; break; }
  if (e < 0) throw new Error('This is not an Anki export (no zip structure found)');
  const u64 = (dv, o) => dv.getUint32(o, true) + dv.getUint32(o + 4, true) * 2 ** 32;
  let count = tail.getUint16(e + 10, true), cdSize = tail.getUint32(e + 12, true), cdOff = tail.getUint32(e + 16, true);
  if (cdOff === 0xffffffff || count === 0xffff || cdSize === 0xffffffff) { // ZIP64
    const z64 = u64(tail, e - 20 + 8), d = await rd(z64, z64 + 56);
    count = u64(d, 32); cdSize = u64(d, 40); cdOff = u64(d, 48);
  }
  const cd = await rd(cdOff, cdOff + cdSize), entries = {}, dec = new TextDecoder();
  for (let p = 0, k = 0; k < count && p < cd.byteLength; k++) {
    if (cd.getUint32(p, true) !== 0x02014b50) break;
    const method = cd.getUint16(p + 10, true), nl = cd.getUint16(p + 28, true), xl = cd.getUint16(p + 30, true), cl = cd.getUint16(p + 32, true);
    let comp = cd.getUint32(p + 20, true), size = cd.getUint32(p + 24, true), off = cd.getUint32(p + 42, true);
    const name = dec.decode(new Uint8Array(cd.buffer, cd.byteOffset + p + 46, nl));
    for (let x = p + 46 + nl; x < p + 46 + nl + xl;) { // ZIP64 extra field
      const id = cd.getUint16(x, true), len = cd.getUint16(x + 2, true);
      if (id === 1) { let q = x + 4; if (size === 0xffffffff) { size = u64(cd, q); q += 8; } if (comp === 0xffffffff) { comp = u64(cd, q); q += 8; } if (off === 0xffffffff) off = u64(cd, q); }
      x += 4 + len;
    }
    entries[name] = { method, comp, off };
    p += 46 + nl + xl + cl;
  }
  const raw = async en => { const h = await rd(en.off, en.off + 30), start = en.off + 30 + h.getUint16(26, true) + h.getUint16(28, true);
    return file.slice(start, start + en.comp); };
  return {
    has: n => n in entries,
    names: Object.keys(entries),
    async blob(n) { // an entry as a Blob (for a zip inside the zip), without loading it all into memory
      const en = entries[n], b = await raw(en);
      if (en.method === 0) return b;
      return new Response(b.stream().pipeThrough(new DecompressionStream('deflate-raw'))).blob();
    },
    async read(n) {
      const en = entries[n]; if (!en) return null;
      const blob = await raw(en);
      if (en.method === 0) return new Uint8Array(await blob.arrayBuffer());
      if (en.method === 8) return new Uint8Array(await new Response(blob.stream().pipeThrough(new DecompressionStream('deflate-raw'))).arrayBuffer());
      throw new Error('Unsupported compression in the Anki file');
    },
  };
}

// Parser (no DOM) → { cards, media(name) → bytes, decks }
async function parseAnki(zip, { SQL, fzstd }) {
  const isZstd = b => b && b.length > 4 && b[0] === 0x28 && b[1] === 0xb5 && b[2] === 0x2f && b[3] === 0xfd;
  const bytes = async name => { const b = await zip.read(name); return isZstd(b) ? fzstd.decompress(b) : b; };

  const colBytes = await bytes('collection.anki21b') || await bytes('collection.anki21') || await bytes('collection.anki2');
  if (!colBytes) throw new Error('This file has no Anki collection inside');
  const db = new SQL.Database(colBytes);
  const rows = (q) => { const r = db.exec(q)[0]; return r ? r.values : []; };

  // decks: new schema has a decks table (name parts split by \x1f), old schema stores JSON in col.decks
  const deckName = {};
  if (rows("select name from sqlite_master where type='table' and name='decks'").length)
    for (const [id, name] of rows('select id, name from decks')) deckName[id] = String(name).split('\x1f').join('::');
  else
    for (const d of Object.values(JSON.parse(rows('select decks from col')[0][0]))) deckName[d.id] = d.name;
  const crt = rows('select crt from col')[0][0];

  const notes = {};
  for (const [id, flds, tags] of rows('select id, flds, tags from notes')) notes[id] = { f: String(flds).split('\x1f'), tags };

  // media map: legacy = JSON {"0":"a.jpg"}; new = protobuf list of entries (field 1 = name), file i = entry i
  // pictures are only read from the file when a card needs them (whole-collection exports can be huge)
  const where = {}, mraw = await bytes('media');
  if (mraw) {
    let names = {};
    try { names = JSON.parse(new TextDecoder().decode(mraw)); }
    catch { readProtoNames(mraw).forEach((n, i) => names[i] = n); }
    for (const [k, n] of Object.entries(names)) where[n] = k;
  }
  const media = async name => where[name] !== undefined ? bytes(where[name]) : null;

  const cards = [];
  for (let [nid, did, ord, type, due, ivl, factor, reps, lapses, odid, odue] of
       rows('select nid, did, ord, type, due, ivl, factor, reps, lapses, odid, odue from cards order by nid, ord')) {
    if (odid) { did = odid; if (odue) due = odue; } // card sitting in a filtered deck: use its home deck
    const n = notes[nid]; if (!n) continue;
    const f = n.f, joined = f.join(' ');
    let q, a, x;
    if (/\{\{c\d+::/.test(joined)) {           // cloze note
      const c = ord + 1;
      q = cloze(f[0], c, true); a = cloze(f[0], c, false); x = f.slice(1).join('\n');
    } else if (ord === 1 && f.length > 1) {    // reversed card
      q = f[1]; a = f[0]; x = f.slice(2).join('\n');
    } else { q = f[0]; a = f[1] || ''; x = f.slice(2).join('\n'); }
    const card = {
      q: clean(q), a: clean(a), x: clean(x),
      deck: deckName[did] || 'Imported',
      imgQ: firstImg(q), imgA: firstImg(a) || firstImg(x),
      state: 'new', ivl: 0, ease: 2.5, reps: reps || 0, lapses: lapses || 0, due: Date.now(),
    };
    if (type === 2) { card.state = 'review'; card.ivl = ivl; card.ease = factor ? factor / 1000 : 2.5; card.due = (crt + due * 86400) * 1000; }
    else if (type === 3) { card.state = 'review'; card.ivl = Math.max(1, ivl); card.ease = factor ? factor / 1000 : 2.5; }
    if (card.q) cards.push(card);
  }
  db.close();
  return { cards, media, decks: new Set(cards.map(c => c.deck)).size };
}

function cloze(t, n, hide) {
  return t.replace(/\{\{c(\d+)::(.*?)(?:::(.*?))?\}\}/gs, (_, num, ans, hint) =>
    +num === n ? (hide ? `[${hint || '…'}]` : ans) : ans);
}
function firstImg(html) { const m = /<img[^>]+src=["']?([^"'>]+)/i.exec(html || ''); return m ? decodeURIComponent(m[1]) : ''; }
function clean(html) {
  return String(html || '')
    .replace(/<br\s*\/?>|<\/div>|<\/p>|<\/li>/gi, '\n').replace(/<[^>]*>/g, '')
    .replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"')
    .replace(/\[sound:[^\]]*\]/g, '').replace(/\n{3,}/g, '\n\n').trim();
}
// Minimal protobuf reader: repeated message (field 1) whose field 1 is a string name
function readProtoNames(b) {
  let p = 0; const out = [];
  const varint = () => { let r = 0, s = 0, x; do { x = b[p++]; r += (x & 127) * 2 ** s; s += 7; } while (x & 128); return r; };
  const end = b.length;
  while (p < end) {
    const key = varint(), wt = key & 7;
    if (wt === 2) {
      const len = varint(), stop = p + len;
      if (key >> 3 === 1) { let name = ''; let q = p;
        while (q < stop) { const save = p; p = q; const k = varint(), w = k & 7;
          if (w === 2) { const l = varint(); if (k >> 3 === 1) name = new TextDecoder().decode(b.subarray(p, p + l)); p += l; }
          else if (w === 0) varint(); else if (w === 5) p += 4; else if (w === 1) p += 8;
          q = p; p = save; }
        out.push(name); }
      p = stop;
    } else if (wt === 0) varint(); else if (wt === 5) p += 4; else if (wt === 1) p += 8; else break;
  }
  return out;
}
if (typeof module !== 'undefined') module.exports = { parseAnki, openZip, openAnkiZip };
