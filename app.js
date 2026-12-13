// IsasAnki — offline-first flashcards, synced through Supabase.
const DAY = 864e5, now = () => Date.now();
const sb = supabase.createClient(SUPABASE_URL, SUPABASE_KEY);
const v = document.getElementById('v');
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));

// ---------- local database (IndexedDB) ----------
const dbp = new Promise((res, rej) => {
  const r = indexedDB.open('isasanki', 1);
  r.onupgradeneeded = () => { const d = r.result;
    d.createObjectStore('cards', { keyPath: 'id' }); d.createObjectStore('imgs'); d.createObjectStore('meta'); };
  r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error);
});
async function tx(store, mode, fn) {
  const d = await dbp;
  return new Promise((res, rej) => {
    const t = d.transaction(store, mode), req = fn(t.objectStore(store)); let out;
    if (req) req.onsuccess = () => out = req.result;
    t.oncomplete = () => res(out); t.onerror = () => rej(t.error);
  });
}
const get = (st, k) => tx(st, 'readonly', s => s.get(k));
const put = (st, val, k) => tx(st, 'readwrite', s => k === undefined ? s.put(val) : s.put(val, k));
const del = (st, k) => tx(st, 'readwrite', s => s.delete(k));
const all = st => tx(st, 'readonly', s => s.getAll());

let C = [], user = null, view = '', deck = '', cur = null, shown = false;
const live = () => C.filter(c => !c.deleted);
const decks = () => [...new Set(live().map(c => c.deck).filter(Boolean))].sort();

async function save(c) {
  c.updated = now(); c._dirty = 1;
  if (!C.includes(c)) C.push(c);
  await put('cards', c); later();
}
const blank = () => ({ id: crypto.randomUUID(), q: '', a: '', x: '', deck: '', img: '', ivl: 0, due: now(), deleted: false });

// ---------- pictures ----------
const urls = {};
async function fillImgs() {
  for (const el of v.querySelectorAll('img[data-p]')) {
    const p = el.dataset.p;
    if (!urls[p]) { const b = await get('imgs', p); if (b) urls[p] = URL.createObjectURL(b); }
    if (urls[p]) el.src = urls[p];
  }
}
const imgTag = p => p ? `<img data-p="${esc(p)}">` : '';
function shrink(file) { // resize to max 1000px JPEG
  return new Promise(res => {
    const im = new Image();
    im.onload = () => {
      const s = Math.min(1, 1000 / Math.max(im.width, im.height)), c = document.createElement('canvas');
      c.width = im.width * s; c.height = im.height * s;
      c.getContext('2d').drawImage(im, 0, 0, c.width, c.height);
      c.toBlob(res, 'image/jpeg', 0.75);
    };
    im.src = URL.createObjectURL(file);
  });
}

// ---------- sync ----------
let syncing = false, again = false, timer;
const st = t => document.getElementById('st').textContent = t;
function later() { clearTimeout(timer); timer = setTimeout(sync, 1500); }
async function sync() {
  if (!user) return;
  if (!navigator.onLine) return st('offline');
  if (syncing) { again = true; return; }
  syncing = true; st('syncing…');
  try {
    // push local changes
    for (const c of C.filter(c => c._dirty)) {
      const stamp = c.updated;
      if (c._imgUp && c.img) {
        const b = await get('imgs', c.img);
        if (b) { const { error } = await sb.storage.from('images').upload(c.img, b, { upsert: true, contentType: 'image/jpeg' }); if (error) throw error; }
      }
      if (c._imgOld) await sb.storage.from('images').remove([c._imgOld]);
      const { _dirty, _imgUp, _imgOld, ...row } = c;
      const { error } = await sb.from('cards').upsert({ ...row, user_id: user.id });
      if (error) throw error;
      if (c.updated === stamp) { delete c._dirty; delete c._imgUp; delete c._imgOld; await put('cards', c); }
    }
    // pull changes from other devices
    let last = (await get('meta', 'last')) || '1970-01-01T00:00:00Z', got;
    do {
      const { data, error } = await sb.from('cards').select('*').gt('synced_at', last).order('synced_at').limit(500);
      if (error) throw error;
      got = data.length;
      for (const r of data) {
        const { user_id, synced_at, ...card } = r;
        const l = C.find(c => c.id === card.id);
        last = synced_at;
        if (l && l._dirty && l.updated > card.updated) continue; // our newer edit will be pushed
        if (card.img && !card.deleted && !(await get('imgs', card.img))) {
          const { data: b } = await sb.storage.from('images').download(card.img);
          if (b) await put('imgs', b, card.img);
        }
        if (l && l.img && l.img !== card.img) await del('imgs', l.img);
        if (l) { Object.keys(l).forEach(k => delete l[k]); Object.assign(l, card); } else C.push(card);
        await put('cards', l || card);
      }
      await put('meta', last, 'last');
    } while (got === 500);
    st('synced ' + new Date().toLocaleTimeString().slice(0, 5));
    if (view === 'list' || (view === 'study' && !cur)) ({ list, study })[view]();
  } catch (e) { st('sync error: ' + (e.message || e)); }
  syncing = false;
  if (again) { again = false; sync(); }
}
addEventListener('online', sync);
document.addEventListener('visibilitychange', () => { if (!document.hidden) sync(); });

