'use strict';
/* Recipe Keeper
   Data model = Mela's .melarecipe format (id, title, text, images[base64], categories[], yield,
   prepTime, cookTime, totalTime, ingredients, instructions, notes, nutrition, link)
   + favorite, rating (0-5), lastCooked (YYYY-MM-DD), addedAt (ms timestamp).
   Lines starting with "#" in ingredients, instructions and notes are section headings. */

const LIMITS = {
  file: 50 * 1024 * 1024,       // max size of one imported file
  unzipped: 150 * 1024 * 1024,  // max total decompressed size of one .melarecipes archive
  entries: 5000,                // max files inside one archive
  images: 12,                   // max photos per recipe
  pixels: 60e6,                 // max photo resolution accepted for decoding
  field: 200000                 // max characters per text field
};
const MELA = ['id', 'title', 'text', 'images', 'categories', 'yield', 'prepTime', 'cookTime', 'totalTime',
  'ingredients', 'instructions', 'notes', 'nutrition', 'link'];

let idb = null, recipes = [];
const S = { id: null, form: null, q: '', cat: '', sort: pref('rk-sort') || 'az', scale: 1 };
const done = {};
const $ = s => document.querySelector(s);
const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
const str = x => x == null ? '' : String(x);
const clip = (x, n = LIMITS.field) => str(x).slice(0, n);
const B64 = /^[A-Za-z0-9+/]+={0,2}$/;
const src = b => 'data:image/' + (b.startsWith('iVBOR') ? 'png' : 'jpeg') + ';base64,' + b;
const pad = n => String(n).padStart(2, '0');
const today = () => { const d = new Date(); return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()); };
const fmtDate = iso => new Date(iso + 'T00:00:00').toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' });

function pref(k, v) {
  try {
    if (v === undefined) return localStorage.getItem(k);
    if (v === null) localStorage.removeItem(k); else localStorage.setItem(k, v);
  } catch (e) {}
  return null;
}

/* Only known fields survive, every field is type-checked and size-capped. */
function norm(r) {
  r = r && typeof r === 'object' ? r : {};
  const rating = Number(r.rating), added = Number(r.addedAt);
  return {
    id: clip(r.id, 100).trim() || uid(),
    title: clip(r.title, 300).trim() || 'Untitled',
    text: clip(r.text),
    images: (Array.isArray(r.images) ? r.images : [])
      .filter(x => typeof x === 'string').map(x => x.replace(/\s+/g, ''))
      .filter(x => x.length > 16 && B64.test(x)).slice(0, LIMITS.images),
    categories: [...new Set((Array.isArray(r.categories) ? r.categories : [])
      .map(c => clip(c, 60).trim()).filter(Boolean))].slice(0, 30),
    yield: clip(r.yield, 100), prepTime: clip(r.prepTime, 100), cookTime: clip(r.cookTime, 100), totalTime: clip(r.totalTime, 100),
    ingredients: clip(r.ingredients), instructions: clip(r.instructions), notes: clip(r.notes), nutrition: clip(r.nutrition),
    link: clip(r.link, 2000).trim(),
    favorite: !!r.favorite,
    rating: Number.isFinite(rating) ? Math.max(0, Math.min(5, Math.round(rating))) : 0,
    lastCooked: /^\d{4}-\d{2}-\d{2}$/.test(str(r.lastCooked)) ? str(r.lastCooked) : '',
    addedAt: Number.isFinite(added) && added > 0 ? added : 0
  };
}

/* ---------- storage (IndexedDB, roomy enough for photos) ---------- */
const openDb = () => new Promise((res, rej) => {
  const q = indexedDB.open('recipe-keeper', 1);
  q.onupgradeneeded = () => q.result.createObjectStore('r', { keyPath: 'id' });
  q.onsuccess = () => res(q.result);
  q.onerror = () => rej(q.error);
});
const tx = (mode, f) => new Promise((res, rej) => {
  const t = idb.transaction('r', mode), q = f(t.objectStore('r'));
  t.oncomplete = () => res(q && q.result);
  t.onerror = t.onabort = () => rej(t.error);
});
async function store(r) {
  try { await tx('readwrite', s => s.put(r)); return true; }
  catch (e) { toast('Could not save. Browser storage is blocked or full.'); return false; }
}
async function unstore(id) { try { await tx('readwrite', s => s.delete(id)); } catch (e) {} }

