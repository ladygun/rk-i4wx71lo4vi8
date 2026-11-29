'use strict';
/* Recipe Keeper
   Recipe fields: id, title, text, images[photo ids or https image addresses], categories[], yield, prepTime, cookTime, totalTime,
   ingredients, instructions, notes, nutrition, link, favorite, lastCooked (YYYY-MM-DD),
   addedAt, updatedAt (ms timestamps). Photos live in their own store as JPEG Blobs, loaded only when shown.
   Web images are never downloaded or stored: only their https address is kept, and they load from the web when shown.
   Export file format: { format: "recipe-keeper", version: 1, exportedAt, part?, parts?, recipes: [...] },
   where each exported recipe carries its photos as base64 JPEG strings in "images" (web images stay as their address).
   Large backups are split into parts; every part is a normal, importable file.
   Untagged files (plain recipe or array, e.g. backups from the first version) import only after a warning.
   Lines starting with "#" in ingredients, instructions and notes are section headings. */

const MB = 1024 * 1024;
const LIMITS = {
  file: 100 * MB,         // max size of a tagged Recipe Keeper file (export parts stay well under this)
  untagged: 50 * MB,      // max size of an untagged file
  part: 40 * MB,          // target size of one backup part
  files: 200,             // max files per import (backups can come in many parts)
  recipes: 5000,          // max recipes per file
  images: 12,             // max photos per recipe
  importImages: 3000,     // max photos per import
  importBytes: 600 * MB,  // max photo bytes stored per import
  photoB64: 20 * MB,      // max base64 length of one imported photo
  photoBytes: 3 * MB,     // max stored size of one photo
  pixels: 25e6,           // max photo resolution accepted for decoding
  edge: 1400,             // photos are stored at most this many pixels wide or tall
  field: 200000,          // max characters per text field
  timerLine: 300,         // steps longer than this are not scanned for timers
  chips: 40,              // category chips shown before "more"
  page: 300               // recipe tiles shown before "show more"
};
const FRAMED = (() => { try { return window.top !== window.self; } catch (e) { return true; } })();
// Replaced with the release date and time (UTC) on every deploy, see .github/workflows/static.yml. Keep it on one line.
const APP_VERSION = 'dev';
const SORT_KEYS = ['az', 'new', 'cooked'];
const THEME_KEYS = ['auto', 'light', 'dark'];

let idb = null, recipes = [];
const S = {
  id: null, form: null, q: '', cat: '', scale: 1, allCats: false, limit: LIMITS.page, select: null,
  sort: SORT_KEYS.includes(pref('rk-sort')) ? pref('rk-sort') : 'az', fatal: '', persisted: null
};
const done = new Map();
const $ = s => document.querySelector(s);
const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 10);
const pid = () => 'p' + uid();
const str = x => typeof x === 'string' ? x : (typeof x === 'number' && Number.isFinite(x)) ? String(x) : '';
const toNum = x => typeof x === 'number' ? x : (typeof x === 'string' && x.trim()) ? Number(x) : NaN;
const clip = (x, n = LIMITS.field) => str(x).slice(0, n);
const B64 = /^[A-Za-z0-9+/]+={0,2}$/;
const PID = /^p[a-z0-9]{6,40}$/;
const pad = n => String(n).padStart(2, '0');
const today = () => { const d = new Date(); return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()); };
const fmtDate = iso => new Date(iso + 'T00:00:00').toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' });
const byId = id => recipes.find(r => r.id === id);
const plural = (n, one, many) => n + ' ' + (n === 1 ? one : many);
/* A web image address: https only, no embedded user name or password. Returns the normalized address or ''. */
function remoteURL(x) {
  if (typeof x !== 'string' || x.length > 2000) return '';
  let u;
  try { u = new URL(x.trim()); } catch (e) { return ''; }
  if (u.protocol !== 'https:' || u.username || u.password || !u.hostname) return '';
  return u.href.length <= 2000 ? u.href : '';
}
const isRemote = x => typeof x === 'string' && x.startsWith('https://');

function pref(k, v) {
  try {
    if (v === undefined) return localStorage.getItem(k);
    if (v === null) localStorage.removeItem(k); else localStorage.setItem(k, v);
  } catch (e) {}
  return null;
}

/* Only known fields survive, every field is type-checked and size-capped.
   stored = true keeps photo ids (records from this device); imports get photos separately. */
function norm(r, stored) {
  if (!r || typeof r !== 'object' || Array.isArray(r)) throw new Error('not a recipe');
  const added = toNum(r.addedAt), updated = toNum(r.updatedAt);
  const imgs = Array.isArray(r.images) ? r.images.slice(0, 50) : [];
  return {
    id: clip(r.id, 100).trim() || uid(),
    title: clip(r.title, 300).trim() || 'Untitled',
    text: clip(r.text),
    images: stored ? imgs.map(x => typeof x !== 'string' ? '' : PID.test(x) ? x : remoteURL(x)).filter(Boolean).slice(0, LIMITS.images) : [],
    categories: [...new Set((Array.isArray(r.categories) ? r.categories.slice(0, 100) : [])
      .map(c => clip(c, 60).replace(/,/g, ' ').replace(/\s+/g, ' ').trim()).filter(Boolean))].slice(0, 30),
    yield: clip(r.yield, 100), prepTime: clip(r.prepTime, 100), cookTime: clip(r.cookTime, 100), totalTime: clip(r.totalTime, 100),
    ingredients: clip(r.ingredients), instructions: clip(r.instructions), notes: clip(r.notes), nutrition: clip(r.nutrition),
    link: clip(r.link, 2000).trim(),
    favorite: r.favorite === true,
    lastCooked: /^\d{4}-\d{2}-\d{2}$/.test(str(r.lastCooked)) ? str(r.lastCooked) : '',
    addedAt: Number.isFinite(added) && added > 0 ? added : 0,
    updatedAt: Number.isFinite(updated) && updated > 0 ? updated : 0
  };
}
/* Images inside an imported recipe, in order: { url } for web images, { b64 } for photos. Validated and size-capped. */
function rawImages(r) {
  const out = [];
  for (const x of (Array.isArray(r.images) ? r.images.slice(0, LIMITS.images) : [])) {
    if (typeof x !== 'string' || x.length <= 16 || x.length > LIMITS.photoB64) continue;
    const url = remoteURL(x);
    if (url) { out.push({ url }); continue; }
    const b64 = x.replace(/\s+/g, '');
    if (B64.test(b64)) out.push({ b64 });
  }
  return out;
}
function setInMemory(rec) {
  const i = recipes.findIndex(x => x.id === rec.id);
  if (i >= 0) recipes[i] = rec; else recipes.push(rec);
}

/* ---------- storage (IndexedDB: "r" = recipes, "p" = photos) ---------- */
function openDb() {
  return new Promise((res, rej) => {
    const q = indexedDB.open('recipe-keeper', 2);
    q.onupgradeneeded = e => {
      const db = q.result, t = q.transaction;
      if (e.oldVersion < 1) db.createObjectStore('r', { keyPath: 'id' });
      if (e.oldVersion < 2) {
        const ps = db.createObjectStore('p', { keyPath: 'id' });
        if (e.oldVersion >= 1) {
          // Move photos out of the recipe records (version 1 kept them inline as base64).
          t.objectStore('r').openCursor().onsuccess = ev => {
            const c = ev.target.result;
            if (!c) return;
            const rec = c.value, ids = [];
            for (const b of (Array.isArray(rec.images) ? rec.images : []).slice(0, LIMITS.images)) {
              try {
                if (typeof b !== 'string' || b.length > LIMITS.photoB64 || !B64.test(b)) continue;
                const bytes = b64ToBytes(b), id = pid();
                ps.put({ id, blob: new Blob([bytes], { type: sniff(bytes) }) });
                ids.push(id);
              } catch (err) {}
            }
            rec.images = ids;
            c.update(rec);
            c.continue();
          };
        }
      }
    };
    q.onsuccess = () => {
      const db = q.result;
      db.onversionchange = () => { db.close(); idb = null; toast('Recipe Keeper was updated in another tab. Reload this one.'); };
      res(db);
    };
    q.onerror = () => rej(q.error);
    q.onblocked = () => toast('Close other Recipe Keeper tabs to finish updating');
  });
}
function tx(stores, mode, f) {
  return new Promise((res, rej) => {
    if (!idb) { rej(new Error('storage not available')); return; }
    let t, q;
    try { t = idb.transaction(stores, mode); q = f(t); } catch (e) { try { t && t.abort(); } catch (_) {} rej(e); return; }
    t.oncomplete = () => res(q && typeof q === 'object' && 'readyState' in q ? q.result : q);
    t.onerror = t.onabort = () => rej(t.error || new Error('aborted'));
  });
}
const getAll = store => tx([store], 'readonly', t => t.objectStore(store).getAll());
const getPhoto = id => tx(['p'], 'readonly', t => t.objectStore('p').get(id));
async function putRecipes(list, newPhotos = [], dropPhotos = []) {
  try {
    await tx(['r', 'p'], 'readwrite', t => {
      const ps = t.objectStore('p'), rs = t.objectStore('r');
      for (const p of newPhotos) ps.put(p);
      for (const id of dropPhotos) ps.delete(id);
      for (const r of list) rs.put(r);
    });
  } catch (e) { toast('Could not save. Storage is blocked or full.'); return false; }
  dropPhotos.forEach(forgetURL);
  changed();
  return true;
}
const putRecipe = (rec, newPhotos, dropPhotos) => putRecipes([rec], newPhotos, dropPhotos);
/* Reads the current stored record, so a stale screen can never resurrect a deleted recipe. */
async function patchRecipe(id, patch) {
  let out = null;
  try {
    await tx(['r'], 'readwrite', t => {
      const s = t.objectStore('r'), g = s.get(id);
      g.onsuccess = () => { if (g.result) { out = { ...g.result, ...patch, updatedAt: Date.now() }; s.put(out); } };
    });
  } catch (e) { toast('Could not save. Storage is blocked or full.'); return null; }
  if (!out) { toast('This recipe was deleted in another window'); await reload(); return null; }
  out = norm(out, true);
  setInMemory(out); changed();
  return out;
}
async function removeRecipes(ids) {
  try { await tx(['r'], 'readwrite', t => { const s = t.objectStore('r'); for (const id of ids) s.delete(id); }); }
  catch (e) { toast('Could not delete. Storage is blocked.'); return false; }
  const gone = new Set(ids);
  recipes = recipes.filter(r => !gone.has(r.id));
  changed();
  return true;
}
/* Photos of deleted or replaced recipes are kept a little while so Undo can bring them back. */
const kept = new Map();
function protect(ids) {
  for (const id of ids) kept.set(id, (kept.get(id) || 0) + 1);
  setTimeout(() => {
    for (const id of ids) { const n = kept.get(id) - 1; if (n > 0) kept.set(id, n); else kept.delete(id); }
    sweep();
  }, 12000);
}
/* Deletes photos no recipe uses any more. Runs inside one transaction so other tabs can't race it. */
async function sweep() {
  try {
    await tx(['r', 'p'], 'readwrite', t => {
      const rq = t.objectStore('r').getAll();
      rq.onsuccess = () => {
        const used = new Set();
        for (const r of rq.result) for (const id of (Array.isArray(r.images) ? r.images : [])) used.add(id);
        const kq = t.objectStore('p').getAllKeys();
        kq.onsuccess = () => {
          for (const k of kq.result) if (!used.has(k) && !kept.has(k)) { t.objectStore('p').delete(k); forgetURL(k); }
        };
      };
    });
  } catch (e) {}
}
async function restoreRecipes(list) {
  if (!(await putRecipes(list))) return;
  list.forEach(setInMemory);
  render();
  toast(list.length === 1 ? 'Recipe restored' : plural(list.length, 'recipe', 'recipes') + ' restored');
}
async function loadAll() {
  const rows = await getAll('r'), out = [];
  for (const x of rows) { try { out.push(norm(x, true)); } catch (e) {} }
  return out;
}
async function reload() {
  try { recipes = await loadAll(); } catch (e) { return; }
  if (!S.form) render();
}

