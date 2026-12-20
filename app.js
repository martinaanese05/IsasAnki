// IsasAnki — offline-first flashcards with Anki-style spaced repetition.
// Sync with Supabase only runs when SYNC_ON = true in config.js.
const DAY = 864e5, MIN = 6e4, now = () => Date.now();
const SYNC = typeof SYNC_ON !== 'undefined' && SYNC_ON;
const sb = SYNC ? supabase.createClient(SUPABASE_URL, SUPABASE_KEY) : null;
const v = document.getElementById('v');
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const IMG = ['imgQ', 'imgA'];
const SEP = '::';

// ---------- local database ----------
const dbp = new Promise((res, rej) => {
  const r = indexedDB.open(window.DB_NAME || 'isasanki', 2);
  r.onupgradeneeded = () => { const d = r.result, have = [...d.objectStoreNames];
    if (!have.includes('cards')) d.createObjectStore('cards', { keyPath: 'id' });
    if (!have.includes('imgs')) d.createObjectStore('imgs');
    if (!have.includes('meta')) d.createObjectStore('meta');
    if (!have.includes('revs')) d.createObjectStore('revs', { keyPath: 'id' }); };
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
const putMany = (st, list) => tx(st, 'readwrite', s => { list.forEach(x => s.put(x)); });

let C = [], R = [], user = null, view = '', cur = null, shown = false;
let settings = { newPerDay: 20, steps: [1, 10] };
let sel = new Set(JSON.parse(localStorage.getItem((window.DB_NAME || '') + 'sel') || '[]'));
const live = () => C.filter(c => !c.deleted);
const later = () => { clearTimeout(later.t); later.t = setTimeout(sync, 1500); };
const fix = c => { // fill defaults (also upgrades cards from the first test version)
  if (c.img !== undefined) { if (c.img && !c.imgQ) c.imgQ = c.img; delete c.img; }
  c.state ||= (c.ivl ? 'review' : 'new'); c.ease ||= 2.5; c.ivl ||= 0; c.step ||= 0;
  c.reps ||= 0; c.lapses ||= 0; c.deck ||= 'Unsorted'; c.imgQ ||= ''; c.imgA ||= '';
  return c;
};
async function save(c, quiet) {
  c.updated = now(); c._dirty = 1;
  if (!C.includes(c)) C.push(c);
  if (!quiet) await put('cards', c);
  later();
}
const blank = () => fix({ id: crypto.randomUUID(), q: '', a: '', x: '', deck: '', due: now(), deleted: false, created: now() });

// ---------- dates ----------
const dayStart = (t = now()) => { const d = new Date(t - 4 * 3600e3); d.setHours(4, 0, 0, 0); return d.getTime(); }; // day flips at 4am like Anki
const dayKey = t => { const d = new Date(dayStart(t)); return `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}`; };
const fmt = ms => { const m = ms / MIN; if (m < 60) return Math.max(1, Math.round(m)) + 'm'; if (m < 1440) return Math.round(m / 60) + 'h';
  const d = m / 1440; if (d < 30) return Math.round(d) + 'd'; if (d < 365) return (d / 30).toFixed(1).replace('.0', '') + 'mo'; return (d / 365).toFixed(1).replace('.0', '') + 'y'; };

// ---------- spaced repetition (Anki SM-2 defaults) ----------
const RELEARN = [10]; // minutes
const steps = () => (settings.steps && settings.steps.length ? settings.steps : [1, 10]);
function schedule(c, g) { // g: 0 Again, 1 Hard, 2 Good, 3 Easy → returns new fields
  const n = { state: c.state, step: c.step, ease: c.ease, ivl: c.ivl, lapses: c.lapses }, STEPS = steps();
  if (n.step >= STEPS.length) n.step = STEPS.length - 1;
  let wait; // ms from now, for learning steps
  if (n.state === 'new' || n.state === 'learn') {
    if (g === 0) { n.state = 'learn'; n.step = 0; wait = STEPS[0] * MIN; }
    else if (g === 1) { n.state = 'learn'; wait = (n.step === 0 && STEPS[1] ? (STEPS[0] + STEPS[1]) / 2 : STEPS[n.step]) * MIN; }
    else if (g === 2 && n.step + 1 < STEPS.length) { n.state = 'learn'; n.step++; wait = STEPS[n.step] * MIN; }
    else { n.state = 'review'; n.step = 0; n.ivl = g === 3 ? 4 : 1; }
  } else if (n.state === 'relearn') {
    if (g === 0) wait = RELEARN[0] * MIN;
    else if (g === 1) wait = RELEARN[0] * 1.5 * MIN;
    else { n.state = 'review'; n.ivl = Math.max(1, n.ivl) + (g === 3 ? 1 : 0); }
  } else { // review
    const late = Math.max(0, (dayStart() - c.due) / DAY);
    if (g === 0) { n.lapses++; n.ease = Math.max(1.3, n.ease - 0.2); n.state = 'relearn'; n.ivl = 1; wait = RELEARN[0] * MIN; }
    else if (g === 1) { n.ease = Math.max(1.3, n.ease - 0.15); n.ivl = Math.max(n.ivl + 1, Math.round(n.ivl * 1.2)); }
    else if (g === 2) n.ivl = Math.max(n.ivl + 1, Math.round((n.ivl + late / 2) * n.ease));
    else { n.ease += 0.15; n.ivl = Math.max(n.ivl + 1, Math.round((n.ivl + late) * n.ease * 1.3)); }
  }
  n.ivl = Math.min(n.ivl, 36500);
  n.wait = wait;
  n.due = wait !== undefined ? now() + wait : dayStart() + n.ivl * DAY;
  return n;
}
const label = (c, g) => { const n = schedule(c, g); return n.wait !== undefined ? '<' + fmt(n.wait) : fmt(n.ivl * DAY); };

// ---------- subjects / subsections ----------
const inSel = c => !sel.size || [...sel].some(p => c.deck === p || c.deck.startsWith(p + SEP));
function tree() { // {name, path, kids}
  const root = { kids: {} };
  for (const c of live()) { let node = root, path = '';
    for (const part of c.deck.split(SEP)) { path = path ? path + SEP + part : part; node = node.kids[part] ||= { name: part, path, kids: {} }; } }
  return root;
}
function counts(filter) {
  const cs = live().filter(filter), ds = dayStart();
  const newToday = R.filter(r => r.t >= ds && r.s === 'new').length;
  return {
    nw: Math.min(cs.filter(c => c.state === 'new').length, Math.max(0, settings.newPerDay + extraNew() - newToday)),
    lrn: cs.filter(c => (c.state === 'learn' || c.state === 'relearn') && c.due <= now()).length,
    due: cs.filter(c => c.state === 'review' && c.due <= now()).length,
    total: cs.length,
  };
}
const cnt = k => `<small class="cnt">${k.nw ? `<span class="n">${k.nw} new</span>` : ''}${k.lrn ? `<span class="l">${k.lrn} learning</span>` : ''}${k.due ? `<span class="d">${k.due} due</span>` : ''}${k.total} card${k.total === 1 ? '' : 's'}</small>`;

// ---------- home: choose what to study ----------
const extraNew = () => +localStorage.getItem('extra' + dayKey(now())) || 0;
function moreNew(n) { localStorage.setItem('extra' + dayKey(now()), extraNew() + n); mode = 'normal'; study(); }
let mode = 'normal', practiceQ = [];
function practice() { // study the selection now, without changing the schedule
  practiceQ = live().filter(inSel).sort((a, b) => a.due - b.due).map(c => c.id);
  mode = 'practice'; study();
}
function home() {
  view = 'home'; cur = null; mode = 'normal';
  const draw = node => Object.values(node.kids).sort((a, b) => a.name.localeCompare(b.name)).map(n => {
    const k = counts(c => c.deck === n.path || c.deck.startsWith(n.path + SEP));
    const kids = Object.keys(n.kids).length, isOpen = opened.has(n.path);
    return `<li><div class="node">${kids ? `<button class="chev${isOpen ? ' open' : ''}" data-p="${esc(n.path)}" onclick="fold(this)" aria-label="Show subsections">›</button>` : '<span class="chev-space"></span>'}
      <label><input type="checkbox" data-p="${esc(n.path)}" ${sel.has(n.path) ? 'checked' : ''} onchange="toggle(this)"> ${esc(n.name)}</label></div>
      <div class="node-cnt">${cnt(k)}</div>
      ${kids && isOpen ? `<ul>${draw(n)}</ul>` : ''}</li>`; }).join('');
  const k = counts(inSel);
  const t = draw(tree());
  v.innerHTML = `<h2>Today's rounds</h2>
  <div class="panel"><p style="margin:0 0 6px">${sel.size ? 'Your selection' : 'Everything'}</p>${cnt(k)}
  <p style="margin:14px 0 0">${k.nw + k.lrn + k.due ? '<button class="primary" onclick="study()">Start studying</button>' : ''}
  ${k.total ? `<button class="${k.nw + k.lrn + k.due ? '' : 'primary'}" onclick="practice()">Practice anyway</button>` : ''}
  ${sel.size ? '<button onclick="sel.clear();keepSel();home()">Clear selection</button>' : ''}</p></div>
  <h4>Subjects</h4><p><small>Tick subjects or subsections to study only those. Nothing ticked means everything.</small></p>
  <div class="panel"><ul class="tree">${t || '<li class="soft">No cards yet. Add one, or import from Anki in More.</li>'}</ul></div>`;
}
function toggle(el) { const p = el.dataset.p; el.checked ? sel.add(p) : sel.delete(p); keepSel(); home(); }
let opened = new Set(JSON.parse(localStorage.getItem((window.DB_NAME || '') + 'open') || '[]'));
function fold(el) { const p = el.dataset.p; opened.has(p) ? opened.delete(p) : opened.add(p);
  localStorage.setItem((window.DB_NAME || '') + 'open', JSON.stringify([...opened])); home(); }
const keepSel = () => localStorage.setItem((window.DB_NAME || '') + 'sel', JSON.stringify([...sel]));

// ---------- study ----------
function nextCard() {
  const cs = live().filter(inSel), t = now();
  const lrn = cs.filter(c => (c.state === 'learn' || c.state === 'relearn') && c.due <= t).sort((a, b) => a.due - b.due);
  if (lrn.length) return lrn[0];
  const rev = cs.filter(c => c.state === 'review' && c.due <= t);
  if (rev.length) return rev[Math.floor(Math.random() * rev.length)];
  if (counts(inSel).nw) return cs.filter(c => c.state === 'new').sort((a, b) => (a.created || 0) - (b.created || 0))[0];
  return null;
}
function study() {
  view = 'study'; shown = false;
  cur = mode === 'practice' ? C.find(c => c.id === practiceQ[0]) : nextCard();
  if (!cur) {
    const soon = live().filter(c => inSel(c) && (c.state === 'learn' || c.state === 'relearn')).sort((a, b) => a.due - b.due)[0];
    const newLeft = live().filter(c => inSel(c) && c.state === 'new').length;
    v.innerHTML = `<div class="panel" style="text-align:center;padding:40px 20px"><h2>${mode === 'practice' ? 'Practice done' : 'All caught up'}</h2>
      <p class="soft">${mode === 'practice' ? 'You went through every card in your selection.' : soon ? `Your next learning card is back in ${fmt(soon.due - now())}.` : 'Nothing is due here right now. You can still practise.'}</p>
      <p><button class="primary" onclick="practice()">${mode === 'practice' ? 'Practice again' : 'Practice anyway'}</button></p>
      ${newLeft && mode !== 'practice' ? `<p><button onclick="moreNew(10)">Learn ${Math.min(10, newLeft)} more new cards</button></p>` : ''}
      <button onclick="home()">Back to subjects</button></div>`;
    mode = 'normal';
    clearTimeout(study.t); if (soon && soon.due - now() < 30 * MIN) study.t = setTimeout(() => { if (view === 'study') study(); }, soon.due - now() + 500); // comes back by itself
    return;
  }
  const k = counts(inSel);
  v.innerHTML = `<p style="display:flex;justify-content:space-between;gap:8px;flex-wrap:wrap"><small>${esc(cur.deck.split(SEP).join(' › '))} · <a href="#" onclick="edit('${cur.id}');return false" style="color:var(--soft)">edit</a></small>${mode === 'practice' ? `<small class="cnt"><span class="d">Practice</span>${practiceQ.length} left · doesn't change the schedule</small>` : cnt(k)}</p>
  <div id="card" onclick="flip()">${esc(cur.q).replace(/\n/g, '<br>')}${imgTag(cur.imgQ)}<br><small>tap to show answer</small></div><div id="btns"></div>`;
  fillImgs();
}
function flip() {
  if (shown) return; shown = true;
  const el = document.getElementById('card'); el.classList.add('flip'); setTimeout(() => {
  el.innerHTML = `${esc(cur.q).replace(/\n/g, '<br>')}${imgTag(cur.imgQ)}<hr><b>${esc(cur.a).replace(/\n/g, '<br>')}</b>${imgTag(cur.imgA)}${cur.x ? `<div class="x">${esc(cur.x)}</div>` : ''}`;
  fillImgs(); }, 240); setTimeout(() => el.classList.remove('flip'), 520);
  if (mode === 'practice') { document.getElementById('btns').innerHTML =
    [['Again', 'in 3 cards'], ['Hard', 'in 8 cards'], ['Good', 'done'], ['Easy', 'done']].map(([t, l], g) =>
    `<button class="g${g}" onclick="grade(${g})">${t}<small>${l}</small></button>`).join(''); return; }
  document.getElementById('btns').innerHTML = ['Again', 'Hard', 'Good', 'Easy'].map((t, g) =>
    `<button class="g${g}" onclick="grade(${g})">${t}<small>${label(cur, g)}</small></button>`).join('');
}
async function grade(g) {
  if (mode === 'practice') {
    const id = practiceQ.shift(); if (g < 2) practiceQ.splice(Math.min(practiceQ.length, g === 0 ? 3 : 8), 0, id); // Again/Hard come back later in the session
    const rev = { id: crypto.randomUUID(), card: cur.id, t: now(), g, s: 'practice', ivl: cur.ivl, deck: cur.deck, _dirty: 1 };
    R.push(rev); await put('revs', rev); later(); return study();
  }
  const before = cur.state, n = schedule(cur, g);
  if (n.state === 'review' && n.wait === undefined && n.ivl > 2) { // small random spread, like Anki
    n.ivl = Math.max(1, n.ivl + Math.round((Math.random() * 2 - 1) * Math.max(1, n.ivl * 0.05)));
    n.due = dayStart() + n.ivl * DAY;
  }
  delete n.wait; Object.assign(cur, n); cur.reps++;
  const rev = { id: crypto.randomUUID(), card: cur.id, t: now(), g, s: before, ivl: cur.ivl, deck: cur.deck, _dirty: 1 };
  R.push(rev); await put('revs', rev);
  await save(cur); study();
}

// ---------- pictures ----------
const urls = {};
const imgTag = p => p ? `<img data-p="${esc(p)}">` : '';
async function fillImgs() {
  for (const el of v.querySelectorAll('img[data-p]')) {
    const p = el.dataset.p;
    if (!urls[p]) { const b = await get('imgs', p); if (b) urls[p] = URL.createObjectURL(b); }
    if (urls[p]) el.src = urls[p];
  }
}
function shrink(blob) { // max 1200px JPEG
  return new Promise(res => {
    const im = new Image();
    im.onload = () => { const s = Math.min(1, 1200 / Math.max(im.width, im.height)), c = document.createElement('canvas');
      c.width = im.width * s; c.height = im.height * s; c.getContext('2d').drawImage(im, 0, 0, c.width, c.height); c.toBlob(res, 'image/jpeg', 0.8); };
    im.onerror = () => res(null);
    im.src = URL.createObjectURL(blob);
  });
}
const imgPath = c => `${user ? user.id : 'local'}/${c.id}_${now()}_${Math.random().toString(36).slice(2, 6)}.jpg`;
async function setImg(c, field, blob) { // blob: null = remove
  if (c[field]) { (c._up || []).includes(c[field]) ? c._up = c._up.filter(p => p !== c[field]) : (c._old ||= []).push(c[field]); await del('imgs', c[field]); }
  c[field] = '';
  if (blob) { c[field] = imgPath(c); await put('imgs', blob, c[field]); (c._up ||= []).push(c[field]); }
}

// ---------- add / edit ----------
let editing = null, pics = {};
function edit(id) {
  view = 'edit'; pics = {};
  editing = C.find(c => c.id === id) || null;
  const e = editing || blank(), parts = (editing ? e.deck : [...sel][0] || '').split(SEP);
  const subjects = Object.keys(tree().kids).sort();
  const subs = [...new Set(live().map(c => c.deck.split(SEP).slice(1).join(SEP)).filter(Boolean))].sort();
  const picRow = (f, t) => `<p>${t}: <input type="file" accept="image/*" onchange="pick(this,'${f}')"></p>
    <div id="pv_${f}">${e[f] ? imgTag(e[f]) + `<button onclick="pics.${f}=null;pv_${f}.innerHTML='(removed)'">Remove</button>` : ''}</div>`;
  v.innerHTML = `<h3>${editing ? 'Edit card' : 'New card'}</h3>
  <input id="sub" list="dls" placeholder="Subject (e.g. Anatomy)" value="${esc(parts[0])}">
  <input id="sec" list="dlc" placeholder="Subsection (optional, e.g. Heart)" value="${esc(parts.slice(1).join(SEP))}">
  <datalist id="dls">${subjects.map(s => `<option value="${esc(s)}">`).join('')}</datalist>
  <datalist id="dlc">${subs.map(s => `<option value="${esc(s)}">`).join('')}</datalist>
  <textarea id="q" rows="3" placeholder="Question">${esc(e.q)}</textarea>
  ${picRow('imgQ', 'Picture on the question')}
  <textarea id="a" rows="3" placeholder="Answer">${esc(e.a)}</textarea>
  ${picRow('imgA', 'Picture on the answer')}
  <textarea id="x" rows="3" placeholder="Explanation (optional)">${esc(e.x)}</textarea>
  <button class="primary" onclick="saveCard()">Save card</button>
  ${editing ? `<button onclick="resetCard('${e.id}')">Reset progress</button><button onclick="delCard('${e.id}')">Delete</button>` : ''}`;
  fillImgs();
}
async function pick(inp, f) {
  pics[f] = await shrink(inp.files[0]);
  document.getElementById('pv_' + f).innerHTML = pics[f] ? `<img src="${URL.createObjectURL(pics[f])}" style="max-width:100%;max-height:200px">` : 'Could not read this picture.';
}
async function saveCard() {
  const g = id => document.getElementById(id).value.trim();
  if (!g('q') || !g('a')) return alert('Question and answer are needed.');
  if (!g('sub')) return alert('Please give it a subject.');
  const c = editing || blank();
  Object.assign(c, { q: g('q'), a: g('a'), x: g('x'), deck: [g('sub'), ...g('sec').split(SEP).map(s => s.trim()).filter(Boolean)].join(SEP) });
  for (const f of IMG) if (f in pics) await setImg(c, f, pics[f]);
  await save(c);
  if (editing) { view === 'edit' && cur && cur.id === c.id ? study() : browse(); }
  else { alert('Saved.'); edit(); }
}
async function resetCard(id) {
  if (!confirm('Start this card from scratch (as new)?')) return;
  const c = C.find(c => c.id === id); Object.assign(c, { state: 'new', step: 0, ivl: 0, ease: 2.5, due: now() }); await save(c); browse();
}
async function delCard(id) {
  if (!confirm('Delete this card?')) return;
  const c = C.find(c => c.id === id);
  for (const f of IMG) await setImg(c, f, null);
  c.deleted = true; await save(c); browse();
}

// ---------- browse ----------
let search = '';
function browse() {
  view = 'browse'; cur = null;
  const s = search.toLowerCase();
  const cs = live().filter(c => inSel(c) && (!s || (c.q + ' ' + c.a + ' ' + c.x + ' ' + c.deck).toLowerCase().includes(s)));
  v.innerHTML = `<input placeholder="Search cards" value="${esc(search)}" oninput="search=this.value;clearTimeout(window.bt);window.bt=setTimeout(browse,300)">
  <p><small>${sel.size ? 'In your selected subjects' : 'All subjects'} · ${cs.length} cards · tap one to edit</small></p><ul class="browse">` +
  cs.slice(0, 300).map(c => `<li onclick="edit('${c.id}')"><b>${esc(c.q.slice(0, 120))}</b> — ${esc(c.a.slice(0, 80))}${c.imgQ || c.imgA ? ' <small>· photo</small>' : ''}<br>
  <small>${esc(c.deck.split(SEP).join(' › '))} · ${c.state === 'review' ? 'every ' + fmt(c.ivl * DAY) : c.state}${c._dirty && SYNC ? ' · not synced' : ''}</small></li>`).join('') +
  `</ul>${cs.length > 300 ? '<small>Showing the first 300 — search to narrow down.</small>' : ''}`;
  setTimeout(() => { const i = v.querySelector('input'); if (search) { i.focus(); i.setSelectionRange(99, 99); } });
}

// ---------- stats ----------
function stats() {
  view = 'stats';
  const days = new Map(); for (const r of R) days.set(dayKey(r.t), (days.get(dayKey(r.t)) || 0) + 1);
  // streaks
  let streak = 0, t = dayStart(); if (!days.has(dayKey(t))) t -= DAY;
  while (days.has(dayKey(t))) { streak++; t -= DAY; }
  let best = 0, run = 0; const first = R.length ? dayStart(R.reduce((m, r) => Math.min(m, r.t), now())) : dayStart();
  for (let d = first; d <= dayStart(); d += DAY) { run = days.has(dayKey(d)) ? run + 1 : 0; best = Math.max(best, run); }
  const today = days.get(dayKey(now())) || 0;
  // heatmap: last 18 weeks
  const weeks = 18, start = dayStart() - (weeks * 7 - 1) * DAY, max = Math.max(1, ...days.values());
  let heat = '<div class="heat">', hi = 0;
  for (let d = start; d <= dayStart(); d += DAY) { const n = days.get(dayKey(d)) || 0;
    heat += `<div title="${new Date(d).toLocaleDateString()}: ${n}" style="animation-delay:${hi++ * 4}ms${n ? `;background:var(--accent);opacity:${0.3 + 0.7 * n / max}` : ''}"></div>`; }
  heat += '</div>';
  // reviews per day, last 30 days
  const last30 = Array.from({ length: 30 }, (_, i) => { const d = dayStart() - (29 - i) * DAY; return [d, days.get(dayKey(d)) || 0]; });
  const m30 = Math.max(1, ...last30.map(x => x[1]));
  const bars = last30.map(([d, n], i) => `<div class="row"><span>${new Date(d).getDate()}/${new Date(d).getMonth() + 1}</span>
    ${n ? `<div class="bar" style="width:${n / m30 * 70}%;background:var(--accent);animation-delay:${i * 15}ms"></div>` : ''}<span>${n || ''}</span></div>`).join('');
  // retention per week (review cards answered not-Again)
  const ret = Array.from({ length: 8 }, (_, i) => { const end = dayStart() + DAY - i * 7 * DAY, from = end - 7 * DAY;
    const rs = R.filter(r => r.t >= from && r.t < end && r.s === 'review'); return [from, rs.length, rs.filter(r => r.g > 0).length]; }).reverse();
  const retBars = ret.map(([d, n, ok]) => `<div class="row"><span>${new Date(d).getDate()}/${new Date(d).getMonth() + 1}</span>
    ${n ? `<div class="bar" style="width:${ok / n * 70}%;background:var(--good)"></div><span>${Math.round(ok / n * 100)}% of ${n}</span>` : '<small>no reviews</small>'}</div>`).join('');
  // answer buttons, last 30 days
  const r30 = R.filter(r => r.t >= dayStart() - 29 * DAY), btn = [0, 1, 2, 3].map(g => r30.filter(r => r.g === g).length);
  const btnRows = ['Again', 'Hard', 'Good', 'Easy'].map((n, g) => `<div class="row"><span>${n}</span>
    <div class="bar" style="width:${r30.length ? btn[g] / r30.length * 70 : 0}%;background:var(--${['again', 'hard', 'good', 'easy'][g]})"></div><span>${btn[g]} (${r30.length ? Math.round(btn[g] / r30.length * 100) : 0}%)</span></div>`).join('');
  // card maturity
  const L = live(), mat = [['New', c => c.state === 'new'], ['Learning', c => c.state === 'learn' || c.state === 'relearn'],
    ['Young (< 3 weeks)', c => c.state === 'review' && c.ivl < 21], ['Mature (3+ weeks)', c => c.state === 'review' && c.ivl >= 21]]
    .map(([n, f]) => `<li>${n}: ${L.filter(f).length}</li>`).join('');
  // forecast: due in next 7 days
  const fc = Array.from({ length: 7 }, (_, i) => { const e = dayStart() + (i + 1) * DAY; return L.filter(c => c.state === 'review' && c.due < e && (i === 0 || c.due >= e - DAY)).length; });
  v.innerHTML = `<h2>Your progress</h2>
  <div class="hero"><div><b class="flame">${streak}</b><small>day streak</small></div><div><b>${today}</b><small>reviews today</small></div><div><b>${best}</b><small>best streak</small></div></div>
  <div class="panel"><h4 style="margin-top:0">Consistency</h4><small>Last ${weeks} weeks · ${R.length} reviews in total</small><div style="margin-top:10px">${heat}</div></div>
  <div class="panel">
  <h4 style="margin-top:0">Reviews per day</h4><small>Last 30 days</small>${bars}</div><div class="panel">
  <h4 style="margin-top:0">Remembered</h4><small>Review cards not marked Again, per week (week starting)</small>${retBars}</div><div class="panel">
  <h4 style="margin-top:0">Answer buttons</h4><small>Last 30 days</small>${btnRows}</div><div class="panel">
  <h4 style="margin-top:0">Cards</h4><ul>${mat}</ul></div><div class="panel"><h4 style="margin-top:0">Coming up</h4><p><small>${fc.map((n, i) => `${i === 0 ? 'today' : i === 1 ? 'tomorrow' : 'in ' + i + 'd'}: ${n}`).join(' · ')}</small></p></div>`;
}

// ---------- more: import, settings, backup, account ----------
function more() {
  view = 'more';
  const th = localStorage.getItem('theme') || 'auto';
  v.innerHTML = `<h2>More</h2><div class="panel"><h4 style="margin-top:0">Appearance</h4>
  <small>Auto follows the day: blush morning, matcha day, golden evening, dark night.</small><p>${['auto', 'light', 'dark'].map(m =>
    `<button class="${m === th ? 'primary' : ''}" onclick="localStorage.setItem('theme','${m}');applyTheme();more()">${m[0].toUpperCase() + m.slice(1)}</button>`).join('')}</p></div>
  <div class="panel"><h4 style="margin-top:0">Import from Anki</h4>
  <p><small>Works with a single deck (<b>.apkg</b>), the whole collection (<b>.colpkg</b>), or a <b>.zip</b> with one of those inside — no need to unzip. In Anki: File → Export…, choose the format, tick <b>Include scheduling information</b> and <b>Include media</b>. Big collections take a minute — keep the app open until it says Done.</small></p>
  <label style="display:block;margin:6px 0"><input type="checkbox" id="ankiPics" checked> Import pictures too <small>(untick if the phone runs out of space)</small></label>
  <input type="file" onchange="ankiImport(this)"><p id="ai" class="soft"></p></div>
  <div class="panel"><h4 style="margin-top:0">Import text</h4><small>One card per line: question ; answer ; explanation ; Subject::Subsection (tabs also work)</small>
  <textarea id="imp" rows="5"></textarea><button onclick="bulk()">Import text</button></div>
  <div class="panel"><h4 style="margin-top:0">Study settings</h4><label>New cards per day <input id="npd" type="number" min="0" value="${settings.newPerDay}" style="width:100px" onchange="settings.newPerDay=+this.value||0;put('meta',settings,'settings');alert('Saved')"></label>
  <label style="display:block;margin-top:12px">Learning steps in minutes <small>(Anki default: 1 10)</small>
  <input value="${settings.steps.join(' ')}" onchange="const s=this.value.split(/[ ,]+/).map(Number).filter(x=>x>0);if(!s.length)return alert('Enter at least one number');settings.steps=s;put('meta',settings,'settings');alert('Saved')"></label></div>
  <div class="panel"><h4 style="margin-top:0">Backup</h4><small>Text only, no pictures.</small><p><button onclick="exportJson()">Export backup</button></p>
  <small>Restore from a backup file</small><input type="file" accept=".json" onchange="importJson(this)"></div>
  ${SYNC ? `<div class="panel"><h4 style="margin-top:0">Account</h4><p>${esc(user && user.email)}</p><button onclick="sync()">Sync now</button><button onclick="logout()">Sign out</button></div>` : ''}`;
}
async function ankiImport(inp) {
  const out = document.getElementById('ai'), file = inp.files[0]; if (!file) return;
  const tick = () => new Promise(r => setTimeout(r)); // let the screen update during long imports
  let n = 0, skipped = 0, pics = 0, batch = [];
  const mb = (file.size / 1048576).toFixed(0), withPics = document.getElementById('ankiPics').checked;
  try {
    out.textContent = `Opening ${file.name} (${mb} MB)… this can take a minute for a whole collection.`; await tick();
    const { cards, media, decks } = await readAnki(file);
    out.textContent = `Found ${cards.length} cards in ${decks} decks. Importing…`; await tick();
    const have = new Set(live().map(c => c.deck + '|' + c.q + '|' + c.a));
    n = 0; skipped = 0; pics = 0; batch = [];
    const base = now();
    for (const k of cards) {
      const key = k.deck + '|' + k.q + '|' + k.a;
      if (have.has(key)) { skipped++; continue; } have.add(key);
      const c = Object.assign(blank(), { q: k.q, a: k.a, x: k.x, deck: k.deck, state: k.state, ivl: k.ivl, ease: k.ease,
        reps: k.reps, lapses: k.lapses, due: k.due, created: base + n }); // keeps Anki's order for new cards
      if (withPics) for (const [f, name] of [['imgQ', k.imgQ], ['imgA', k.imgA]]) if (name) {
        const raw = await media(name);
        if (raw) { const b = await shrink(new Blob([raw])); if (b) { c[f] = imgPath(c); await put('imgs', b, c[f]); (c._up ||= []).push(c[f]); pics++; } }
      }
      c.updated = now(); c._dirty = 1; C.push(c); batch.push(c); n++;
      if (batch.length === 500 || (withPics && pics && pics % 50 === 0 && batch.length)) { await putMany('cards', batch); batch = []; out.textContent = `Importing… ${n} of ${cards.length} cards, ${pics} pictures`; await tick(); }
    }
    await putMany('cards', batch); later();
    out.textContent = `Done: ${n} cards with ${pics} pictures${skipped ? ` (${skipped} already here, skipped)` : ''}.`;
    alert(`Imported ${n} cards`);
  } catch (e) {
    if (batch && batch.length) await putMany('cards', batch).catch(() => {});
    out.textContent = /quota|space/i.test(String(e.name) + e.message) ? 'The phone ran out of storage for this app. Cards imported so far are saved — try again with "Import pictures too" unticked.'
      : 'Import failed: ' + (e.message || e) + (file.size > 300 * 1048576
      ? '. If the file is in iCloud or another app, save it to the iPhone first (Files → On My iPhone) and pick it from there.'
      : '. If it is a new Anki version, try exporting again with "Support older Anki versions" ticked.');
  }
}
async function bulk() {
  let n = 0; const list = [];
  for (const l of document.getElementById('imp').value.split('\n')) {
    if (!l.trim() || l.startsWith('#')) continue;
    const [q, a, x, d] = l.split(l.includes('\t') ? '\t' : ';').map(s => (s || '').trim());
    if (q && a) { const c = Object.assign(blank(), { q, a, x: x || '', deck: d || [...sel][0] || 'Unsorted', updated: now(), _dirty: 1 }); C.push(c); list.push(c); n++; }
  }
  await putMany('cards', list); later(); alert(`Imported ${n} cards.`); more();
}
function exportJson() {
  const f = new File([JSON.stringify(live().map(({ _dirty, _up, _old, ...c }) => c))], 'isasanki-backup.json', { type: 'application/json' });
  if (navigator.canShare && navigator.canShare({ files: [f] })) return navigator.share({ files: [f] }).catch(() => {});
  const a = document.createElement('a'); a.href = URL.createObjectURL(f); a.download = f.name; a.click();
}
function importJson(inp) {
  const r = new FileReader();
  r.onload = async () => { let n = 0; const list = [];
    for (const c of JSON.parse(r.result)) if (!C.find(x => x.id === c.id)) { fix(c); c.imgQ = c.imgA = ''; c.updated = now(); c._dirty = 1; C.push(c); list.push(c); n++; }
    await putMany('cards', list); later(); alert(`Added ${n} cards.`); home(); };
  r.readAsText(inp.files[0]);
}

// ---------- sync (only when SYNC_ON) ----------
let syncing = false, again = false;
const st = t => document.getElementById('st').textContent = t;
async function sync() {
  if (!SYNC || !user) return;
  if (!navigator.onLine) return st('offline');
  if (syncing) { again = true; return; }
  syncing = true; st('syncing…');
  try {
    for (const c of C.filter(c => c._dirty)) {
      const stamp = c.updated;
      for (const p of c._up || []) { const b = await get('imgs', p);
        if (b) { const { error } = await sb.storage.from('images').upload(p, b, { upsert: true, contentType: 'image/jpeg' }); if (error) throw error; } }
      if ((c._old || []).length) await sb.storage.from('images').remove(c._old);
      const { _dirty, _up, _old, ...row } = c;
      const { error } = await sb.from('cards').upsert({ ...row, user_id: user.id }); if (error) throw error;
      if (c.updated === stamp) { delete c._dirty; delete c._up; delete c._old; await put('cards', c); }
    }
    const rs = R.filter(r => r._dirty);
    if (rs.length) { const { error } = await sb.from('reviews').upsert(rs.map(({ _dirty, ...r }) => ({ ...r, user_id: user.id })), { ignoreDuplicates: true });
      if (error) throw error; rs.forEach(r => delete r._dirty); await putMany('revs', rs); }
    for (const [table, key] of [['cards', 'lastC'], ['reviews', 'lastR']]) {
      let last = (await get('meta', key)) || '1970-01-01T00:00:00Z', got;
      do {
        const { data, error } = await sb.from(table).select('*').gt('synced_at', last).order('synced_at').limit(500);
        if (error) throw error; got = data.length;
        for (const row of data) { const { user_id, synced_at, ...x } = row; last = synced_at;
          if (table === 'reviews') { if (!R.find(r => r.id === x.id)) { R.push(x); await put('revs', x); } continue; }
          const l = C.find(c => c.id === x.id);
          if (l && l._dirty && l.updated > x.updated) continue;
          if (!x.deleted) for (const f of IMG) if (x[f] && !(await get('imgs', x[f]))) {
            const { data: b } = await sb.storage.from('images').download(x[f]); if (b) await put('imgs', b, x[f]); }
          if (l) { for (const f of IMG) if (l[f] && l[f] !== x[f]) await del('imgs', l[f]); Object.keys(l).forEach(k => delete l[k]); Object.assign(l, fix(x)); }
          else C.push(fix(x));
          await put('cards', l || x);
        }
        await put('meta', last, key);
      } while (got === 500);
    }
    st('synced ' + new Date().toTimeString().slice(0, 5));
    if (view === 'home' || view === 'browse') ({ home, browse })[view]();
  } catch (e) { st('sync error: ' + (e.message || e)); }
  syncing = false;
  if (again) { again = false; sync(); }
}
if (SYNC) { addEventListener('online', sync); document.addEventListener('visibilitychange', () => { if (!document.hidden) sync(); }); }

function login(msg = '') {
  document.getElementById('nav').hidden = true;
  v.innerHTML = `<h2>Welcome back</h2><p class="soft">${esc(msg)}</p>
  <input id="em" type="email" placeholder="Email" autocomplete="username">
  <input id="pw" type="password" placeholder="Password" autocomplete="current-password">
  <button class="primary" onclick="signIn()">Sign in</button>`;
}
async function signIn() {
  const { data, error } = await sb.auth.signInWithPassword({ email: em.value.trim(), password: pw.value });
  if (error) return login(error.message);
  await begin(data.session.user);
}
async function begin(u) {
  if (u) { user = { id: u.id, email: u.email }; await put('meta', user, 'user');
    for (const c of C) for (const f of IMG) if (c[f] && c[f].startsWith('local/')) { // move pictures made before sign-in
      const b = await get('imgs', c[f]), p = user.id + c[f].slice(5); if (b) await put('imgs', b, p); await del('imgs', c[f]); c[f] = p; (c._up ||= []).push(p); await save(c); } }
  document.getElementById('nav').hidden = false;
  home(); sync();
}
async function logout() {
  if ((C.some(c => c._dirty) || R.some(r => r._dirty)) && !confirm('Some changes are not synced yet and will be lost. Sign out anyway?')) return;
  await sb.auth.signOut();
  for (const s of ['cards', 'imgs', 'meta', 'revs']) await tx(s, 'readwrite', s2 => s2.clear());
  C = []; R = []; user = null; login();
}

// ---------- start ----------
(async () => {
  if (navigator.storage && navigator.storage.persist) navigator.storage.persist();
  C = (await all('cards')).map(fix); R = await all('revs');
  settings = Object.assign(settings, await get('meta', 'settings'));
  if (!SYNC) return begin(null);
  const { data } = await sb.auth.getSession().catch(() => ({ data: {} }));
  const u = data?.session?.user || await get('meta', 'user'); // offline: last signed-in user
  u ? begin(u) : login();
})();