/* ---------- helpers ---------- */
function h(tag, attrs = {}, ...kids) {
  const el = document.createElement(tag);
  for (const k in attrs) {
    const v = attrs[k];
    if (k === 'class') el.className = v;
    else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (k === 'selected' || k === 'hidden') el[k] = !!v;
    else if (v !== false && v != null) el.setAttribute(k, v === true ? '' : v);
  }
  for (const c of kids.flat()) if (c != null && c !== false) el.append(c);
  return el;
}
let tt;
function toast(m, action) {
  const t = $('#toast');
  t.replaceChildren(h('span', {}, m), ...(action ? [h('button', { class: 'toast-btn', onclick: () => { t.classList.remove('on'); action.fn(); } }, action.label)] : []));
  t.classList.toggle('has-action', !!action);
  t.classList.add('on');
  clearTimeout(tt); tt = setTimeout(() => t.classList.remove('on'), action ? 6000 : 2800);
}
function choose(title, msg, opts) {
  return new Promise(res => {
    const d = h('dialog', { class: 'dlg' }, h('h2', {}, title), h('p', {}, msg),
      h('div', { class: 'dlg-actions' }, ...opts.map(([v, label, cls]) =>
        h('button', { class: 'btn ' + (cls || 'ghost'), onclick: () => d.close(v) }, label))));
    d.addEventListener('close', () => { res(d.returnValue || null); d.remove(); });
    document.body.append(d); d.showModal();
  });
}
function blocks(s) {
  const out = []; let cur = null;
  for (const raw of s.split('\n')) {
    const l = raw.trim();
    if (!l) continue;
    if (l.startsWith('#')) { cur = { h: l.replace(/^#+\s*/, ''), items: [] }; out.push(cur); }
    else { if (!cur) { cur = { h: '', items: [] }; out.push(cur); } cur.items.push(l); }
  }
  return out;
}
function dl(name, obj) {
  const a = h('a', { href: URL.createObjectURL(new Blob([JSON.stringify(obj)], { type: 'application/json' })), download: name });
  document.body.append(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 5000);
}
/* Re-encodes any photo through a canvas: resizes it and strips EXIF/GPS metadata. */
function shrink(blob) {
  return new Promise((res, rej) => {
    const img = new Image(), u = URL.createObjectURL(blob);
    img.onload = () => {
      try {
        const w = img.naturalWidth, ht = img.naturalHeight;
        if (!w || !ht || w * ht > LIMITS.pixels) throw new Error('bad size');
        const k = Math.min(1, 1400 / Math.max(w, ht)), c = document.createElement('canvas');
        c.width = Math.round(w * k); c.height = Math.round(ht * k);
        c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
        res(c.toDataURL('image/jpeg', 0.82).split(',')[1]);
      } catch (e) { rej(e); } finally { URL.revokeObjectURL(u); }
    };
    img.onerror = () => { URL.revokeObjectURL(u); rej(new Error('not an image')); };
    img.src = u;
  });
}
function b64ToBlob(b) {
  const bin = atob(b), a = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) a[i] = bin.charCodeAt(i);
  const type = a[0] === 0x89 && a[1] === 0x50 ? 'image/png' : a[0] === 0xFF && a[1] === 0xD8 ? 'image/jpeg'
    : a[0] === 0x47 && a[1] === 0x49 ? 'image/gif' : a[8] === 0x57 && a[9] === 0x45 ? 'image/webp' : '';
  return new Blob([a], type ? { type } : {});
}
async function copyText(t) {
  try { await navigator.clipboard.writeText(t); return true; } catch (e) {}
  const ta = h('textarea', { class: 'offscreen' }, t);
  document.body.append(ta); ta.focus(); ta.select(); ta.setSelectionRange(0, t.length);
  let ok = false;
  try { ok = document.execCommand('copy'); } catch (e) {}
  ta.remove();
  return ok;
}

/* ---------- screen wake lock (keeps the phone awake while viewing or editing a recipe) ---------- */
let wl = null, wlBusy = false;
const awakeOn = () => pref('rk-awake') !== 'off';
const shouldAwake = () => awakeOn() && !!(S.id || S.form) && document.visibilityState === 'visible';
async function keepAwake() {
  if (!shouldAwake()) { releaseAwake(); return; }
  if (wl || wlBusy || !('wakeLock' in navigator)) return;
  wlBusy = true;
  try { wl = await navigator.wakeLock.request('screen'); wl.addEventListener('release', () => { wl = null; }); }
  catch (e) { wl = null; }
  wlBusy = false;
  if (!shouldAwake()) releaseAwake();
}
function awakeBtn() {
  const on = awakeOn();
  return h('button', { class: 'chip awake no-print' + (on ? ' on' : ''), 'aria-pressed': on ? 'true' : 'false',
    title: on ? 'Screen stays on while a recipe is open. Tap to let it sleep.' : 'Tap to keep the screen on while a recipe is open.',
    onclick: () => {
      pref('rk-awake', on ? 'off' : null);
      if (!on && !('wakeLock' in navigator)) toast('This browser cannot keep the screen on');
      else toast(on ? 'Screen can sleep again' : 'Screen will stay on');
      render();
    } }, on ? '☀ Screen on' : 'Screen can sleep');
}
function releaseAwake() { if (wl) { wl.release().catch(() => {}); wl = null; } }
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') { keepAwake(); tick(); }
});

/* ---------- theme ---------- */
const THEMES = { auto: 'Auto', light: 'Light', dark: 'Dark' };
function applyTheme(t) {
  const root = document.documentElement;
  if (t === 'light' || t === 'dark') root.setAttribute('data-theme', t); else root.removeAttribute('data-theme');
  const b = $('#theme');
  b.textContent = (t === 'dark' ? '☾ ' : t === 'light' ? '☀ ' : '') + THEMES[t || 'auto'];
  b.setAttribute('aria-label', 'Theme: ' + THEMES[t || 'auto'] + '. Tap to change.');
  const meta = document.querySelector('meta[name=theme-color]');
  if (meta) meta.setAttribute('content', getComputedStyle(root).getPropertyValue('--bg').trim() || '#FAF6EF');
}
$('#theme').addEventListener('click', () => {
  const cur = pref('rk-theme') || 'auto', next = cur === 'auto' ? 'light' : cur === 'light' ? 'dark' : 'auto';
  pref('rk-theme', next === 'auto' ? null : next);
  applyTheme(next);
});
matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => applyTheme(pref('rk-theme') || 'auto'));
$('#home').addEventListener('click', () => {
  if (S.form && !confirm('Leave without saving?')) return;
  S.form = null; S.id = null; releaseAwake(); render(); scrollTo(0, 0);
});

