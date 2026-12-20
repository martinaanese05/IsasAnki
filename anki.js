// Reads an Anki export (.apkg / .colpkg) in the browser.
// Libraries are only downloaded when she actually imports something.
const ANKI_LIBS = {
  zip: 'https://cdn.jsdelivr.net/npm/jszip@3.10.1/dist/jszip.min.js',
  sql: 'https://cdn.jsdelivr.net/npm/sql.js@1.10.3/dist/sql-wasm.js',
  zstd: 'https://cdn.jsdelivr.net/npm/fzstd@0.1.1/umd/index.js',
};
const loadScript = src => new Promise((res, rej) => {
  if (document.querySelector(`script[src="${src}"]`)) return res();
  const s = document.createElement('script'); s.src = src; s.onload = res; s.onerror = () => rej(new Error('Could not load ' + src)); document.head.appendChild(s);
});

async function readAnki(file) {
  await Promise.all(Object.values(ANKI_LIBS).map(loadScript));
  const SQL = await initSqlJs({ locateFile: f => 'https://cdn.jsdelivr.net/npm/sql.js@1.10.3/dist/' + f });
  return parseAnki(await file.arrayBuffer(), { JSZip, SQL, fzstd });
}

// Pure parser (no DOM) → { cards: [...], media: {filename: Uint8Array} }
async function parseAnki(buf, { JSZip, SQL, fzstd }) {
  const zip = await JSZip.loadAsync(buf);
  const isZstd = b => b.length > 4 && b[0] === 0x28 && b[1] === 0xb5 && b[2] === 0x2f && b[3] === 0xfd;
  const unz = b => isZstd(b) ? fzstd.decompress(b) : b;
  const bytes = async name => zip.file(name) ? unz(await zip.file(name).async('uint8array')) : null;

  const colBytes = await bytes('collection.anki21b') || await bytes('collection.anki21') || await bytes('collection.anki2');
  if (!colBytes) throw new Error('This file has no Anki collection inside.');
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
if (typeof module !== 'undefined') module.exports = { parseAnki };