/* Other open tabs refresh when this one changes something. */
let bc = null;
try { bc = new BroadcastChannel('rk|' + location.pathname); bc.onmessage = () => reload(); } catch (e) {}
function changed() { try { if (bc) bc.postMessage(1); } catch (e) {} }

/* ---------- photos ---------- */
const urls = new Map();
function forgetURL(id) { const u = urls.get(id); if (u) { URL.revokeObjectURL(u); urls.delete(id); } }
async function photoURL(id) {
  if (urls.has(id)) return urls.get(id);
  const p = await getPhoto(id);
  if (!p || !(p.blob instanceof Blob)) return null;
  if (!urls.has(id)) urls.set(id, URL.createObjectURL(p.blob));
  return urls.get(id);
}
function photoImg(id) {
  if (isRemote(id)) {
    const web = h('img', { alt: '', src: id, referrerpolicy: 'no-referrer', decoding: 'async', loading: 'lazy' });
    web.addEventListener('error', () => web.classList.add('broken'), { once: true });
    return web;
  }
  const img = h('img', { alt: '' });
  photoURL(id).then(u => { if (u) img.src = u; }, () => {});
  return img;
}
function sniff(a) {
  return a[0] === 0x89 && a[1] === 0x50 ? 'image/png' : a[0] === 0xFF && a[1] === 0xD8 ? 'image/jpeg'
    : a[0] === 0x47 && a[1] === 0x49 ? 'image/gif' : a[8] === 0x57 && a[9] === 0x45 ? 'image/webp' : '';
}
function b64ToBytes(b) {
  const bin = atob(b), a = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) a[i] = bin.charCodeAt(i);
  return a;
}
function blobToB64(blob) {
  return new Promise((res, rej) => {
    const fr = new FileReader();
    fr.onload = () => res(String(fr.result).split(',')[1] || '');
    fr.onerror = () => rej(fr.error);
    fr.readAsDataURL(blob);
  });
}
/* Walks JPEG headers: size, and whether it carries metadata (EXIF, XMP, comments...). */
function jpegInfo(a) {
  if (a[0] !== 0xFF || a[1] !== 0xD8) return null;
  let i = 2, clean = true, complete = false, w = 0, ht = 0;
  while (i + 4 <= a.length) {
    if (a[i] !== 0xFF) return { clean: false, w, h: ht };
    const m = a[i + 1];
    if (m === 0xFF) { i++; continue; }
    if (m === 0x01 || (m >= 0xD0 && m <= 0xD8)) { i += 2; continue; }
    if (m === 0xDA || m === 0xD9) { complete = true; break; }
    const len = (a[i + 2] << 8) | a[i + 3];
    if (len < 2) return { clean: false, w, h: ht };
    // Allowed: APP0 (JFIF), APP14 (Adobe) and APP2 only when it is an ICC colour profile. Anything else may hold metadata.
    const icc = m === 0xE2 && i + 16 <= a.length && String.fromCharCode(...a.subarray(i + 4, i + 15)) === 'ICC_PROFILE';
    if ((m >= 0xE1 && m <= 0xEF && m !== 0xEE && !icc) || m === 0xFE) clean = false;
    if (m >= 0xC0 && m <= 0xCF && m !== 0xC4 && m !== 0xC8 && m !== 0xCC && i + 9 <= a.length) {
      ht = (a[i + 5] << 8) | a[i + 6]; w = (a[i + 7] << 8) | a[i + 8];
    }
    i += 2 + len;
  }
  return { clean: clean && complete, w, h: ht };
}
function pngDims(a) {
  if (a.length < 24 || a[0] !== 0x89 || a[1] !== 0x50 || a[2] !== 0x4E || a[3] !== 0x47) return null;
  const dv = new DataView(a.buffer, a.byteOffset, a.byteLength);
  return { w: dv.getUint32(16), h: dv.getUint32(20) };
}
/* Every photo goes through here. Clean, small JPEGs are kept as they are (no quality loss on restore);
   anything else is decoded and re-encoded through a canvas, which strips EXIF/GPS metadata. */
async function toPhoto(input) {
  const isBlob = input instanceof Blob;
  const head = isBlob ? new Uint8Array(await input.slice(0, 512 * 1024).arrayBuffer()) : input.subarray(0, 512 * 1024);
  const blob = isBlob ? input : new Blob([input], { type: sniff(input) });
  const j = jpegInfo(head), dims = (j && j.w) ? j : pngDims(head);
  if (dims && dims.w * dims.h > LIMITS.pixels) throw new Error('photo resolution too high');
  if (j && j.clean && j.w && Math.max(j.w, j.h) <= LIMITS.edge && blob.size <= LIMITS.photoBytes) {
    return blob.type === 'image/jpeg' ? blob : new Blob([blob], { type: 'image/jpeg' });
  }
  let out = await reencode(blob, 0.82);
  if (out.size > LIMITS.photoBytes) out = await reencode(blob, 0.6);
  if (out.size > LIMITS.photoBytes) throw new Error('photo too large');
  return out;
}
function reencode(blob, quality) {
  return new Promise((res, rej) => {
    const img = new Image(), u = URL.createObjectURL(blob);
    const fail = err => { URL.revokeObjectURL(u); rej(err); };
    img.onload = () => {
      const w = img.naturalWidth, ht = img.naturalHeight;
      if (!w || !ht || w * ht > LIMITS.pixels) { fail(new Error('bad size')); return; }
      try {
        const k = Math.min(1, LIMITS.edge / Math.max(w, ht)), c = document.createElement('canvas');
        c.width = Math.max(1, Math.round(w * k)); c.height = Math.max(1, Math.round(ht * k));
        const g = c.getContext('2d');
        g.fillStyle = '#fff'; g.fillRect(0, 0, c.width, c.height);
        g.drawImage(img, 0, 0, c.width, c.height);
        URL.revokeObjectURL(u);
        c.toBlob(b => b ? res(b) : rej(new Error('encode failed')), 'image/jpeg', quality);
      } catch (e) { fail(e); }
    };
    img.onerror = () => fail(new Error('not an image'));
    img.src = u;
  });
}
/* Photos from older versions may still carry metadata or be oversized: clean them once. */
async function cleanOldPhotos() {
  if (pref('rk-photos-v2') === 'done') return;
  try {
    const keys = await tx(['p'], 'readonly', t => t.objectStore('p').getAllKeys());
    for (const id of keys) {
      try {
        const p = await getPhoto(id);
        if (!p || !(p.blob instanceof Blob)) continue;
        const blob = await toPhoto(p.blob);
        if (blob !== p.blob) { await tx(['p'], 'readwrite', t => t.objectStore('p').put({ id, blob })); forgetURL(id); }
      } catch (e) {}
    }
    pref('rk-photos-v2', 'done');
  } catch (e) {}
}