/* ---------- navigation ---------- */
function openRecipe(id) { S.id = id; S.scale = 1; done[id] = { i: new Set(), s: new Set() }; keepAwake(); render(); scrollTo(0, 0); }
function back() { S.id = null; releaseAwake(); render(); scrollTo(0, 0); }
function go(f) { f(); render(); scrollTo(0, 0); }
function render() {
  const y = scrollY;
  const v = S.form ? viewForm() : S.id ? viewRecipe() : viewList();
  $('#app').replaceChildren(...[].concat(v).filter(Boolean));
  scrollTo(0, y);
  tick();
  keepAwake();
}

/* ---------- times ---------- */
const HOUR_U = /^(h|hr|hrs|hour|hours|ore|ora|oră)$/i;
function minutesOf(s) {
  s = str(s);
  const iso = s.match(/^P(?:T)?(?:(\d+)H)?(?:(\d+)M)?$/i);
  if (iso && (iso[1] || iso[2])) return (+iso[1] || 0) * 60 + (+iso[2] || 0);
  let t = 0, hit = false;
  for (const m of s.matchAll(/(\d+(?:[.,]\d+)?)\s*(hours|hour|hrs|hr|h|ore|oră|ora|minutes|minute|minut|mins|min|m)(?!\p{L})/giu)) {
    hit = true;
    const v = parseFloat(m[1].replace(',', '.'));
    t += HOUR_U.test(m[2]) ? v * 60 : v;
  }
  if (!hit && /^\s*\d+\s*$/.test(s)) return +s;
  return hit ? t : Infinity;
}
const timeOf = r => r.totalTime ? minutesOf(r.totalTime) : minutesOf(r.prepTime) + minutesOf(r.cookTime);

/* ---------- recipe list ---------- */
const byTitle = (a, b) => a.title.localeCompare(b.title);
const SORTS = {
  az: byTitle,
  new: (a, b) => (b.addedAt - a.addedAt) || byTitle(a, b),
  quick: (a, b) => (timeOf(a) - timeOf(b)) || byTitle(a, b),
  rating: (a, b) => (b.rating - a.rating) || byTitle(a, b),
  cooked: (a, b) => b.lastCooked.localeCompare(a.lastCooked) || byTitle(a, b)
};
function filtered() {
  const q = S.q.trim().toLowerCase();
  return recipes.filter(r => (S.cat === '★' ? r.favorite : !S.cat || r.categories.includes(S.cat)) &&
    (!q || [r.title, r.text, r.categories.join(' '), r.ingredients, r.instructions, r.notes].join(' ').toLowerCase().includes(q)));
}
function surprise() {
  const list = filtered();
  if (!list.length) { toast(recipes.length ? 'Nothing matches the current filter' : 'Add a few recipes first'); return; }
  openRecipe(list[Math.floor(Math.random() * list.length)].id);
}

function viewList() {
  const grid = h('div', { class: 'grid' });
  drawGrid(grid);
  const cats = [...new Set(recipes.flatMap(r => r.categories))].sort((a, b) => a.localeCompare(b));
  const chip = (label, val) => h('button', { class: 'chip' + (S.cat === val ? ' on' : ''), 'aria-pressed': S.cat === val ? 'true' : 'false',
    onclick: () => { S.cat = S.cat === val ? '' : val; render(); } }, label);
  const file = h('input', { type: 'file', accept: '.melarecipe,.melarecipes,.json,application/json,application/zip', multiple: true, hidden: true,
    onchange: e => { const f = [...e.target.files]; e.target.value = ''; importFiles(f); } });
  const sort = h('select', { class: 'select', 'aria-label': 'Sort recipes', onchange: e => { S.sort = e.target.value; pref('rk-sort', S.sort); drawGrid(grid); } },
    ...[['az', 'A to Z'], ['new', 'Recently added'], ['quick', 'Quickest first'], ['rating', 'Top rated'], ['cooked', 'Recently cooked']]
      .map(([v, l]) => h('option', { value: v, selected: S.sort === v }, l)));
  return [
    h('div', { class: 'top' },
      h('div', {}, h('h1', {}, 'Recipes'), h('p', { class: 'meta' }, recipes.length === 1 ? '1 recipe saved' : recipes.length + ' recipes saved')),
      h('button', { class: 'btn', onclick: () => go(() => { S.form = { id: null }; }) }, '+ New recipe')),
    h('input', { type: 'search', placeholder: 'Search titles, ingredients, steps', value: S.q, 'aria-label': 'Search recipes',
      oninput: e => { S.q = e.target.value; drawGrid(grid); } }),
    recipes.length ? h('div', { class: 'tools' }, sort, h('button', { class: 'btn ghost sm', onclick: surprise }, '🎲 Surprise me')) : null,
    h('div', { class: 'chips' }, recipes.some(r => r.favorite) ? chip('★ Favorites', '★') : null, ...cats.map(c => chip(c, c))),
    grid,
    h('h2', {}, 'Import and backup'),
    h('p', { class: 'meta' }, 'Import .melarecipe or .melarecipes files exported from Mela, or a Recipe Keeper backup. Recipes are stored on this device only, so export a backup now and then.'),
    h('div', { class: 'actions' },
      h('button', { class: 'btn ghost', onclick: () => file.click() }, 'Import'),
      h('button', { class: 'btn ghost', onclick: () => recipes.length ? dl('recipe-keeper-backup-' + today() + '.json', recipes) : toast('Nothing to export yet') }, 'Export all'),
      file)
  ];
}