// ---------- login ----------
function login(msg = '') {
  document.getElementById('nav').hidden = true;
  v.innerHTML = `<h2>IsasAnki</h2><p>${esc(msg)}</p>
  <input id="em" type="email" placeholder="Email" autocomplete="username">
  <input id="pw" type="password" placeholder="Password (min. 6 characters)" autocomplete="current-password">
  <button onclick="auth('in')">Sign in</button><button onclick="auth('up')">Create account</button>`;
}
async function auth(kind) {
  const email = document.getElementById('em').value.trim(), password = document.getElementById('pw').value;
  const { data, error } = kind === 'in'
    ? await sb.auth.signInWithPassword({ email, password })
    : await sb.auth.signUp({ email, password });
  if (error) return login(error.message);
  if (!data.session) return login('Account created — confirm the email, then sign in.');
  await start(data.session.user);
}
async function start(u) {
  user = { id: u.id, email: u.email }; await put('meta', user, 'user');
  document.getElementById('nav').hidden = false;
  study(); sync();
}

// ---------- study ----------
function study() {
  view = 'study';
  const due = live().filter(c => c.due <= now() && (!deck || c.deck === deck));
  cur = due[Math.floor(Math.random() * due.length)]; shown = false;
  const sel = `<select onchange="deck=this.value;study()"><option value="">All decks</option>${decks().map(d => `<option ${d === deck ? 'selected' : ''}>${esc(d)}</option>`).join('')}</select>`;
  if (!cur) { v.innerHTML = sel + `<p>Nothing due. ${live().length} cards in total.</p>`; return; }
  v.innerHTML = sel + `<p><small>${due.length} due · ${esc(cur.deck)}</small></p>
  <div id="card" onclick="flip()">${esc(cur.q)}${imgTag(cur.img)}<br><small>tap to show answer</small></div><div id="btns"></div>`;
  fillImgs();
}
function flip() {
  if (shown) return; shown = true;
  document.getElementById('card').innerHTML = `${esc(cur.q)}${imgTag(cur.img)}<hr><b>${esc(cur.a)}</b>${cur.x ? `<div class="x">${esc(cur.x)}</div>` : ''}`;
  document.getElementById('btns').innerHTML = `<button onclick="grade(0)">Again</button><button onclick="grade(1)">Good</button><button onclick="grade(2)">Easy</button>`;
  fillImgs();
}
async function grade(g) {
  let i = cur.ivl || 0;
  i = g === 0 ? 0 : g === 1 ? (i ? Math.round(i * 2.5) : 1) : (i ? Math.round(i * 4) : 4);
  cur.ivl = Math.min(i, 365); cur.due = i ? now() + i * DAY : now() + 60e3;
  await save(cur); study();
}