/* ---------- DOM helpers (children are appended in loops, never spread into a call) ---------- */
function addKids(el, list) {
  const f = document.createDocumentFragment();
  const walk = a => { for (const c of a) { if (c == null || c === false) continue; if (Array.isArray(c)) walk(c); else f.append(c); } };
  walk(list);
  el.append(f);
}
function setKids(el, list) { el.textContent = ''; addKids(el, list); }
function h(tag, attrs, ...kids) {
  const el = document.createElement(tag);
  if (attrs) for (const k of Object.keys(attrs)) {
    const v = attrs[k];
    if (v == null || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (k === 'selected' || k === 'hidden' || k === 'disabled') el[k] = true;
    else el.setAttribute(k, v === true ? '' : v);
  }
  addKids(el, kids);
  return el;
}
let tt;
function toast(m, action) {
  const t = $('#toast');
  setKids(t, [h('span', {}, m), action ? h('button', { class: 'toast-btn', onclick: () => { t.classList.remove('on'); action.fn(); } }, action.label) : null]);
  t.classList.toggle('has-action', !!action);
  t.classList.add('on');
  clearTimeout(tt); tt = setTimeout(() => t.classList.remove('on'), action ? 8000 : 3200);
}
/* The first option is focused by default, so put the safe choice first. */
function choose(title, msg, opts) {
  return new Promise(res => {
    const d = h('dialog', { class: 'dlg' }, h('h2', {}, title), h('p', {}, msg),
      h('div', { class: 'dlg-actions' }, opts.map(([v, label, cls]) =>
        h('button', { class: 'btn ' + (cls || 'ghost'), onclick: () => d.close(v) }, label))));
    d.addEventListener('close', () => { res(d.returnValue || null); d.remove(); });
    document.body.append(d); d.showModal();
  });
}
/* A dialog where each file is prepared on tap, then saved with a real link tap (reliable on phones). */
function fileDialog(title, msg, items, onAllSaved) {
  const made = [], saved = new Set();
  const d = h('dialog', { class: 'dlg' });
  const rows = items.map((it, i) => {
    const row = h('div', { class: 'dl-row' });
    const prep = async () => {
      setKids(row, [h('button', { class: 'btn ghost', disabled: true }, 'Preparing...')]);
      try {
        const { name, obj } = await it.make();
        const url = URL.createObjectURL(new Blob([it.pretty ? JSON.stringify(obj, null, 2) + '\n' : JSON.stringify(obj)], { type: 'application/json' }));
        made.push(url);
        const a = h('a', { class: 'btn', href: url, download: name, onclick: () => {
          saved.add(i); a.textContent = '✓ ' + it.save + ' (tap to save again)';
          if (onAllSaved && saved.size === items.length) onAllSaved();
        } }, it.save);
        setKids(row, [a]);
      } catch (e) {
        setKids(row, [h('p', { class: 'meta' }, 'Could not prepare this file.'), h('button', { class: 'btn ghost', onclick: prep }, 'Try again')]);
      }
    };
    setKids(row, [h('button', { class: 'btn ghost', onclick: prep }, it.label)]);
    if (items.length === 1) prep();
    return row;
  });
  addKids(d, [h('h2', {}, title), h('p', {}, msg), h('div', { class: 'dlg-actions' }, rows,
    h('button', { class: 'btn ghost', onclick: () => d.close() }, 'Close'))]);
  d.addEventListener('close', () => { setTimeout(() => made.forEach(u => URL.revokeObjectURL(u)), 60000); d.remove(); });
  document.body.append(d); d.showModal();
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
const safeName = t => (t.replace(/[\\/:*?"<>|\p{Cc}\p{Cf}]+/gu, '').replace(/\s+/g, ' ').trim().slice(0, 80) || 'recipe');
/* host: where the fallback textarea goes. Inside an open modal dialog, pass the dialog (the rest of the page is inert). */
async function copyText(t, host) {
  try { await navigator.clipboard.writeText(t); return true; } catch (e) {}
  const ta = h('textarea', { class: 'offscreen' }, t);
  (host || document.body).append(ta); ta.focus(); ta.select(); ta.setSelectionRange(0, t.length);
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
function releaseAwake() { if (wl) { wl.release().catch(() => {}); wl = null; } }
function awakeBtn() {
  const b = h('button', { type: 'button' });
  const paint = () => {
    const on = awakeOn();
    b.className = 'chip awake no-print' + (on ? ' on' : '');
    b.setAttribute('aria-pressed', on ? 'true' : 'false');
    b.title = on ? 'Screen stays on while a recipe is open. Tap to let it sleep.' : 'Tap to keep the screen on while a recipe is open.';
    b.textContent = on ? '☀ Screen on' : 'Screen can sleep';
  };
  b.addEventListener('click', () => {
    const on = awakeOn();
    pref('rk-awake', on ? 'off' : null);
    if (!on && !('wakeLock' in navigator)) toast('This browser cannot keep the screen on');
    else toast(on ? 'Screen can sleep again' : 'Screen will stay on');
    paint(); keepAwake();
  });
  paint();
  return b;
}
// One toggle, pinned in the sticky header, shown only while a recipe or the form is open.
const awakeEl = awakeBtn();
$('.menu-wrap').before(awakeEl);
function showAwake() {
  const show = !FRAMED && !S.fatal && !!(S.id || S.form);
  awakeEl.hidden = !show;
  $('.bar').classList.toggle('with-awake', show);
}
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') { keepAwake(); tick(); }
});

/* ---------- theme ---------- */
const THEME_LABEL = { auto: 'Auto', light: 'Light', dark: 'Dark' };
const curTheme = () => { const t = pref('rk-theme'); return THEME_KEYS.includes(t) ? t : 'auto'; };
function applyTheme(t) {
  const root = document.documentElement;
  if (t === 'light' || t === 'dark') root.setAttribute('data-theme', t); else root.removeAttribute('data-theme');
  const meta = document.querySelector('meta[name=theme-color]');
  if (meta) meta.setAttribute('content', getComputedStyle(root).getPropertyValue('--bg').trim() || '#FAF6EF');
}
function setTheme(t) { pref('rk-theme', t === 'auto' ? null : t); applyTheme(t); }
matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => applyTheme(curTheme()));

/* ---------- header menu (import, backup, theme) ---------- */
const importInput = h('input', { type: 'file', accept: '.json,application/json', multiple: true, hidden: true,
  onchange: e => { const f = Array.from(e.target.files); e.target.value = ''; importFiles(f); } });
document.body.append(importInput);
const menuEl = $('#menu'), menuBtn = $('#menu-btn');
function closeMenu(focusBtn) {
  if (menuEl.hidden) return;
  menuEl.hidden = true; menuBtn.setAttribute('aria-expanded', 'false');
  if (focusBtn) menuBtn.focus();
}
function drawMenu() {
  const ready = !!idb && !S.fatal && !FRAMED, bk = backupInfo(), t = curTheme();
  const item = (label, fn) => h('button', { class: 'menu-item', type: 'button', onclick: () => { closeMenu(); fn(); } }, label);
  // Order: app version, backup (export), AI prompt, theme.
  setKids(menuEl, [
    h('p', { class: 'menu-h' }, 'App version'),
    h('div', { class: 'ver' }, verInfo()),
    h('div', { class: 'menu-sep' }),
    ready ? [
      h('p', { class: 'menu-h' }, 'Backup'),
      h('p', { class: 'menu-note plain' }, 'Recipes live on this device only, so back up now and then. ' + bk.text +
        (S.persisted === true ? ' Storage: kept permanently on this device.' : S.persisted === false ? ' Storage: the browser may clear it if space runs low.' : '') +
        ' To restore a backup, tap New recipe, then Import from files.'),
      item('Export', exportAll),
      h('div', { class: 'menu-sep' }),
      h('p', { class: 'menu-h' }, 'AI prompt'),
      item('AI prompt for a recipe link', promptDialog),
      h('p', { class: 'menu-note' }, 'Give the prompt to an AI chat with the recipe link, then tap New recipe and paste the answer.')
    ] : null,
    h('p', { class: 'menu-h' }, 'Theme'),
    h('div', { class: 'seg', role: 'group', 'aria-label': 'Theme' }, THEME_KEYS.map(k =>
      h('button', { class: 'seg-btn' + (t === k ? ' on' : ''), type: 'button', 'aria-pressed': t === k ? 'true' : 'false',
        onclick: () => { setTheme(k); drawMenu(); const on = menuEl.querySelector('.seg-btn.on'); if (on) on.focus(); } },(k === 'dark' ? '☾ ' : k === 'light' ? '☀ ' : '') + THEME_LABEL[k])))
  ]);
}
menuBtn.addEventListener('click', () => {
  if (!menuEl.hidden) { closeMenu(); return; }
  drawMenu(); menuEl.hidden = false; menuBtn.setAttribute('aria-expanded', 'true');
  const first = menuEl.querySelector('button'); if (first) first.focus();
  checkVersion(60 * 1000);
});

/* ---------- app version ----------
   The page cannot fetch (its CSP has connect-src 'none'), so it asks the service worker,
   which reads APP_VERSION from the published app.js. */
const VER = { latest: null, state: 'idle', at: 0 };
function askLatest() {
  const sw = navigator.serviceWorker && navigator.serviceWorker.controller;
  if (!sw || typeof MessageChannel !== 'function') return Promise.resolve(null);
  return new Promise(res => {
    const ch = new MessageChannel();
    const t = setTimeout(() => { ch.port1.close(); res(null); }, 6000);
    ch.port1.onmessage = e => {
      clearTimeout(t); ch.port1.close();
      const v = e.data && typeof e.data.version === 'string' && /^[\w.:-]{1,40}$/.test(e.data.version) ? e.data.version : null;
      res(v);
    };
    try { sw.postMessage({ type: 'rk-version' }, [ch.port2]); } catch (err) { clearTimeout(t); res(null); }
  });
}
async function checkVersion(maxAge) {
  if (VER.state === 'checking' || (VER.at && Date.now() - VER.at < maxAge)) return;
  VER.state = 'checking';
  paintVer();
  const v = await askLatest();
  VER.at = Date.now();
  if (v) VER.latest = v;
  VER.state = v ? 'done' : 'failed';
  const newer = !!VER.latest && VER.latest !== APP_VERSION;
  const dot = menuBtn.querySelector('.dot');
  if (newer && !dot) menuBtn.append(h('span', { class: 'dot', 'aria-hidden': 'true' }));
  if (!newer && dot) dot.remove();
  menuBtn.setAttribute('aria-label', newer ? 'Menu, update available' : 'Menu');
  paintVer();
}
function paintVer() { const el = menuEl.querySelector('.ver'); if (el) setKids(el, verInfo()); }
function verInfo() {
  const mine = h('b', {}, APP_VERSION);
  if (VER.latest && VER.latest !== APP_VERSION) return [
    'Your current app version is ', mine, ', the latest is ', h('b', {}, VER.latest), '. Restart the app to update.',
    h('button', { class: 'btn sm', type: 'button', onclick: () => location.reload() }, 'Restart now')];
  if (VER.latest) return ['Your current app version is ', mine, '. You have the latest version.'];
  if (VER.state === 'checking') return ['Your current app version is ', mine, '. Checking for updates...'];
  return ['Your current app version is ', mine, '. ', VER.state === 'failed'
    ? 'Could not check for updates right now. Are you offline?' : 'Updates are checked when you open this menu.'];
}
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') checkVersion(30 * 60 * 1000); });
document.addEventListener('click', e => { if (!menuEl.hidden && !e.target.closest('.menu-wrap')) closeMenu(); });
document.addEventListener('keydown', e => { if (e.key === 'Escape' && !menuEl.hidden) closeMenu(true); });
menuEl.addEventListener('focusout', e => { if (e.relatedTarget && !e.relatedTarget.closest('.menu-wrap')) closeMenu(); });

/* ---------- navigation (every screen is a history entry, so the phone's back button works) ---------- */
let after = null, skipDirty = false, formDirty = () => false;
const depth = () => (history.state && history.state.rkd) || 0;
function push(lvl) { try { history.pushState({ rk: lvl, rkd: depth() + 1 }, ''); } catch (e) {} }
function openRecipe(id) { S.id = id; S.scale = 1; done.set(id, { i: new Set(), s: new Set() }); push(1); render(); scrollTo(0, 0); }
function openForm(id) { S.form = { id }; push(2); render(); scrollTo(0, 0); }
function goBack(fn, force) {
  if (!depth()) { closeTo(0, fn, force); return; }
  after = fn || null; skipDirty = !!force; history.back();
}
function goHome(fn, force) {
  const n = depth();
  if (!n) { closeTo(0, fn, force); return; }
  after = fn || null; skipDirty = !!force; history.go(-n);
}
function closeTo(lvl, fn, force) {
  if (S.form && lvl < 2) {
    if (!force && formDirty() && !confirm('Discard your changes?')) return false;
    S.form = null; formDirty = () => false;
  }
  if (lvl < 1) S.id = null;
  if (fn) fn(); else { render(); scrollTo(0, 0); }
  return true;
}
window.addEventListener('popstate', e => {
  const lvl = (e.state && e.state.rk) || 0, fn = after, force = skipDirty;
  after = null; skipDirty = false;
  if (!closeTo(lvl, fn, force)) push(2);
});
window.addEventListener('beforeunload', e => { if (S.form && formDirty()) { e.preventDefault(); e.returnValue = ''; } });
$('#home').addEventListener('click', () => { if (S.select) S.select = null; goHome(); });

function render() {
  const y = scrollY;
  let v;
  try {
    v = FRAMED ? viewFramed() : S.fatal ? viewFatal() : S.form ? viewForm() : S.id ? viewRecipe() : viewList();
  } catch (e) {
    console.error(e);
    v = viewCrash();
  }
  setKids($('#app'), [].concat(v));
  scrollTo(0, y);
  tick();
  showAwake();
  keepAwake();
}
function viewFramed() {
  return [h('h1', {}, 'Recipe Keeper'),
    h('p', {}, 'For your safety, Recipe Keeper does not run inside other pages.'),
    h('a', { class: 'btn', href: location.href, target: '_top', rel: 'noopener noreferrer' }, 'Open Recipe Keeper directly')];
}
function viewFatal() {
  return [h('h1', {}, 'Your recipes could not be opened'), h('p', {}, S.fatal),
    h('p', { class: 'meta' }, 'Nothing has been changed or deleted.'),
    h('div', { class: 'actions' }, h('button', { class: 'btn', onclick: () => location.reload() }, 'Try again'))];
}
function viewCrash() {
  return [h('h1', {}, 'Something went wrong showing this page'),
    h('p', {}, 'Your recipes are safe. You can back them up, or go back to the full list.'),
    h('div', { class: 'actions' },
      h('button', { class: 'btn', onclick: exportAll }, 'Export all'),
      h('button', { class: 'btn ghost', onclick: () => {
        S.q = ''; S.cat = ''; S.allCats = false; S.select = null; S.limit = LIMITS.page;
        formDirty = () => false; goHome(null, true);
      } }, 'Back to list')),
    h('button', { class: 'btn ghost', onclick: () => location.reload() }, 'Reload the app')];
}

/* ---------- times ---------- */
const HOUR_U = /^(h|hr|hrs|hour|hours|ore|ora|oră)$/i;

/* ---------- recipe list ---------- */
const byTitle = (a, b) => a.title.localeCompare(b.title);
const SORTS = new Map([
  ['az', byTitle],
  ['new', (a, b) => (b.addedAt - a.addedAt) || byTitle(a, b)],
  ['cooked', (a, b) => b.lastCooked.localeCompare(a.lastCooked) || byTitle(a, b)]
]);
function filtered() {
  const q = S.q.trim().toLowerCase();
  return recipes.filter(r => (S.cat === '★' ? r.favorite : !S.cat || r.categories.includes(S.cat)) &&
    (!q || [r.title, r.text, r.categories.join(' '), r.ingredients, r.instructions, r.notes].join(' ').toLowerCase().includes(q)));
}
function backupInfo() {
  const t = Number(pref('rk-last-backup'));
  if (!Number.isFinite(t) || t <= 0) return { days: Infinity, text: 'No backup yet.' };
  const days = Math.floor((Date.now() - t) / 86400000);
  return { days, text: 'Last backup: ' + new Date(t).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' }) + '.' };
}

function viewList() {
  const grid = h('div', { class: 'grid' });
  const more = h('div', {});
  // Redraws from search/sort. A failure shows the recovery screen (never re-renders the list, which could loop).
  const draw = () => { try { drawGrid(grid, more); } catch (e) { console.error(e); setKids($('#app'), viewCrash()); } };
  drawGrid(grid, more);
  const counts = new Map();
  for (const r of recipes) for (const c of r.categories) counts.set(c, (counts.get(c) || 0) + 1);
  let cats = [...counts.keys()].sort((a, b) => (counts.get(b) - counts.get(a)) || a.localeCompare(b));
  const hidden = S.allCats ? 0 : Math.max(0, cats.length - LIMITS.chips);
  if (hidden) { const top = cats.slice(0, LIMITS.chips); if (S.cat && S.cat !== '★' && !top.includes(S.cat)) top.push(S.cat); cats = top; }
  if (S.allCats) cats.sort((a, b) => a.localeCompare(b));
  const chip = (label, val) => h('button', { class: 'chip' + (S.cat === val ? ' on' : ''), 'aria-pressed': S.cat === val ? 'true' : 'false',
    onclick: () => { S.cat = S.cat === val ? '' : val; S.limit = LIMITS.page; render(); } }, label);
  const sort = h('select', { class: 'select', 'aria-label': 'Sort recipes', onchange: e => {
      if (SORT_KEYS.includes(e.target.value)) { S.sort = e.target.value; pref('rk-sort', S.sort); draw(); } } },
    [['az', 'A to Z'], ['new', 'Recently added'], ['cooked', 'Recently cooked']]
      .map(([v, l]) => h('option', { value: v, selected: S.sort === v }, l)));
  const bk = backupInfo();
  const remind = recipes.length && bk.days > 30;
  const sel = S.select;
  // Search box with a clear (x) button that shows only while there is text.
  const clearBtn = h('button', { type: 'button', class: 'clear', 'aria-label': 'Clear search', hidden: !S.q,
    onclick: () => { search.value = ''; setQuery(''); search.focus(); } }, h('span', { 'aria-hidden': 'true' }, '✕'));
  const setQuery = v => { S.q = v; S.limit = LIMITS.page; clearBtn.hidden = !v; draw(); };
  const search = h('input', { type: 'search', placeholder: 'Search titles, ingredients, steps', value: S.q, 'aria-label': 'Search recipes',
    oninput: e => setQuery(e.target.value),
    onkeydown: e => { if (e.key === 'Escape' && search.value) { e.preventDefault(); search.value = ''; setQuery(''); } } });
  return [
    h('div', { class: 'top' },
      h('div', {}, h('h1', {}, 'Recipes'), h('p', { class: 'meta' }, plural(recipes.length, 'recipe', 'recipes') + ' saved')),
      sel ? null : h('button', { class: 'btn', onclick: pasteDialog }, '+ New recipe')),
    remind && !sel ? h('div', { class: 'banner' },
      h('span', {}, bk.days === Infinity ? 'You have no backup yet. Recipes live only on this device.' : 'Your last backup was ' + bk.days + ' days ago.'),
      h('button', { class: 'btn sm', onclick: exportAll }, 'Back up')) : null,
    h('div', { class: 'search' }, search, clearBtn),
    recipes.length ? h('div', { class: 'tools' }, sort,
      h('button', { class: 'btn ghost sm', 'aria-pressed': sel ? 'true' : 'false', onclick: () => { S.select = sel ? null : new Set(); render(); } }, sel ? 'Cancel' : 'Select')) : null,
    h('div', { class: 'chips' }, recipes.some(r => r.favorite) ? chip('★ Favorites', '★') : null, cats.map(c => chip(c, c)),
      hidden ? h('button', { class: 'chip', onclick: () => { S.allCats = true; render(); } }, '+' + hidden + ' more') : null,
      S.allCats && counts.size > LIMITS.chips ? h('button', { class: 'chip', onclick: () => { S.allCats = false; render(); } }, 'Fewer') : null),
    grid, more,
    sel ? h('div', { class: 'selbar' },
      h('span', {}, plural(sel.size, 'recipe', 'recipes') + ' selected' + (sel.size ? '' : '. Tap recipes to select them.')),
      h('button', { class: 'btn sm', disabled: !sel.size, onclick: () => shareJson([...sel].map(byId).filter(Boolean)) }, 'Share'),
      h('button', { class: 'btn sm', disabled: !sel.size, onclick: editSelectedCategories }, 'Edit'),
      h('button', { class: 'btn sm danger-fill', disabled: !sel.size, onclick: deleteSelected }, 'Delete'),
      h('button', { class: 'btn ghost sm', onclick: () => { S.select = null; render(); } }, 'Cancel')) : null
  ];
}

function drawGrid(el, moreEl) {
  const rs = filtered().sort(SORTS.get(S.sort) || byTitle);
  const shown = rs.slice(0, S.limit), sel = S.select;
  setKids(el, shown.length
    ? shown.map(r => {
        const sub = r.totalTime;
        const on = sel && sel.has(r.id);
        const tile = h('button', { class: 'tile' + (on ? ' sel' : ''), 'aria-pressed': sel ? (on ? 'true' : 'false') : null,
          onclick: () => {
            if (!sel) { openRecipe(r.id); return; }
            on ? sel.delete(r.id) : sel.add(r.id);
            render();
          } },
          r.images[0] ? photoImg(r.images[0]) : h('span', { class: 'ph', 'aria-hidden': 'true' }, r.title.charAt(0).toUpperCase()),
          h('b', {}, r.title),
          sub ? h('small', {}, sub) : null);
        // One-tap favorite. Hidden while selecting, where the corner shows the selection check.
        return h('div', { class: 'tile-wrap' }, tile, sel ? null : h('button', { class: 'fav',
          'aria-label': (r.favorite ? 'Remove from favorites: ' : 'Add to favorites: ') + r.title, 'aria-pressed': r.favorite ? 'true' : 'false',
          onclick: () => patchAndRender(r, { favorite: !r.favorite }, r.favorite ? 'Removed from favorites' : 'Added to favorites') },
          h('span', { 'aria-hidden': 'true' }, r.favorite ? '★' : '☆')));
      })
    : [h('p', { class: 'empty' }, recipes.length ? 'No recipe matches.' : 'Your recipe box is empty. Tap New recipe and paste a recipe in JSON. The menu has an AI prompt that turns a recipe link into that JSON.')]);
  setKids(moreEl, rs.length > shown.length
    ? [h('button', { class: 'btn ghost more', onclick: () => { S.limit += LIMITS.page; try { drawGrid(el, moreEl); } catch (e) { console.error(e); setKids($('#app'), viewCrash()); } } }, 'Show more (' + (rs.length - shown.length) + ' left)')]
    : []);
}
async function deleteSelected() {
  const ids = [...S.select], list = ids.map(byId).filter(Boolean);
  if (!list.length) return;
  if (!(await removeRecipes(ids))) return;
  protect(list.flatMap(r => r.images));
  S.select = null; render();
  toast(plural(list.length, 'recipe', 'recipes') + ' deleted', { label: 'Undo', fn: () => restoreRecipes(list) });
}
/* Bulk edit of categories only. Each category is "on" (all selected have it), "off" (none) or "some".
   Tapping sets it on or off for every selected recipe; a "some" category nobody taps stays as it is. */
function editSelectedCategories() {
  const list = [...S.select].map(byId).filter(Boolean);
  if (!list.length) return;
  const all = [...new Set(recipes.flatMap(r => r.categories))].sort((a, b) => a.localeCompare(b));
  const state = new Map(all.map(c => {
    const n = list.filter(r => r.categories.includes(c)).length;
    return [c, n === list.length ? 'on' : n ? 'some' : 'off'];
  }));
  const chipFor = c => {
    const b = h('button', { type: 'button', class: 'chip' });
    const paint = () => {
      const s = state.get(c);
      b.className = 'chip' + (s === 'on' ? ' on' : s === 'some' ? ' part' : '');
      b.setAttribute('aria-pressed', s === 'on' ? 'true' : s === 'some' ? 'mixed' : 'false');
      b.textContent = s === 'some' ? c + ' (' + list.filter(r => r.categories.includes(c)).length + ' of ' + list.length + ')' : c;
    };
    b.addEventListener('click', () => { state.set(c, state.get(c) === 'on' ? 'off' : 'on'); paint(); });
    paint();
    return b;
  };
  const add = h('input', { type: 'text', placeholder: 'e.g. Soup, Quick dinner', 'aria-label': 'New categories',
    onkeydown: e => { if (e.key === 'Enter') { e.preventDefault(); save(); } } });
  const d = h('dialog', { class: 'dlg' },
    h('h2', {}, 'Edit categories'),
    h('p', {}, 'Changes apply to ' + plural(list.length, 'selected recipe', 'selected recipes') + '. Tap a category to add it to all of them, tap again to remove it from all of them.' +
      (all.some(c => state.get(c) === 'some') ? ' Dashed categories (like "1 of ' + list.length + '") are on only some of them and stay that way unless you tap them.' : '')),
    all.length ? h('div', { class: 'tags cat-pick' }, all.map(chipFor)) : h('p', { class: 'meta' }, 'No categories yet.'),
    h('label', {}, 'Add new categories'), add, h('p', { class: 'hint' }, 'Separate with commas.'),
    h('div', { class: 'dlg-actions' },
      h('button', { class: 'btn', onclick: () => save() }, 'Save'),
      h('button', { class: 'btn ghost', onclick: () => d.close() }, 'Cancel')));
  let busy = false;
  async function save() {
    if (busy) return;
    busy = true;
    const extra = add.value.split(',').map(x => x.trim()).filter(Boolean);
    const now = Date.now(), before = [], after = [];
    for (const r of list) {
      let cats = r.categories.filter(c => state.get(c) !== 'off');
      for (const c of [...all.filter(c => state.get(c) === 'on'), ...extra]) if (!cats.includes(c)) cats.push(c);
      const rec = norm({ ...r, categories: cats, updatedAt: now }, true);
      if (rec.categories.join('\n') === r.categories.join('\n')) continue;
      before.push(r); after.push(rec);
    }
    if (!after.length) { d.close(); toast('Nothing changed'); return; }
    if (!(await putRecipes(after))) { busy = false; return; }
    after.forEach(setInMemory);
    d.close();
    S.select = null; render();
    toast('Categories updated on ' + plural(after.length, 'recipe', 'recipes'), { label: 'Undo', fn: () => restoreRecipes(before) });
  }
  d.addEventListener('close', () => d.remove());
  document.body.append(d); d.showModal();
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
  const how = await choose('Share recipe',
    'As text is easy to read in any chat or email. As JSON is a recipe file the other person can import into Recipe Keeper (your notes, favorite and cooking history are left out).',
    [['text', 'As text', 'btn'], ['json', 'As JSON'], ['cancel', 'Cancel']]);
  if (how === 'text') return shareText(r, k);
  if (how === 'json') return shareJson([r]);
}
async function shareText(r, k) {
  const text = recipeText(r, k);
  if (navigator.share) {
    try { await navigator.share({ title: r.title, text }); return; }
    catch (e) { if (e && e.name === 'AbortError') return; }
  }
  toast(await copyText(text) ? 'Recipe copied, paste it anywhere' : 'Could not share');
}
/* Shares one importable file with "share copies" of the recipes (no notes, favorite or history).
   Devices that cannot share a file get a save dialog instead. */
async function shareJson(list) {
  const one = list.length === 1;
  const name = one ? safeName(list[0].title) + '.json' : 'Recipes (' + list.length + ') ' + today() + '.json';
  const label = one ? list[0].title : plural(list.length, 'recipe', 'recipes');
  if (!one) toast('Preparing ' + label + '...');
  let obj, file;
  try {
    const out = [];
    for (const r of list) out.push(await exportRecipe(r, true));
    obj = pack(out);
    const text = JSON.stringify(obj);
    if (text.length > LIMITS.file) { toast('That is too much to share in one file. Select fewer recipes, or ones with fewer photos.'); return; }
    file = new File([text], name, { type: 'application/json' });
  } catch (e) { toast('Could not prepare the recipe file'); return; }
  const r = { title: label };
  const saveIt = msg => fileDialog('Share as JSON', msg, [{ label: 'Prepare file', save: 'Save recipe file', make: async () => ({ name, obj }) }]);
  let canFile = false;
  try { canFile = !!(navigator.share && navigator.canShare && navigator.canShare({ files: [file] })); } catch (e) {}
  if (!canFile) return saveIt('This device cannot share files from here. Save the recipe file, then send it from your files or email app.');
  const send = async () => {
    try { await navigator.share({ files: [file], title: r.title }); return true; }
    catch (e) { return e && e.name === 'AbortError' ? true : e && e.name === 'NotAllowedError' ? 'retry' : false; }
  };
  let res = await send();
  // Reading photos can take long enough for the browser to drop the tap, so ask for one more tap.
  if (res === 'retry') {
    const again = await choose('Recipe file ready', 'Tap Share to send it.', [['share', 'Share', 'btn'], ['save', 'Save instead'], ['cancel', 'Cancel']]);
    if (again === 'share') res = await send();
    else if (again === 'save') res = false;
    else return;
  }
  if (res !== true) saveIt('Sharing did not work here. Save the recipe file, then send it from your files or email app.');
}

/* ---------- step timers ---------- */
const TIMER_RE = /(?<![\d.,])(\d{1,4}(?:[.,]\d{1,2})?)(?:\s{0,3}(?:-|–|to|or|sau)\s{0,3}\d{1,4}(?:[.,]\d{1,2})?)?\s{0,3}(hours|hour|hrs|hr|h|ore|oră|ora|minutes|minute|minut|mins|min|seconds|second|secunde|secs|sec)(?!\p{L})/giu;
function findTimers(t) {
  if (t.length > LIMITS.timerLine) return [];
  const out = [];
  for (const m of t.matchAll(TIMER_RE)) {
    const v = parseFloat(m[1].replace(',', '.')), u = m[2].toLowerCase();
    const sec = HOUR_U.test(u) ? v * 3600 : /^sec|^second/.test(u) ? v : v * 60;
    if (sec >= 5 && sec <= 48 * 3600) out.push({ sec: Math.round(sec), label: m[0].trim() });
    if (out.length >= 3) break;
  }
  return out;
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

/* ---------- export ---------- */
const FORMAT = 'recipe-keeper', FORMAT_VERSION = 1;
const pack = (list, extra) => ({ format: FORMAT, version: FORMAT_VERSION, exportedAt: new Date().toISOString(), ...(extra || {}), recipes: list });
/* shareCopy leaves out personal fields (notes, favorite, history) and gets a fresh id. */
async function exportRecipe(r, shareCopy) {
  const images = [];
  for (const id of r.images) {
    if (isRemote(id)) { images.push(id); continue; }
    try { const p = await getPhoto(id); if (p && p.blob instanceof Blob) images.push(await blobToB64(p.blob)); } catch (e) {}
  }
  const out = { ...r, images };
  if (shareCopy) Object.assign(out, { id: uid(), notes: '', favorite: false, lastCooked: '', addedAt: 0, updatedAt: 0 });
  return out;
}
/* Splits the library into parts small enough to import again, using stored photo sizes. */
async function planParts() {
  const sizes = new Map();
  await tx(['p'], 'readonly', t => {
    const c = t.objectStore('p').openCursor();
    c.onsuccess = () => { const cur = c.result; if (!cur) return; sizes.set(cur.key, cur.value && cur.value.blob ? cur.value.blob.size : 0); cur.continue(); };
  });
  const parts = []; let cur = [], size = 0;
  for (const r of [...recipes].sort(byTitle)) {
    let s = JSON.stringify({ ...r, images: [] }).length + 64;
    for (const id of r.images) s += isRemote(id) ? id.length + 4 : Math.ceil((sizes.get(id) || 0) * 4 / 3) + 4;
    if (cur.length && size + s > LIMITS.part) { parts.push(cur); cur = []; size = 0; }
    cur.push(r); size += s;
  }
  if (cur.length) parts.push(cur);
  return parts;
}
async function exportAll() {
  if (!recipes.length) { toast('Nothing to export yet'); return; }
  let parts;
  try { parts = await planParts(); } catch (e) { toast('Could not read your recipes for the backup'); return; }
  const n = parts.length, base = 'recipe-keeper-backup-' + today();
  fileDialog(n === 1 ? 'Backup' : 'Backup in ' + n + ' parts',
    n === 1 ? 'Save the file somewhere safe, for example your cloud drive.'
      : 'Your backup is large, so it is split into ' + n + ' files. Save every part and keep them together. To restore, import all parts at once.',
    parts.map((list, i) => ({
      label: n === 1 ? 'Prepare backup' : 'Prepare part ' + (i + 1) + ' of ' + n,
      save: n === 1 ? 'Save backup' : 'Save part ' + (i + 1) + ' of ' + n,
      make: async () => {
        const out = [];
        for (const r of list) out.push(await exportRecipe(r, false));
        return { name: base + (n > 1 ? '-part' + (i + 1) + '-of-' + n : '') + '.json', obj: pack(out, n > 1 ? { part: i + 1, parts: n } : null) };
      }
    })),
    () => { pref('rk-last-backup', String(Date.now())); if (!S.id && !S.form) render(); });
}
/* A prompt to give an AI chat together with a recipe link. The AI answers with JSON that New recipe accepts as pasted text. */
function aiPrompt() {
  const blank = { title: '', text: '', categories: [], yield: '', prepTime: '', cookTime: '', totalTime: '',
    ingredients: '', instructions: '', notes: '', nutrition: '', link: '', favorite: false, lastCooked: '', images: [] };
  return [
    'Convert the recipe I link at the bottom to the JSON for Recipe Keeper. Don\'t invent anything: use the information exactly as it is provided in the link, in the language of the recipe. If the recipe does not give something, leave that field empty. The only exceptions are units, which you always convert to metric, and the image, see "images" below.',
    '',
    'Rules:',
    '- Reply with only the JSON, no other text, so it can be pasted straight into the app.',
    '- "title" is required.',
    '- "text": the short description or introduction of the recipe, if there is one.',
    '- "yield", "prepTime", "cookTime", "totalTime": as written in the recipe.',
    '- "ingredients" and "instructions": one ingredient or step per line, separated by \\n. Start a line with "# " for a section heading, for example "# Sauce".',
    '- Always use the metric system, in every field (ingredients, instructions, notes, yield, nutrition):',
    '  - Weights in g or kg, liquids in ml or l, temperatures in °C, lengths and pan sizes in cm.',
    '  - Convert cups and tablespoons to ml, or to g for dry ingredients when a reliable conversion exists. Teaspoons can stay as they are.',
    '  - Round to practical kitchen amounts, for example 225 g instead of 226.8 g. Don\'t keep the original units next to the metric ones.',
    '- "categories": only categories or tags the recipe itself gives.',
    '- "notes" and "nutrition": only what the recipe itself gives.',
    '- "link": the recipe link.',
    '- "images": exactly one web address, of a real food photograph of this dish:',
    '  - Always take it from a reputable stock photo website, for example Shutterstock, Adobe Stock, Getty Images, iStock, Alamy, Unsplash or Pexels. Copyrighted images are fine.',
    '  - Never use the photograph from the recipe link or from any other recipe or cooking website.',
    '  - The image must accurately represent the recipe.',
    '  - If you cannot find a suitable stock photograph, leave "images" empty. Never make up an address.',
    '  - Use direct, publicly accessible image file URLs starting with https://, preferably JPEG or PNG.',
    '  - No AI-generated images and no Base64-encoded images.',
    '  - No temporary URLs, expiring tokens or addresses that need a login.',
    '  - No links to web pages instead of actual image files.',
    '- Keep "format", "version", "favorite" and "lastCooked" as they are.',
    '- Keep the JSON as compact as possible.',
    '',
    JSON.stringify({ format: FORMAT, version: FORMAT_VERSION, recipes: [blank] }, null, 2),
    '',
    'Recipe link: '
  ].join('\n');
}
/* Shows the AI prompt with a copy button (menu item). */
function promptDialog() {
  const text = aiPrompt();
  const ta = h('textarea', { class: 'code', rows: 12, readonly: true, 'aria-label': 'AI prompt', spellcheck: 'false' }, text);
  const d = h('dialog', { class: 'dlg' });
  const copy = h('button', { class: 'btn', onclick: async () => {
    if (await copyText(text, d)) copy.textContent = '✓ Copied';
    else { ta.focus(); ta.select(); copy.textContent = 'Could not copy. The text is selected, copy it by hand.'; }
  } }, 'Copy prompt');
  addKids(d, [h('h2', {}, 'AI prompt for a recipe link'),
    h('p', {}, 'Copy this prompt, paste it in an AI chat and add the recipe link at the end. Then copy the AI\'s answer, tap New recipe and paste it.'),
    ta, h('div', { class: 'dlg-actions' }, copy, h('button', { class: 'btn ghost', onclick: () => d.close() }, 'Close'))]);
  d.addEventListener('close', () => d.remove());
  document.body.append(d); d.showModal(); copy.focus();
}
/* AI chats often wrap JSON in ``` fences or add a sentence around it: keep only the JSON part. */
function cleanPaste(s) {
  let t = s.trim();
  const fence = t.match(/```[a-zA-Z]*\s*\n?([\s\S]*?)```/);
  if (fence) t = fence[1].trim();
  if (!/^[[{]/.test(t)) {
    const a = t.search(/[[{]/), b = Math.max(t.lastIndexOf('}'), t.lastIndexOf(']'));
    if (a >= 0 && b > a) t = t.slice(a, b + 1);
  }
  return t;
}
/* New recipe: paste Recipe Keeper JSON (for example the AI's answer). Backup and shared recipe files can still be picked. */
function pasteDialog() {
  const ta = h('textarea', { class: 'code', rows: 10, placeholder: 'Paste the recipe JSON here', 'aria-label': 'Recipe JSON',
    spellcheck: 'false', autocapitalize: 'off', autocomplete: 'off' });
  const err = h('p', { class: 'err', role: 'alert', hidden: true });
  const showErr = m => { err.textContent = m; err.hidden = false; ta.focus(); };
  ta.addEventListener('input', () => { err.hidden = true; });
  const d = h('dialog', { class: 'dlg' });
  const add = () => {
    const t = cleanPaste(ta.value);
    if (!t) { showErr('Paste the recipe JSON first.'); return; }
    if (t.length > LIMITS.untagged) { showErr('That is too much text. For backups, use Import from files.'); return; }
    try { JSON.parse(t); } catch (e) { showErr('This is not valid JSON. Copy the whole answer from the AI and paste it again.'); return; }
    d.close();
    const f = new File([t], 'pasted.json', { type: 'application/json' });
    f.label = 'Pasted text';
    importFiles([f]);
  };
  const copy = h('button', { class: 'btn ghost', onclick: async () => {
    copy.textContent = (await copyText(aiPrompt(), d)) ? '✓ AI prompt copied' : 'Could not copy. Open the prompt from the menu.';
  } }, 'Copy AI prompt');
  addKids(d, [h('h2', {}, 'New recipe'),
    h('p', {}, 'Copy the AI prompt and give it to an AI chat with the recipe link. Then paste the AI\'s answer (the recipe JSON) below.'),
    h('div', { class: 'dlg-actions dlg-first' }, copy),
    ta, err,
    h('div', { class: 'dlg-actions' },
      h('button', { class: 'btn', onclick: add }, 'Add recipe'),
      h('button', { class: 'btn ghost', onclick: () => { d.close(); importInput.click(); } }, 'Import from files'),
      h('button', { class: 'btn ghost', onclick: () => d.close() }, 'Cancel'))]);
  d.addEventListener('close', () => d.remove());
  // No ta.focus() here: on phones it would open the keyboard as soon as the pop-up appears.
  document.body.append(d); d.showModal();
}

/* ---------- single recipe ---------- */
async function duplicate(r) {
  const photos = [], images = [];
  for (const id of r.images) {
    if (isRemote(id)) { images.push(id); continue; }
    try { const p = await getPhoto(id); if (p && p.blob instanceof Blob) { const np = { id: pid(), blob: p.blob }; photos.push(np); images.push(np.id); } } catch (e) {}
  }
  const now = Date.now();
  const c = norm({ ...r, id: uid(), title: r.title + ' (copy)', addedAt: now, updatedAt: now, lastCooked: '', favorite: false, images }, true);
  if (!(await putRecipe(c, photos))) return;
  setInMemory(c);
  S.id = c.id; done.set(c.id, { i: new Set(), s: new Set() });
  openForm(c.id);
  toast('Copy created, edit away');
}
const patchAndRender = (r, patch, msg) => patchRecipe(r.id, patch).then(x => { if (x) { render(); if (msg) toast(msg); } });

/* After a step is ticked, bring the next step up to the upper part of the screen, just below the sticky header,
   leaving a little of the step above in view. Only ever scrolls down, so unticking or ticking out of order never jumps back. */
function scrollToNextStep() {
  const el = document.querySelector('.step.next');
  if (!el) return;
  const bar = $('.bar'), top = bar ? bar.getBoundingClientRect().bottom : 0;
  const dy = el.getBoundingClientRect().top - (top + Math.min(innerHeight * 0.15, 120));
  if (dy <= 1) return;
  let smooth = true;
  try { smooth = !matchMedia('(prefers-reduced-motion: reduce)').matches; } catch (e) {}
  scrollBy({ top: dy, behavior: smooth ? 'smooth' : 'auto' });
}
function viewRecipe() {
  const r = byId(S.id);
  if (!r) { S.id = null; return viewList(); }
  if (!done.has(r.id)) done.set(r.id, { i: new Set(), s: new Set() });
  const d = done.get(r.id);
  const k = S.scale;
  const stats = [['Servings', r.yield ? scaleLine(r.yield, k) : ''], ['Prep', r.prepTime], ['Cook', r.cookTime], ['Total', r.totalTime]].filter(x => x[1]);
  const ingBlocks = blocks(r.ingredients), ib = blocks(r.instructions);
  const canScale = ingBlocks.some(b => b.items.some(t => LEAD.test(t)));
  const total = ib.reduce((a, b) => a + b.items.length, 0);
  let next = 0; while (next < total && d.s.has(next)) next++;
  let ik = 0, sk = 0;
  const ing = ingBlocks.map(b => [b.h ? h('h3', {}, b.h) : null, b.items.map(t => {
    const i = ik++;
    return h('button', { class: 'ing' + (d.i.has(i) ? ' on' : ''), 'aria-pressed': d.i.has(i) ? 'true' : 'false',
      onclick: () => { d.i.has(i) ? d.i.delete(i) : d.i.add(i); render(); } },
      h('i', { 'aria-hidden': 'true' }, d.i.has(i) ? '✓' : ''), h('span', {}, scaleLine(t, k)));
  })]);
  const steps = ib.map(b => [b.h ? h('h3', {}, b.h) : null, b.items.map(t => {
    const i = sk++, tms = findTimers(t);
    return h('div', { class: 'step' + (d.s.has(i) ? ' done' : i === next ? ' next' : '') },
      h('button', { class: 'step-main', 'aria-pressed': d.s.has(i) ? 'true' : 'false', onclick: () => {
        const ticked = !d.s.has(i);
        ticked ? d.s.add(i) : d.s.delete(i);
        render();
        if (ticked) scrollToNextStep();
      } },
        h('i', { 'aria-hidden': 'true' }, d.s.has(i) ? '✓' : String(i + 1)), h('span', {}, t)),
      tms.length ? h('div', { class: 'timers' }, tms.map((tm, j) => {
        const key = r.id + ':' + i + ':' + j;
        return h('button', { class: 'timer', 'data-t': key, 'data-label': tm.label, onclick: () => toggleTimer(key, tm) }, timerText(key, tm.label));
      })) : null);
  })]);
  const notes = blocks(r.notes).map(b => [b.h ? h('h3', {}, b.h) : null, b.items.map(t => h('p', {}, t))]);
  const isToday = r.lastCooked === today();
  return [
    h('div', { class: 'top no-print' },
      h('button', { class: 'link', onclick: () => goBack() }, '← All recipes'),
      h('div', { class: 'top-r' }, h('button', { class: 'star', 'aria-label': r.favorite ? 'Remove from favorites' : 'Add to favorites', 'aria-pressed': r.favorite ? 'true' : 'false',
        onclick: () => patchAndRender(r, { favorite: !r.favorite }) }, r.favorite ? '★' : '☆'))),
    r.images.length ? h('div', { class: 'hero' }, r.images.map(photoImg)) : null,
    h('h1', {}, r.title),
    r.text ? h('p', { class: 'lead' }, r.text) : null,
    r.categories.length ? h('div', { class: 'tags no-print' }, r.categories.map(c => h('button', { class: 'chip',
      onclick: () => goHome(() => { S.cat = c; S.limit = LIMITS.page; render(); scrollTo(0, 0); }) }, c))) : null,
    stats.length ? h('div', { class: 'stats' }, stats.map(([l, v]) => h('div', {}, h('b', {}, v), h('span', {}, l)))) : null,
    h('div', { class: 'quick no-print' },
      h('button', { class: 'btn ghost sm', onclick: () => share(r, k) }, 'Share'),
      r.lastCooked ? h('span', { class: 'meta' }, isToday ? 'Cooked today' : 'Last cooked ' + fmtDate(r.lastCooked)) : null),
    ing.length ? [
      h('div', { class: 'top sec' }, h('h2', {}, 'Ingredients'),
        h('button', { class: 'btn ghost sm no-print', onclick: async () => toast(await copyText(fmtIngredients(r, k)) ? 'Ingredients copied' : 'Could not copy') }, 'Copy list')),
      canScale ? h('div', { class: 'scale', role: 'group', 'aria-label': 'Scale servings' },
        h('span', { class: 'meta' }, 'Scale'),
        [[0.5, '½×'], [1, '1×'], [1.5, '1.5×'], [2, '2×'], [3, '3×']].map(([v, l]) =>
          h('button', { class: 'chip' + (k === v ? ' on' : ''), 'aria-pressed': k === v ? 'true' : 'false', onclick: () => { S.scale = v; render(); } }, l))) : null,
      ing] : null,
    steps.length ? [h('h2', {}, 'Instructions'), steps,
      d.s.size || d.i.size ? h('button', { class: 'btn ghost no-print', onclick: () => { d.s.clear(); d.i.clear(); render(); } }, 'Reset checks') : null] : null,
    notes.length ? [h('h2', {}, 'Notes'), notes] : null,
    r.nutrition ? h('h2', {}, 'Nutrition') : null,
    r.nutrition ? h('p', { class: 'pre' }, r.nutrition) : null,
    r.link ? h('h2', {}, 'Source') : null,
    r.link ? h('p', {}, /^https?:\/\//i.test(r.link) ? h('a', { href: r.link, target: '_blank', rel: 'noopener noreferrer' }, r.link) : r.link) : null,
    h('div', { class: 'actions mt no-print' },
      h('button', { class: 'btn' + (isToday ? ' ghost' : ''), onclick: () => patchAndRender(r, { lastCooked: isToday ? '' : today() }, isToday ? '' : 'Marked as cooked today') },
        isToday ? '✓ Cooked today (tap to undo)' : 'I cooked this')),
    h('div', { class: 'actions no-print' },
      h('button', { class: 'btn ghost', onclick: () => openForm(r.id) }, 'Edit'),
      h('button', { class: 'btn ghost', onclick: () => duplicate(r) }, 'Duplicate'))
  ];
}

/* ---------- add / edit ---------- */
function viewForm() {
  const r = S.form.id ? byId(S.form.id) : null;
  if (S.form.id && !r) { S.form = null; formDirty = () => false; return S.id ? viewRecipe() : viewList(); }
  const imgs = (r ? r.images : []).map(id => ({ id })), v = {};
  const fld = (k, label, rows, hint, ph) => {
    const val = r ? (Array.isArray(r[k]) ? r[k].join(', ') : r[k]) : '';
    v[k] = rows ? h('textarea', { id: 'f-' + k, rows, placeholder: ph || '' }, val) : h('input', { id: 'f-' + k, placeholder: ph || '', value: val });
    return h('div', {}, h('label', { for: 'f-' + k }, label), v[k], hint ? h('p', { class: 'hint' }, hint) : null);
  };
  const box = h('div', { class: 'thumbs' });
  const drawImgs = () => setKids(box, imgs.map((p, i) => h('div', { class: 'th' + (isRemote(p.id) ? ' web' : '') },
    p.id ? photoImg(p.id) : h('img', { src: p.url, alt: '' }),
    h('button', { class: 'x', 'aria-label': 'Remove photo', onclick: () => {
      const [x] = imgs.splice(i, 1); if (x && x.url) URL.revokeObjectURL(x.url); drawImgs();
    } }, '×'))));
  drawImgs();
  const pick = h('input', { type: 'file', accept: 'image/*', multiple: true, hidden: true, onchange: async e => {
    const files = Array.from(e.target.files); e.target.value = '';
    for (const f of files) {
      if (imgs.length >= LIMITS.images) { toast('Max ' + LIMITS.images + ' photos per recipe'); break; }
      if (f.size > LIMITS.file) { toast('That photo is too large'); continue; }
      try { const blob = await toPhoto(f); imgs.push({ blob, url: URL.createObjectURL(blob) }); } catch (_) { toast('Could not read that photo'); }
    }
    drawImgs();
  } });
  const addWeb = async () => {
    if (imgs.length >= LIMITS.images) { toast('Max ' + LIMITS.images + ' photos per recipe'); return; }
    const url = await askImageURL();
    if (!url) return;
    if (imgs.some(p => p.id === url)) { toast('That image is already added'); return; }
    if (imgs.length >= LIMITS.images) { toast('Max ' + LIMITS.images + ' photos per recipe'); return; }
    imgs.push({ id: url }); drawImgs();
  };
  const snapshot = () => JSON.stringify([Object.keys(v).map(k => v[k].value), imgs.map(p => p.id || p.url)]);
  let saving = false;
  const onSave = async e => {
    if (saving) return;
    const title = v.title.value.trim();
    if (!title) { toast('Add a title first'); v.title.focus(); return; }
    saving = true; e.target.disabled = true;
    const c = k => v[k].value.split('\n').map(x => x.trim()).filter(Boolean).join('\n');
    const photos = imgs.filter(p => !p.id).map(p => ({ id: pid(), blob: p.blob }));
    let pi = 0;
    const ids = imgs.map(p => p.id || photos[pi++].id);
    const drop = r ? r.images.filter(id => !ids.includes(id) && !isRemote(id)) : [];
    const now = Date.now();
    const rec = norm({ ...(r || {}), id: r ? r.id : uid(), addedAt: r ? r.addedAt : now, updatedAt: now, title, text: v.text.value.trim(), images: ids,
      categories: v.categories.value.split(',').map(x => x.trim()).filter(Boolean),
      yield: v.yield.value.trim(), prepTime: v.prepTime.value.trim(), cookTime: v.cookTime.value.trim(), totalTime: v.totalTime.value.trim(),
      ingredients: c('ingredients'), instructions: c('instructions'), notes: c('notes'), nutrition: c('nutrition'), link: v.link.value.trim() }, true);
    if (!(await putRecipe(rec, photos, drop))) { saving = false; e.target.disabled = false; return; }
    imgs.forEach(p => { if (p.url) URL.revokeObjectURL(p.url); });
    setInMemory(rec);
    formDirty = () => false;
    if (r) goBack(() => { render(); scrollTo(0, 0); toast('Recipe saved'); }, true);
    else goBack(() => { openRecipe(rec.id); toast('Recipe saved'); }, true);
  };
  const onDelete = async () => {
    if (!(await removeRecipes([r.id]))) return;
    protect(r.images);
    formDirty = () => false;
    goHome(() => { render(); scrollTo(0, 0); toast('Recipe deleted', { label: 'Undo', fn: () => restoreRecipes([r]) }); }, true);
  };
  const out = [
    h('h1', {}, r ? 'Edit recipe' : 'New recipe'),
    fld('title', 'Title', 0, '', 'e.g. Chili con carne'),
    fld('text', 'Description', 2),
    fld('categories', 'Categories', 0, 'Separate with commas.'),
    h('label', {}, 'Photos'), box,
    h('div', { class: 'actions' },
      h('button', { class: 'btn ghost', onclick: () => pick.click() }, 'Add photo'),
      h('button', { class: 'btn ghost', onclick: addWeb }, 'Add from web')), pick,
    h('p', { class: 'hint' }, 'Photos you add are stored on this device. Web images are shown from their address, so they need an internet connection and disappear if the site removes them.'),
    h('div', { class: 'g2' }, fld('yield', 'Servings'), fld('prepTime', 'Prep time'), fld('cookTime', 'Cook time'), fld('totalTime', 'Total time')),
    fld('ingredients', 'Ingredients', 8, 'One per line. Start a line with # for a section heading.'),
    fld('instructions', 'Instructions', 9, 'One step per line. Start a line with # for a section heading. Times like "20 min" become tap-to-start timers.'),
    fld('notes', 'Notes', 4, 'Section headings work here too.'),
    fld('nutrition', 'Nutrition', 4),
    fld('link', 'Source', 0, '', 'Web address or book name'),
    h('div', { class: 'actions mt' },
      h('button', { class: 'btn', onclick: onSave }, 'Save recipe'),
      h('button', { class: 'btn ghost', onclick: () => goBack() }, 'Cancel')),
    r ? h('div', { class: 'actions' }, h('button', { class: 'btn danger', onclick: onDelete }, 'Delete recipe')) : null
  ];
  const initial = snapshot();
  formDirty = () => snapshot() !== initial;
  return out;
}

/* Asks for a web image address and only accepts it once an image actually loads from it. */
function canLoad(url) {
  return new Promise(res => {
    const img = new Image();
    const end = ok => { clearTimeout(t); img.onload = img.onerror = null; res(ok); };
    const t = setTimeout(() => { img.src = ''; end(false); }, 15000);
    img.referrerPolicy = 'no-referrer';
    img.onload = () => end(img.naturalWidth > 0 && img.naturalHeight > 0);
    img.onerror = () => end(false);
    img.src = url;
  });
}
function askImageURL() {
  return new Promise(res => {
    let result = null, busy = false;
    const inp = h('input', { type: 'url', inputmode: 'url', placeholder: 'https://...', autocomplete: 'off', spellcheck: 'false', 'aria-label': 'Image web address' });
    const msg = h('p', { class: 'hint', role: 'status' });
    const add = async () => {
      if (busy) return;
      const raw = inp.value.trim(), url = remoteURL(raw);
      if (!url) {
        msg.textContent = /^http:\/\//i.test(raw) ? 'Only secure addresses (starting with https://) are supported.' : 'Enter the full web address of an image, starting with https://';
        inp.focus(); return;
      }
      busy = true; addBtn.disabled = true; msg.textContent = 'Checking the image...';
      const ok = await canLoad(url);
      busy = false; addBtn.disabled = false;
      if (!d.open) return;
      if (!ok) { msg.textContent = 'No image could be loaded from that address. Make sure it points to the image itself, not to a web page.'; inp.focus(); return; }
      result = url; d.close();
    };
    inp.addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); add(); } });
    const addBtn = h('button', { class: 'btn', onclick: add }, 'Add image');
    const d = h('dialog', { class: 'dlg' }, h('h2', {}, 'Add image from the web'),
      h('p', {}, 'Paste the address of an image. Tip: on most sites you can long-press or right-click an image and choose "Copy image address".'),
      inp, msg,
      h('div', { class: 'dlg-actions' }, addBtn, h('button', { class: 'btn ghost', onclick: () => d.close() }, 'Cancel')));
    d.addEventListener('close', () => { res(result); d.remove(); });
    document.body.append(d); d.showModal(); inp.focus();
  });
}

/* ---------- import (Recipe Keeper .json: a full backup, a backup part, or an exported recipe) ---------- */
class ImportError extends Error {}
/* Returns { list, tagged }. Tagged = carries the Recipe Keeper format stamp. */
async function readFile(f) {
  if (f.size > LIMITS.file) throw new ImportError('too large');
  if (!/\.json$/i.test(f.name)) throw new ImportError('not a .json file');
  let j;
  try { j = JSON.parse(await f.text()); } catch (e) { throw new ImportError('not valid JSON'); }
  let list, tagged = false;
  if (j && typeof j === 'object' && !Array.isArray(j) && Object.prototype.hasOwnProperty.call(j, 'format')) {
    if (j.format !== FORMAT || !Number.isInteger(j.version) || j.version < 1) throw new ImportError('not a Recipe Keeper file');
    if (j.version > FORMAT_VERSION) throw new ImportError('made by a newer version of Recipe Keeper');
    if (!Array.isArray(j.recipes)) throw new ImportError('damaged Recipe Keeper file');
    list = j.recipes; tagged = true;
  } else {
    if (f.size > LIMITS.untagged) throw new ImportError('too large');
    list = Array.isArray(j) ? j : [j];
  }
  if (list.length > LIMITS.recipes) throw new ImportError('too many recipes');
  return { list: list.filter(x => x && typeof x === 'object' && !Array.isArray(x) && typeof x.title === 'string' && x.title.trim()), tagged };
}
let importing = false;
async function importFiles(files) {
  if (importing || !files.length) return;
  if (files.length > LIMITS.files) { toast('Import up to ' + LIMITS.files + ' files at a time'); return; }
  importing = true;
  try { await doImport(files); }
  catch (e) { console.error(e); toast('Import stopped because of an unexpected error.'); render(); }
  finally { importing = false; }
}
/* Files are read and imported one at a time, so memory use stays at about one file. */
async function doImport(files) {
  const failed = [], added = [], replaced = [], seen = new Set();
  let untaggedChoice = null, mode = null, bad = 0, skipped = 0, lost = 0, imgCount = 0, bytes = 0, full = false;
  for (let fi = 0; fi < files.length && !full; fi++) {
    const f = files[fi], name = f.label || f.name;
    if (files.length > 1) toast('Reading file ' + (fi + 1) + ' of ' + files.length);
    let list, tagged;
    try { ({ list, tagged } = await readFile(f)); }
    catch (e) { failed.push(name + ' (' + (e instanceof ImportError ? e.message : 'unreadable') + ')'); continue; }
    if (!list.length) { failed.push(name + ' (no recipes)'); continue; }
    if (!tagged) {
      if (!untaggedChoice) {
        untaggedChoice = await choose(f.label ? 'Unrecognized text' : 'Unrecognized file',
          (f.label ? 'The pasted text is not in the Recipe Keeper format (it has no "format": "recipe-keeper").'
            : name + ' was not made by this version of Recipe Keeper (for example an old backup).') + ' Only import if you trust where it came from.' +
          (files.length > 1 ? ' Your choice applies to every such file in this import.' : ''),
          [['no', 'Skip it', 'btn'], ['yes', 'Import anyway'], ['cancel', 'Cancel import']]);
        if (!untaggedChoice || untaggedChoice === 'cancel') { untaggedChoice = 'cancel'; break; }
      }
      if (untaggedChoice !== 'yes') { failed.push(name + ' (skipped, not a Recipe Keeper file)'); continue; }
    }
    // Check every recipe on its own: one bad record never stops the rest.
    const items = [];
    for (const x of list) {
      try {
        const rec = norm(x, false), imgs = rawImages(x);
        if (seen.has(rec.id)) rec.id = uid();
        seen.add(rec.id);
        items.push({ rec, imgs });
      } catch (e) { bad++; }
    }
    list = null;
    if (!mode) {
      const clash = items.filter(it => byId(it.rec.id)).length;
      if (clash) {
        mode = await choose(clash === 1 ? '1 recipe already exists' : clash + ' recipes already exist',
          'Some recipes in this import are already on this device. What should happen to them?' +
          (files.length > 1 ? ' Your choice applies to the whole import.' : ''),
          [['skip', 'Keep mine, skip these', 'btn'], ['newer', 'Keep whichever was edited last'], ['replace', 'Replace mine with the imported ones'], ['both', 'Keep both'], ['cancel', 'Cancel import']]);
        if (!mode || mode === 'cancel') { mode = 'cancel'; break; }
      }
    }
    for (let k = 0; k < items.length; k++) {
      const { rec, imgs } = items[k];
      if (k % 10 === 0) toast('Importing ' + (k + 1) + ' of ' + items.length + (files.length > 1 ? ' (file ' + (fi + 1) + ' of ' + files.length + ')' : ''));
      const old = byId(rec.id);
      if (old) {
        if (mode === 'skip' || (mode === 'newer' && rec.updatedAt <= old.updatedAt)) { skipped++; continue; }
        if (mode === 'both') rec.id = uid();
      }
      const prev = old && old.id === rec.id ? old : null;
      if (!rec.addedAt) rec.addedAt = (prev && prev.addedAt) || Date.now();
      const photos = [], images = [];
      for (const it of imgs) {
        if (it.url) { images.push(it.url); continue; }
        if (imgCount >= LIMITS.importImages || bytes >= LIMITS.importBytes) { lost++; continue; }
        try {
          const blob = await toPhoto(b64ToBytes(it.b64)), id = pid();
          bytes += blob.size; imgCount++; photos.push({ id, blob }); images.push(id);
        } catch (e) { lost++; }
      }
      rec.images = images;
      if (!(await putRecipe(rec, photos))) { failed.push('stopped early, storage is full'); full = true; break; }
      if (prev) { replaced.push(prev); protect(prev.images); } else added.push(rec);
      setInMemory(rec);
    }
  }
  if (bad) failed.push(plural(bad, 'damaged recipe', 'damaged recipes') + ' skipped');
  render();
  const n = added.length + replaced.length;
  if (!n && (untaggedChoice === 'cancel' || mode === 'cancel')) { toast('Import cancelled'); return; }
  const msg = [n ? 'Imported ' + plural(n, 'recipe', 'recipes') : 'Nothing imported',
    skipped ? skipped + ' skipped' : '', lost ? plural(lost, 'photo', 'photos') + ' could not be read' : '',
    failed.length ? 'Not imported: ' + failed.join(', ') : ''].filter(Boolean).join('. ');
  toast(msg, n ? { label: 'Undo', fn: () => undoImport(added, replaced) } : null);
}
async function undoImport(added, replaced) {
  if (added.length && !(await removeRecipes(added.map(r => r.id)))) return;
  if (replaced.length && !(await putRecipes(replaced))) return;
  replaced.forEach(setInMemory);
  sweep(); render();
  toast('Import undone');
}

/* ---------- start ---------- */
applyTheme(curTheme());
(async () => {
  if (FRAMED) { render(); return; }
  try {
    idb = await openDb();
    recipes = await loadAll();
  } catch (e) {
    console.error(e);
    S.fatal = 'This browser blocked access to the app\'s storage, or there is not enough memory or space right now.';
    render();
    return;
  }
  render();
  try {
    if (navigator.storage && navigator.storage.persisted) {
      let p = await navigator.storage.persisted();
      if (!p && navigator.storage.persist) p = await navigator.storage.persist();
      S.persisted = !!p;
      if (!S.id && !S.form) render();
    }
  } catch (e) {}
  await cleanOldPhotos();
  sweep();
  if ('serviceWorker' in navigator && (location.protocol === 'https:' || location.hostname === 'localhost')) {
    let swUrl = 'sw.js';
    try {
      if (window.trustedTypes && trustedTypes.createPolicy) {
        swUrl = trustedTypes.createPolicy('rk', { createScriptURL: u => { if (u !== 'sw.js') throw new TypeError('blocked'); return u; } }).createScriptURL('sw.js');
      }
    } catch (e) {}
    navigator.serviceWorker.register(swUrl).catch(() => {});
    navigator.serviceWorker.ready.then(() => setTimeout(() => checkVersion(0), 3000)).catch(() => {});
  }
})();