function drawGrid(el) {
  const rs = filtered().sort(SORTS[S.sort] || byTitle);
  el.replaceChildren(...(rs.length
    ? rs.map(r => {
        const sub = [r.totalTime, r.rating ? '★ ' + r.rating : ''].filter(Boolean).join('  ·  ');
        return h('button', { class: 'tile', onclick: () => openRecipe(r.id) },
          r.images[0] ? h('img', { src: src(r.images[0]), alt: '', loading: 'lazy' }) : h('span', { class: 'ph', 'aria-hidden': 'true' }, r.title.charAt(0).toUpperCase()),
          h('b', {}, r.title),
          sub ? h('small', {}, sub) : null);
      })
    : [h('p', { class: 'empty' }, recipes.length ? 'No recipe matches.' : 'Your recipe box is empty. Import from Mela or tap New recipe.')]));
}

/* ---------- serving scaler ---------- */
const FR = { '½': 1 / 2, '¼': 1 / 4, '¾': 3 / 4, '⅓': 1 / 3, '⅔': 2 / 3, '⅛': 1 / 8 };
const NUM = '(?:\\d+\\s+\\d+/\\d+|\\d+/\\d+|\\d+(?:[.,]\\d+)?[½¼¾⅓⅔⅛]?|[½¼¾⅓⅔⅛])';
const LEAD = new RegExp('^(' + NUM + ')(?:\\s*[-\\u2013]\\s*(' + NUM + '))?(?!\\d)');
function parseNum(s) {
  s = s.trim(); let m;
  if ((m = s.match(/^(\d+)\s+(\d+)\/(\d+)$/))) return +m[3] ? +m[1] + m[2] / m[3] : NaN;
  if ((m = s.match(/^(\d+)\/(\d+)$/))) return +m[2] ? m[1] / m[2] : NaN;
  const f = FR[s.slice(-1)];
  if (f) return (s.length > 1 ? parseFloat(s.slice(0, -1).replace(',', '.')) : 0) + f;
  return parseFloat(s.replace(',', '.'));
}
function fmtNum(x, comma) {
  const dec = v => comma ? String(v).replace('.', ',') : String(v);
  if (x >= 100) return String(Math.round(x / 5) * 5);
  if (x >= 10) return String(Math.round(x));
  if (x < 0.1) return dec(Math.round(x * 100) / 100);
  const w = Math.floor(x), f = x - w;
  if (f < 0.06) return String(w);
  if (f > 0.94) return String(w + 1);
  for (const [s, v] of Object.entries(FR)) if (Math.abs(f - v) < 0.04) return (w || '') + s;
  return dec(Math.round(x * 10) / 10);
}
function scaleLine(t, k) {
  if (k === 1) return t;
  const m = t.match(LEAD);
  if (!m) return t;
  const a = parseNum(m[1]), b = m[2] ? parseNum(m[2]) : NaN;
  if (!Number.isFinite(a)) return t;
  const comma = /\d,\d/.test(m[0]);
  return fmtNum(a * k, comma) + (Number.isFinite(b) ? '-' + fmtNum(b * k, comma) : '') + t.slice(m[0].length);
}

/* ---------- copy ingredients as a checklist ---------- */
const UNITS = 'kg|g|mg|ml|cl|dl|l|oz|lb|tsp|tbsp|cups?|linguri[țt][ăae]|lingur[ăa]|linguri|buc|bucăți|bucată|felii|felie|căni|cană|cățel|căței|fire|fir|plic|pachet|conserv[ăa]|cutie|legătur[ăa]|praf|strop|mână';
const QTY = new RegExp('^(\\d[\\d.,/]*(?:\\s*[-\\u2013]\\s*\\d[\\d.,/]*)?|[½¼¾⅓⅔⅛]|\\d+[½¼¾⅓⅔⅛])\\s*(?:(' + UNITS + ')(?!\\p{L}))?\\s*(.*)$', 'iu');
function fmtIngredients(r, k) {
  const cap = s => s.charAt(0).toUpperCase() + s.slice(1);
  return blocks(r.ingredients).map(b => [b.h, ...b.items.map(raw => {
    const t = scaleLine(raw, k), m = t.match(QTY), g = t.match(/^(.+?)\s+((?:după|la) gust)$/i);
    return m && m[3] ? cap(m[3]) + ' — ' + m[1].trim() + (m[2] ? ' ' + m[2] : '')
      : g ? cap(g[1]) + ' — ' + g[2] : cap(t);
  })].filter(Boolean).join('\n')).join('\n\n');
}
function recipeText(r, k) {
  const ing = blocks(r.ingredients).flatMap(b => [b.h ? '\n' + b.h : null, ...b.items.map(t => '• ' + scaleLine(t, k))]).filter(x => x != null);
  let n = 0;
  const steps = blocks(r.instructions).flatMap(b => [b.h ? '\n' + b.h : null, ...b.items.map(t => (++n) + '. ' + t)]).filter(x => x != null);
  return [r.title, r.yield ? 'Servings: ' + scaleLine(r.yield, k) : '', '',
    ing.length ? 'Ingredients' : '', ...ing, '', steps.length ? 'Instructions' : '', ...steps,
    r.link ? '\nSource: ' + r.link : ''].join('\n').replace(/\n{3,}/g, '\n\n').trim();
}
async function share(r, k) {
  const text = recipeText(r, k);
  if (navigator.share) {
    try { await navigator.share({ title: r.title, text }); return; }
    catch (e) { if (e && e.name === 'AbortError') return; }
  }
  toast(await copyText(text) ? 'Recipe copied, paste it anywhere' : 'Could not share');
}

