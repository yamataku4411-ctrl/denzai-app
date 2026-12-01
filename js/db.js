// IndexedDB を使った永続保存（キー・バリュー形式）。使えない環境では localStorage にフォールバック
const DB_NAME = 'denzai-order';
const DB_VER = 1;
const STORES = ['kv', 'images'];
let dbp = null;
let fallback = false;

function open() {
  if (dbp) return dbp;
  dbp = new Promise((resolve) => {
    try {
      const req = indexedDB.open(DB_NAME, DB_VER);
      req.onupgradeneeded = () => STORES.forEach((s) => req.result.objectStoreNames.contains(s) || req.result.createObjectStore(s));
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => { fallback = true; resolve(null); };
    } catch { fallback = true; resolve(null); }
  });
  return dbp;
}

function lsKey(store, key) { return `${DB_NAME}:${store}:${key}`; }

async function tx(store, mode, fn) {
  const db = await open();
  if (!db) return null;
  return new Promise((resolve, reject) => {
    const t = db.transaction(store, mode);
    const s = t.objectStore(store);
    const r = fn(s);
    t.oncomplete = () => resolve(r && 'result' in r ? r.result : undefined);
    t.onerror = () => reject(t.error);
  });
}

export async function get(key, def = null, store = 'kv') {
  await open();
  if (fallback) {
    try { const v = localStorage.getItem(lsKey(store, key)); return v === null ? def : JSON.parse(v); } catch { return def; }
  }
  const v = await tx(store, 'readonly', (s) => s.get(key));
  return v === undefined ? def : v;
}
export async function set(key, value, store = 'kv') {
  await open();
  if (fallback) { try { localStorage.setItem(lsKey(store, key), JSON.stringify(value)); } catch (e) { throw new Error('保存容量が不足しています'); } return; }
  await tx(store, 'readwrite', (s) => s.put(value, key));
}
export async function del(key, store = 'kv') {
  await open();
  if (fallback) { localStorage.removeItem(lsKey(store, key)); return; }
  await tx(store, 'readwrite', (s) => s.delete(key));
}
export async function entries(store = 'kv') {
  await open();
  if (fallback) {
    const out = [];
    const pre = `${DB_NAME}:${store}:`;
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i);
      if (k.startsWith(pre)) out.push([k.slice(pre.length), JSON.parse(localStorage.getItem(k))]);
    }
    return out;
  }
  const db = await open();
  return new Promise((resolve, reject) => {
    const out = [];
    const t = db.transaction(store, 'readonly');
    const req = t.objectStore(store).openCursor();
    req.onsuccess = () => { const c = req.result; if (c) { out.push([c.key, c.value]); c.continue(); } };
    t.oncomplete = () => resolve(out);
    t.onerror = () => reject(t.error);
  });
}
export async function clear(store = 'kv') {
  await open();
  if (fallback) {
    const pre = `${DB_NAME}:${store}:`;
    Object.keys(localStorage).filter((k) => k.startsWith(pre)).forEach((k) => localStorage.removeItem(k));
    return;
  }
  await tx(store, 'readwrite', (s) => s.clear());
}

/** ストレージを「永続」にするよう要求（ブラウザによる自動削除を防ぐ） */
export async function requestPersist() {
  try { if (navigator.storage && navigator.storage.persist) return await navigator.storage.persist(); } catch { /* noop */ }
  return false;
}

/** バックアップ用に全データを書き出し */
export async function exportAll() {
  return { app: 'denzai-order', format: 1, exportedAt: new Date().toISOString(), kv: Object.fromEntries(await entries('kv')), images: Object.fromEntries(await entries('images')) };
}
/** バックアップから復元（既存データは置き換え） */
export async function importAll(data) {
  if (!data || data.app !== 'denzai-order' || !data.kv) throw new Error('このアプリのバックアップファイルではありません');
  await clear('kv');
  await clear('images');
  for (const [k, v] of Object.entries(data.kv)) await set(k, v, 'kv');
  for (const [k, v] of Object.entries(data.images || {})) await set(k, v, 'images');
}
