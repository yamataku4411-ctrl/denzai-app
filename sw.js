// Service Worker: アプリ本体をキャッシュしてオフラインでも起動できるようにする
const VERSION = 'v1.1.0';
const CACHE = `denzai-${VERSION}`;
const SHELL = [
  './', './index.html', './css/app.css', './js/app.js', './js/logic.js', './js/db.js', './js/ocr.js',
  './data/products.json', './manifest.webmanifest', './icons/icon-192.png', './icons/icon-512.png', './icons/apple-touch-icon.png',
];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting()));
});
self.addEventListener('activate', (e) => {
  e.waitUntil(caches.keys().then((keys) => Promise.all(keys.filter((k) => k.startsWith('denzai-') && k !== CACHE).map((k) => caches.delete(k)))).then(() => self.clients.claim()));
});
self.addEventListener('fetch', (e) => {
  const url = new URL(e.request.url);
  if (e.request.method !== 'GET' || url.origin !== location.origin) return; // 外部（LINE・メーカー画像・OCR）は素通し
  // 商品マスターは最新を優先（オフライン時はキャッシュ）
  if (url.pathname.endsWith('/data/products.json')) {
    e.respondWith(fetch(e.request).then((r) => { const cp = r.clone(); caches.open(CACHE).then((c) => c.put(e.request, cp)); return r; }).catch(() => caches.match(e.request)));
    return;
  }
  // それ以外はキャッシュ優先＋裏で更新
  e.respondWith(caches.match(e.request, { ignoreSearch: true }).then((hit) => {
    const net = fetch(e.request).then((r) => { if (r.ok) { const cp = r.clone(); caches.open(CACHE).then((c) => c.put(e.request, cp)); } return r; }).catch(() => hit);
    return hit || net;
  }));
});
