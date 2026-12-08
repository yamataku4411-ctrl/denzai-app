// Service Worker: 通信できるときは常に最新を取得し、圏外のときだけ保存済みの画面で起動する
const VERSION = 'v1.6.1';
const CACHE = `denzai-${VERSION}`;
const SHELL = [
  './', './index.html', './css/app.css', './js/app.js', './js/logic.js', './js/db.js', './js/ocr.js',
  './data/products.json', './data/catalog/index.json', './data/catalog/panasonic.json', './data/catalog/jimbo.json',
  './data/catalog/toshiba.json', './data/catalog/odelic.json', './data/catalog/tempearl.json', './manifest.webmanifest', './icons/icon-192.png', './icons/icon-512.png', './icons/apple-touch-icon.png',
];

self.addEventListener('install', (e) => {
  // ブラウザのHTTPキャッシュを経由せず最新を保存
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL.map((u) => new Request(u, { cache: 'reload', credentials: 'include' })))).then(() => self.skipWaiting()));
});
self.addEventListener('activate', (e) => {
  e.waitUntil(caches.keys().then((keys) => Promise.all(keys.filter((k) => k.startsWith('denzai-') && k !== CACHE).map((k) => caches.delete(k)))).then(() => self.clients.claim()));
});
self.addEventListener('fetch', (e) => {
  const url = new URL(e.request.url);
  if (e.request.method !== 'GET' || url.origin !== location.origin) return; // 外部（LINE・メーカー画像・OCR）は素通し
  // ネットワーク優先（最新を表示）→ 圏外ならキャッシュ
  // 画面遷移は元のリクエストのまま取得（ログイン画面へのリダイレクトもそのまま通す）
  const req = e.request.mode === 'navigate' ? e.request : new Request(e.request, { cache: 'no-cache' });
  e.respondWith(
    fetch(req)
      .then((r) => { if (r.ok && !r.redirected && r.type === 'basic') { const cp = r.clone(); caches.open(CACHE).then((c) => c.put(e.request, cp)); } return r; })
      .catch(() => caches.match(e.request, { ignoreSearch: true }).then((hit) => hit || caches.match('./index.html'))),
  );
});