/* ---------- step timers ---------- */
const TIMER_RE = /(\d+(?:[.,]\d+)?)(?:\s*(?:-|–|to|or|sau)\s*\d+(?:[.,]\d+)?)?\s*(hours|hour|hrs|hr|h|ore|oră|ora|minutes|minute|minut|mins|min|seconds|second|secunde|secs|sec)(?!\p{L})/giu;
function findTimers(t) {
  const out = [];
  for (const m of t.matchAll(TIMER_RE)) {
    const v = parseFloat(m[1].replace(',', '.')), u = m[2].toLowerCase();
    const sec = HOUR_U.test(u) ? v * 3600 : /^sec|^second/.test(u) ? v : v * 60;
    if (sec >= 5 && sec <= 48 * 3600) out.push({ sec: Math.round(sec), label: m[0].trim() });
  }
  return out.slice(0, 3);
}
const timers = new Map();
let ticker = null, actx = null;
function clock(s) {
  s = Math.max(0, Math.ceil(s));
  const hh = Math.floor(s / 3600), mm = Math.floor(s % 3600 / 60), ss = s % 60;
  return (hh ? hh + ':' + pad(mm) : mm) + ':' + pad(ss);
}
function timerText(k, label) {
  const T = timers.get(k);
  if (!T) return '⏱ ' + label;
  if (T.done) return '⏰ Time is up, tap to clear';
  return '⏱ ' + clock((T.end - Date.now()) / 1000) + '  ·  tap to stop';
}
function toggleTimer(k, tm) {
  if (timers.has(k)) timers.delete(k);
  else { timers.set(k, { end: Date.now() + tm.sec * 1000, label: tm.label, done: false }); unlockAudio(); }
  tick();
}
function tick() {
  const now = Date.now(); let running = false;
  for (const T of timers.values()) {
    if (!T.done && now >= T.end) { T.done = true; alarm(T); }
    if (!T.done) running = true;
  }
  document.querySelectorAll('[data-t]').forEach(el => {
    const T = timers.get(el.dataset.t);
    el.textContent = timerText(el.dataset.t, el.dataset.label);
    el.classList.toggle('run', !!T && !T.done);
    el.classList.toggle('ring', !!T && T.done);
  });
  if (running && !ticker) ticker = setInterval(tick, 1000);
  if (!running && ticker) { clearInterval(ticker); ticker = null; }
}
function unlockAudio() {
  try {
    actx = actx || new (window.AudioContext || window.webkitAudioContext)();
    if (actx.state === 'suspended') actx.resume();
  } catch (e) { actx = null; }
}
function alarm(T) {
  toast('⏰ Timer done: ' + T.label);
  try { if (navigator.vibrate) navigator.vibrate([300, 150, 300, 150, 300]); } catch (e) {}
  if (!actx) return;
  try {
    const t0 = actx.currentTime;
    for (let i = 0; i < 3; i++) {
      const o = actx.createOscillator(), g = actx.createGain(), s = t0 + i * 0.45;
      o.frequency.value = 880;
      g.gain.setValueAtTime(0.0001, s);
      g.gain.exponentialRampToValueAtTime(0.35, s + 0.02);
      g.gain.exponentialRampToValueAtTime(0.0001, s + 0.32);
      o.connect(g).connect(actx.destination);
      o.start(s); o.stop(s + 0.35);
    }
  } catch (e) {}
}

/* ---------- single recipe ---------- */
async function duplicate(r) {
  const c = norm({ ...r, id: uid(), title: r.title + ' (copy)', addedAt: Date.now(), lastCooked: '', favorite: false });
  recipes.push(c);
  await store(c);
  S.id = c.id; S.form = { id: c.id }; done[c.id] = { i: new Set(), s: new Set() };
  render(); scrollTo(0, 0);
  toast('Copy created, edit away');
}