// ---------- add / edit ----------
let editing = null, newPic = undefined; // undefined = unchanged, null = removed, Blob = new
function edit(id) {
  view = 'edit'; newPic = undefined;
  editing = C.find(c => c.id === id) || null;
  const e = editing || blank();
  v.innerHTML = `<h3>${editing ? 'Edit card' : 'New card'}</h3>
  <textarea id="q" rows="2" placeholder="Question">${esc(e.q)}</textarea>
  <textarea id="a" rows="2" placeholder="Answer">${esc(e.a)}</textarea>
  <textarea id="x" rows="3" placeholder="Explanation (optional)">${esc(e.x)}</textarea>
  <input id="d" list="dl" placeholder="Deck (e.g. Anatomy)" value="${esc(e.deck || deck)}">
  <datalist id="dl">${decks().map(d => `<option value="${esc(d)}">`).join('')}</datalist>
  <p>Picture (optional): <input type="file" accept="image/*" onchange="pick(this)"></p>
  <div id="pv">${e.img ? imgTag(e.img) + '<button onclick="newPic=null;pv.innerHTML=\'removed\'">Remove picture</button>' : ''}</div>
  <button onclick="saveCard()">Save</button>
  ${editing ? `<button onclick="delCard('${e.id}')">Delete</button>` : `
  <h3>Bulk import</h3><small>One card per line: question ; answer ; explanation ; deck<br>(Anki "Notes in Plain Text" exports with tabs also work)</small>
  <textarea id="imp" rows="6"></textarea><button onclick="bulk()">Import</button>`}`;
  fillImgs();
}
async function pick(inp) {
  newPic = await shrink(inp.files[0]);
  document.getElementById('pv').innerHTML = `<img src="${URL.createObjectURL(newPic)}" style="max-width:100%;max-height:240px">`;
}
async function saveCard() {
  const g = id => document.getElementById(id).value.trim();
  if (!g('q') || !g('a')) return alert('Question and answer are needed.');
  const c = editing || blank();
  Object.assign(c, { q: g('q'), a: g('a'), x: g('x'), deck: g('d') });
  if (newPic !== undefined) {
    if (c.img) { if (!c._imgUp) c._imgOld = c.img; await del('imgs', c.img); }
    c.img = ''; c._imgUp = 0;
    if (newPic) { c.img = `${user.id}/${c.id}_${now()}.jpg`; await put('imgs', newPic, c.img); c._imgUp = 1; }
  }
  await save(c);
  editing ? list() : edit();
}
async function delCard(id) {
  if (!confirm('Delete this card?')) return;
  const c = C.find(c => c.id === id);
  if (c.img) { if (!c._imgUp) c._imgOld = c.img; await del('imgs', c.img); c.img = ''; c._imgUp = 0; }
  c.deleted = true; await save(c); list();
}
async function bulk() {
  const strip = s => (s || '').replace(/<[^>]*>/g, ' ').replace(/&nbsp;/g, ' ').replace(/\s+/g, ' ').trim();
  let n = 0;
  for (const l of document.getElementById('imp').value.split('\n')) {
    if (!l.trim() || l.startsWith('#')) continue;
    const [q, a, x, d] = l.split(l.includes('\t') ? '\t' : ';').map(strip);
    if (q && a) { await save(Object.assign(blank(), { q, a, x: x || '', deck: d || deck })); n++; }
  }
  alert(`Imported ${n} cards.`); edit();
}

// ---------- list ----------
function list() {
  view = 'list';
  const cs = live().filter(c => !deck || c.deck === deck);
  v.innerHTML = `<select onchange="deck=this.value;list()"><option value="">All decks</option>${decks().map(d => `<option ${d === deck ? 'selected' : ''}>${esc(d)}</option>`).join('')}</select>
  <h3>${cs.length} cards</h3><ul>` + cs.map(c => `<li onclick="edit('${c.id}')">${imgTag(c.img)}<b>${esc(c.q)}</b> — ${esc(c.a)}
  <small>${esc(c.deck)} · every ${c.ivl || 0} d${c._dirty ? ' · not synced' : ''}</small></li>`).join('') + '</ul><small>Tap a card to edit it.</small>';
  fillImgs();
}

// ---------- more: backup, account ----------
function more() {
  view = 'more';
  v.innerHTML = `<h3>Account</h3><p>${esc(user.email)}</p><button onclick="sync()">Sync now</button><button onclick="logout()">Sign out</button>
  <h3>Backup (text only, no pictures)</h3><button onclick="exportJson()">Export backup</button>
  <p>Restore / add from backup: <input type="file" accept=".json" onchange="importJson(this)"></p>`;
}
function exportJson() {
  const f = new File([JSON.stringify(live().map(({ _dirty, _imgUp, _imgOld, ...c }) => c))], 'isasanki-backup.json', { type: 'application/json' });
  if (navigator.canShare && navigator.canShare({ files: [f] })) return navigator.share({ files: [f] }).catch(() => {});
  const a = document.createElement('a'); a.href = URL.createObjectURL(f); a.download = f.name; a.click();
}
function importJson(inp) {
  const r = new FileReader();
  r.onload = async () => {
    let n = 0;
    for (const c of JSON.parse(r.result)) if (!C.find(x => x.id === c.id)) { c.img = ''; await save(c); n++; }
    alert(`Added ${n} cards.`); list();
  };
  r.readAsText(inp.files[0]);
}
async function logout() {
  if (C.some(c => c._dirty) && !confirm('Some changes are not synced yet and will be lost. Sign out anyway?')) return;
  await sb.auth.signOut();
  for (const s of ['cards', 'imgs', 'meta']) await tx(s, 'readwrite', s2 => s2.clear());
  C = []; user = null; login();
}

// ---------- boot ----------
(async () => {
  if (navigator.storage && navigator.storage.persist) navigator.storage.persist();
  C = await all('cards');
  const { data } = await sb.auth.getSession().catch(() => ({ data: {} }));
  const u = data?.session?.user || await get('meta', 'user'); // offline: use the last signed-in user
  u ? start(u) : login();
})();