function viewRecipe() {
  const r = recipes.find(x => x.id === S.id);
  if (!r) { S.id = null; return viewList(); }
  const d = done[r.id] || (done[r.id] = { i: new Set(), s: new Set() });
  const k = S.scale;
  const stats = [['Servings', r.yield ? scaleLine(r.yield, k) : ''], ['Prep', r.prepTime], ['Cook', r.cookTime], ['Total', r.totalTime]].filter(x => x[1]);
  const ingBlocks = blocks(r.ingredients), ib = blocks(r.instructions);
  const canScale = ingBlocks.some(b => b.items.some(t => LEAD.test(t)));
  const total = ib.reduce((a, b) => a + b.items.length, 0);
  let next = 0; while (next < total && d.s.has(next)) next++;
  let ik = 0, sk = 0;
  const ing = ingBlocks.flatMap(b => [b.h ? h('h3', {}, b.h) : null, ...b.items.map(t => {
    const i = ik++;
    return h('button', { class: 'ing' + (d.i.has(i) ? ' on' : ''), 'aria-pressed': d.i.has(i) ? 'true' : 'false',
      onclick: () => { d.i.has(i) ? d.i.delete(i) : d.i.add(i); render(); } },
      h('i', { 'aria-hidden': 'true' }, d.i.has(i) ? '✓' : ''), h('span', {}, scaleLine(t, k)));
  })]);
  const steps = ib.flatMap(b => [b.h ? h('h3', {}, b.h) : null, ...b.items.map(t => {
    const i = sk++, tms = findTimers(t);
    return h('div', { class: 'step' + (d.s.has(i) ? ' done' : i === next ? ' next' : '') },
      h('button', { class: 'step-main', 'aria-pressed': d.s.has(i) ? 'true' : 'false', onclick: () => { d.s.has(i) ? d.s.delete(i) : d.s.add(i); render(); } },
        h('i', { 'aria-hidden': 'true' }, d.s.has(i) ? '✓' : String(i + 1)), h('span', {}, t)),
      tms.length ? h('div', { class: 'timers' }, ...tms.map((tm, j) => {
        const key = r.id + ':' + i + ':' + j;
        return h('button', { class: 'timer', 'data-t': key, 'data-label': tm.label, onclick: () => toggleTimer(key, tm) }, timerText(key, tm.label));
      })) : null);
  })]);
  const notes = blocks(r.notes).flatMap(b => [b.h ? h('h3', {}, b.h) : null, ...b.items.map(t => h('p', {}, t))]);
  const isToday = r.lastCooked === today();
  return [
    h('div', { class: 'top no-print' },
      h('button', { class: 'link', onclick: back }, '← All recipes'),
      h('div', { class: 'top-r' }, awakeBtn(), h('button', { class: 'star', 'aria-label': r.favorite ? 'Remove from favorites' : 'Add to favorites', 'aria-pressed': r.favorite ? 'true' : 'false',
        onclick: () => { r.favorite = !r.favorite; store(r); render(); } }, r.favorite ? '★' : '☆'))),
    r.images.length ? h('div', { class: 'hero' }, ...r.images.map(b => h('img', { src: src(b), alt: '' }))) : null,
    h('h1', {}, r.title),
    r.text ? h('p', { class: 'lead' }, r.text) : null,
    r.categories.length ? h('div', { class: 'tags no-print' }, ...r.categories.map(c => h('button', { class: 'chip', onclick: () => { S.id = null; S.cat = c; releaseAwake(); render(); scrollTo(0, 0); } }, c))) : null,
    stats.length ? h('div', { class: 'stats' }, ...stats.map(([l, v]) => h('div', {}, h('b', {}, v), h('span', {}, l)))) : null,
    h('div', { class: 'row no-print' },
      h('div', { class: 'rate', role: 'group', 'aria-label': 'Your rating' }, ...[1, 2, 3, 4, 5].map(n =>
        h('button', { class: 'rstar', 'aria-label': n + (n > 1 ? ' stars' : ' star'), 'aria-pressed': r.rating === n ? 'true' : 'false',
          onclick: () => { r.rating = r.rating === n ? 0 : n; store(r); render(); } }, r.rating >= n ? '★' : '☆'))),
      h('button', { class: 'btn ghost sm', onclick: () => { r.lastCooked = isToday ? '' : today(); store(r); render(); if (!isToday) toast('Marked as cooked today'); } },
        isToday ? '✓ Cooked today' : 'I cooked this'),
      r.lastCooked && !isToday ? h('span', { class: 'meta' }, 'Last cooked ' + fmtDate(r.lastCooked)) : null),
    h('div', { class: 'quick no-print' },
      h('button', { class: 'btn ghost sm', onclick: () => share(r, k) }, 'Share'),
      h('button', { class: 'btn ghost sm', onclick: () => window.print() }, 'Print'),
      h('button', { class: 'btn ghost sm', onclick: () => duplicate(r) }, 'Duplicate')),
    ...(ing.length ? [
      h('div', { class: 'top sec' }, h('h2', {}, 'Ingredients'),
        h('button', { class: 'btn ghost sm no-print', onclick: async () => toast(await copyText(fmtIngredients(r, k)) ? 'Ingredients copied' : 'Could not copy') }, 'Copy list')),
      canScale ? h('div', { class: 'scale', role: 'group', 'aria-label': 'Scale servings' },
        h('span', { class: 'meta' }, 'Scale'),
        ...[[0.5, '½×'], [1, '1×'], [2, '2×'], [3, '3×']].map(([v, l]) =>
          h('button', { class: 'chip' + (k === v ? ' on' : ''), 'aria-pressed': k === v ? 'true' : 'false', onclick: () => { S.scale = v; render(); } }, l))) : null,
      ...ing] : []),
    ...(steps.length ? [h('h2', {}, 'Instructions'), ...steps,
      d.s.size || d.i.size ? h('button', { class: 'btn ghost no-print', onclick: () => { d.s.clear(); d.i.clear(); render(); } }, 'Reset checks') : null] : []),
    ...(notes.length ? [h('h2', {}, 'Notes'), ...notes] : []),
    r.nutrition ? h('h2', {}, 'Nutrition') : null,
    r.nutrition ? h('p', { class: 'pre' }, r.nutrition) : null,
    r.link ? h('h2', {}, 'Source') : null,
    r.link ? h('p', {}, /^https?:\/\//i.test(r.link) ? h('a', { href: r.link, target: '_blank', rel: 'noopener noreferrer' }, r.link) : r.link) : null,
    h('div', { class: 'actions mt no-print' },
      h('button', { class: 'btn', onclick: () => go(() => { S.form = { id: r.id }; }) }, 'Edit'),
      h('button', { class: 'btn ghost', onclick: () => {
        const out = {}; for (const f of MELA) out[f] = r[f]; out.favorite = r.favorite;
        dl((r.title.replace(/[\\/:*?"<>|]+/g, '').trim() || 'recipe') + '.melarecipe', out);
      } }, 'Export'))
  ];
}

/* ---------- add / edit ---------- */
function viewForm() {
  const r = S.form.id ? recipes.find(x => x.id === S.form.id) : null;
  const imgs = [...(r ? r.images : [])], v = {};
  const fld = (k, label, rows, hint, ph) => {
    const val = r ? (Array.isArray(r[k]) ? r[k].join(', ') : r[k]) : '';
    v[k] = rows ? h('textarea', { id: 'f-' + k, rows, placeholder: ph || '' }, val) : h('input', { id: 'f-' + k, placeholder: ph || '', value: val });
    return h('div', {}, h('label', { for: 'f-' + k }, label), v[k], hint ? h('p', { class: 'hint' }, hint) : null);
  };
  const box = h('div', { class: 'thumbs' });
  const drawImgs = () => box.replaceChildren(...imgs.map((b, i) => h('div', { class: 'th' },
    h('img', { src: src(b), alt: '' }),
    h('button', { class: 'x', 'aria-label': 'Remove photo', onclick: () => { imgs.splice(i, 1); drawImgs(); } }, '×'))));
  drawImgs();
  const pick = h('input', { type: 'file', accept: 'image/*', multiple: true, hidden: true, onchange: async e => {
    const files = [...e.target.files]; e.target.value = '';
    for (const f of files) {
      if (imgs.length >= LIMITS.images) { toast('Max ' + LIMITS.images + ' photos per recipe'); break; }
      if (f.size > LIMITS.file) { toast('That photo is too large'); continue; }
      try { imgs.push(await shrink(f)); } catch (_) { toast('Could not read that photo'); }
    }
    drawImgs();
  } });
  const onSave = async () => {
    const title = v.title.value.trim();
    if (!title) { toast('Add a title first'); v.title.focus(); return; }
    const c = k => v[k].value.split('\n').map(x => x.trim()).filter(Boolean).join('\n');
    const rec = norm({ ...(r || {}), id: r ? r.id : uid(), addedAt: r ? r.addedAt : Date.now(), title, text: v.text.value.trim(), images: imgs,
      categories: v.categories.value.split(',').map(x => x.trim()).filter(Boolean),
      yield: v.yield.value.trim(), prepTime: v.prepTime.value.trim(), cookTime: v.cookTime.value.trim(), totalTime: v.totalTime.value.trim(),
      ingredients: c('ingredients'), instructions: c('instructions'), notes: c('notes'), nutrition: c('nutrition'), link: v.link.value.trim() });
    const i = recipes.findIndex(x => x.id === rec.id);
    if (i >= 0) recipes[i] = rec; else recipes.push(rec);
    S.form = null; openRecipe(rec.id);
    if (await store(rec)) toast('Recipe saved');
  };
  const onDelete = async () => {
    const gone = r;
    recipes = recipes.filter(x => x !== gone);
    await unstore(gone.id);
    S.form = null; S.id = null; releaseAwake(); render(); scrollTo(0, 0);
    toast('Recipe deleted', { label: 'Undo', fn: async () => { recipes.push(gone); await store(gone); render(); toast('Recipe restored'); } });
  };
  return [
    h('div', { class: 'top' }, h('h1', {}, r ? 'Edit recipe' : 'New recipe'), awakeBtn()),
    fld('title', 'Title', 0, '', 'e.g. Chili con carne'),
    fld('text', 'Description', 2),
    fld('categories', 'Categories', 0, 'Separate with commas.'),
    h('label', {}, 'Photos'), box,
    h('button', { class: 'btn ghost', onclick: () => pick.click() }, 'Add photo'), pick,
    h('div', { class: 'g2' }, fld('yield', 'Servings'), fld('prepTime', 'Prep time'), fld('cookTime', 'Cook time'), fld('totalTime', 'Total time')),
    fld('ingredients', 'Ingredients', 8, 'One per line. Start a line with # for a section heading.'),
    fld('instructions', 'Instructions', 9, 'One step per line. Start a line with # for a section heading. Times like "20 min" become tap-to-start timers.'),
    fld('notes', 'Notes', 4, 'Section headings work here too.'),
    fld('nutrition', 'Nutrition', 4),
    fld('link', 'Source', 0, '', 'Web address or book name'),
    h('div', { class: 'actions mt' },
      h('button', { class: 'btn', onclick: onSave }, 'Save recipe'),
      h('button', { class: 'btn ghost', onclick: () => go(() => { S.form = null; }) }, 'Cancel')),
    r ? h('div', { class: 'actions' }, h('button', { class: 'btn danger', onclick: onDelete }, 'Delete recipe')) : null
  ];
}

/* ---------- import (.melarecipe, .melarecipes zip, or backup .json) ---------- */
class ImportError extends Error {}
async function inflate(data, max) {
  const rd = new Blob([data]).stream().pipeThrough(new DecompressionStream('deflate-raw')).getReader();
  const parts = []; let len = 0;
  for (;;) {
    const { done: end, value } = await rd.read();
    if (end) break;
    len += value.length;
    if (len > max) { rd.cancel().catch(() => {}); throw new ImportError('too large'); }
    parts.push(value);
  }
  const out = new Uint8Array(len); let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
}
async function unzip(buf) {
  const v = new DataView(buf), u = new Uint8Array(buf), td = new TextDecoder(), out = [], size = buf.byteLength;
  const need = (o, n) => { if (o < 0 || o + n > size) throw new ImportError('damaged archive'); };
  let e = size - 22;
  const stop = Math.max(0, e - 65557);
  while (e >= stop && v.getUint32(e, true) !== 0x06054b50) e--;
  if (e < stop) throw new ImportError('damaged archive');
  let n = v.getUint16(e + 10, true), p = v.getUint32(e + 16, true), total = 0;
  if (n > LIMITS.entries) throw new ImportError('too many files');
  while (n--) {
    need(p, 46);
    if (v.getUint32(p, true) !== 0x02014b50) throw new ImportError('damaged archive');
    const m = v.getUint16(p + 10, true), cs = v.getUint32(p + 20, true), nl = v.getUint16(p + 28, true),
      xl = v.getUint16(p + 30, true), cl = v.getUint16(p + 32, true), lo = v.getUint32(p + 42, true);
    need(p + 46, nl);
    const name = td.decode(u.subarray(p + 46, p + 46 + nl));
    p += 46 + nl + xl + cl;
    if (!name.endsWith('.melarecipe') || name.includes('__MACOSX')) continue;
    need(lo, 30);
    const s = lo + 30 + v.getUint16(lo + 26, true) + v.getUint16(lo + 28, true);
    need(s, cs);
    let data = u.subarray(s, s + cs);
    if (m === 8) data = await inflate(data, LIMITS.unzipped - total);
    else if (m !== 0) continue;
    total += data.length;
    if (total > LIMITS.unzipped) throw new ImportError('too large');
    out.push(td.decode(data));
  }
  return out;
}
async function readFile(f) {
  if (f.size > LIMITS.file) throw new ImportError('too large');
  const buf = await f.arrayBuffer(), u = new Uint8Array(buf);
  const texts = u[0] === 0x50 && u[1] === 0x4B ? await unzip(buf) : [new TextDecoder().decode(buf)];
  const out = [];
  for (const t of texts) {
    let j;
    try { j = JSON.parse(t); } catch (e) { continue; }
    for (const x of [].concat(j)) if (x && typeof x === 'object' && x.title) out.push(x);
  }
  return out;
}
/* Imported photos go through the same canvas re-encode as camera photos, which strips metadata. */
async function cleanImages(list) {
  const out = []; let lost = 0;
  for (const b of list) {
    try { out.push(await shrink(b64ToBlob(b))); } catch (e) { lost++; }
  }
  return { images: out, lost };
}
let importing = false;
async function importFiles(files) {
  if (importing || !files.length) return;
  importing = true;
  try {
    const raw = [], failed = [];
    for (const f of files) {
      try { const list = await readFile(f); if (list.length) raw.push(...list); else failed.push(f.name + ' (no recipes)'); }
      catch (e) { failed.push(f.name + ' (' + (e instanceof ImportError ? e.message : 'unreadable') + ')'); }
    }
    if (!raw.length) { toast('Nothing imported. ' + failed.join(', ')); return; }
    const recs = raw.map(norm);
    const clash = recs.filter(x => recipes.some(y => y.id === x.id)).length;
    let mode = 'replace';
    if (clash) {
      mode = await choose(clash === 1 ? '1 recipe already exists' : clash + ' recipes already exist',
        'Some recipes in this import have the same ID as recipes you already have. What should happen to them?',
        [['replace', 'Replace mine with the imported ones', 'btn'], ['both', 'Keep both'], ['skip', 'Skip them, keep mine'], ['cancel', 'Cancel import']]);
      if (!mode || mode === 'cancel') return;
    }
    toast('Importing ' + recs.length + (recs.length === 1 ? ' recipe' : ' recipes'));
    let n = 0, skipped = 0, lost = 0;
    for (const rec of recs) {
      const i = recipes.findIndex(y => y.id === rec.id);
      if (i >= 0 && mode === 'skip') { skipped++; continue; }
      if (i >= 0 && mode === 'both') rec.id = uid();
      if (i >= 0 && mode === 'replace' && !rec.addedAt) rec.addedAt = recipes[i].addedAt;
      if (!rec.addedAt) rec.addedAt = Date.now();
      const img = await cleanImages(rec.images);
      rec.images = img.images; lost += img.lost;
      const j = recipes.findIndex(y => y.id === rec.id);
      if (j >= 0) recipes[j] = rec; else recipes.push(rec);
      if (await store(rec)) n++;
    }
    render();
    const msg = [n ? 'Imported ' + n + (n === 1 ? ' recipe' : ' recipes') : 'Nothing imported',
      skipped ? skipped + ' skipped' : '', lost ? lost + (lost === 1 ? ' photo' : ' photos') + ' could not be read' : '',
      failed.length ? 'Failed: ' + failed.join(', ') : ''].filter(Boolean).join('. ');
    toast(msg);
  } finally { importing = false; }
}

/* ---------- start ---------- */
applyTheme(pref('rk-theme') || 'auto');
(async () => {
  try {
    idb = await openDb();
    recipes = (await tx('readonly', s => s.getAll())).map(norm);
    if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => {});
  } catch (e) { toast('Browser storage is blocked, recipes will not be saved'); }
  render();
})();
if ('serviceWorker' in navigator && (location.protocol === 'https:' || location.hostname === 'localhost')) {
  navigator.serviceWorker.register('sw.js').catch(() => {});
}
