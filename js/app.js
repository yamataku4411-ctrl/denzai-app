import * as db from './db.js';
import {
  STATUSES, statusLabel, CATEGORY_FILTERS, normalizeModel, matchesQuery, calcTotal, canOrderLoose, canOrderBox,
  addToCart, buildOrderText, nextOrderNo, reorderToCart, validateNewProduct, isValidJan,
  applyMovement, pendingQty, recommendedQty, expandCatalog, isPieceOrder, mergeServerStatus, OPEN_STATUSES,
} from './logic.js';
import { api, pushSupported, pushState, enablePush, disablePush, isStandalone, isIOS } from './api.js';

const APP_VERSION = '2.0.0';
const PAGE = 60; // ホームで一度に表示する件数
const $ = (s, r = document) => r.querySelector(s);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

/* ================= 状態 ================= */
const S = {
  master: null, products: [], byId: new Map(), images: new Map(),
  custom: [], overrides: {}, favorites: [], usage: {}, cart: [], cartMeta: {}, history: [],
  suppliers: [], settings: {}, recentPlaces: [], recentSites: [], inventory: {}, movements: [],
  catalogs: [], catalogProducts: [],
  me: null, orders: [], ordersLoadedAt: 0,
  ui: { cat: 'すべて', q: '', supplier: null, maker: '', limit: PAGE },
};
const DEFAULT_SETTINGS = {
  showOfficialImages: true, includeOrderNo: false, includeSupplierName: false, sort: 'usage',
  greeting: 'お世話になっております。\n下記商品の発注をお願いします。', closing: 'よろしくお願いいたします。',
  lastBackupAt: null, ordererName: '',
};

async function load() {
  const res = await fetch('data/products.json', { cache: 'no-cache' });
  S.master = await res.json();
  await loadCatalogs();
  const keys = ['custom', 'overrides', 'favorites', 'usage', 'cart', 'cartMeta', 'history', 'suppliers', 'settings', 'recentPlaces', 'recentSites', 'inventory', 'movements'];
  const defs = { custom: [], overrides: {}, favorites: [], usage: {}, cart: [], cartMeta: {}, history: [], suppliers: [], settings: {}, recentPlaces: [], recentSites: [], inventory: {}, movements: [] };
  const vals = await Promise.all(keys.map((k) => db.get(k, defs[k])));
  keys.forEach((k, i) => { S[k] = vals[i] ?? defs[k]; });
  S.settings = { ...DEFAULT_SETTINGS, ...S.settings };
  // v1.1: メーカー公式画像を既定で表示に変更（以前の既定OFFが保存されている端末も一度だけONにする）
  if (!S.settings.imgDefaultV2) { S.settings.showOfficialImages = true; S.settings.imgDefaultV2 = true; await db.set('settings', S.settings); }
  if (!S.suppliers.length) { S.suppliers = [{ id: 's1', name: '電材屋' }]; await db.set('suppliers', S.suppliers); }
  S.ui.supplier = S.settings.currentSupplier && S.suppliers.some((s) => s.id === S.settings.currentSupplier) ? S.settings.currentSupplier : S.suppliers[0].id;
  for (const [k, v] of await db.entries('images')) S.images.set(k, v);
  rebuildProducts();
  db.requestPersist();
}
/** メーカーWebカタログ（data/catalog/*.json）を読み込む。失敗しても基本の商品だけで動く */
async function loadCatalogs() {
  try {
    const idx = await (await fetch('data/catalog/index.json', { cache: 'no-cache' })).json();
    const cats = await Promise.all(idx.catalogs.map(async (c) => {
      try { const r = await fetch(`data/catalog/${c.file}`, { cache: 'no-cache' }); return r.ok ? { ...c, ...(await r.json()) } : null; } catch { return null; }
    }));
    S.catalogs = cats.filter(Boolean);
    const seen = new Set(S.master.products.map((p) => normalizeModel(p.model)));
    let order = 10000; const out = [];
    for (const c of S.catalogs) {
      for (const p of expandCatalog(c, order)) { const k = normalizeModel(p.model); if (!seen.has(k)) { seen.add(k); out.push(p); } }
      order += 100000;
    }
    S.catalogProducts = out;
  } catch { S.catalogs = []; S.catalogProducts = []; }
}
function rebuildProducts() {
  const list = S.master.products.map((p) => ({ ...p, ...(S.overrides[p.id] || {}), source: 'master' }))
    .concat(S.catalogProducts.map((p) => (S.overrides[p.id] ? { ...p, ...S.overrides[p.id], source: 'master' } : Object.assign(p, { source: 'master' }))))
    .concat(S.custom.map((p) => ({ ...p, source: 'custom' })));
  S.allProducts = list;
  S.products = list.filter((p) => !p.hidden);
  S.byId = new Map(list.map((p) => [p.id, p]));
}
const save = (k) => db.set(k, S[k]);

/* ================= 共通UI ================= */
let toastTimer;
function toast(msg) {
  const t = $('#toast'); t.textContent = msg; t.hidden = false;
  clearTimeout(toastTimer); toastTimer = setTimeout(() => { t.hidden = true; }, 2200);
}
let sheetHandler = null;
function openSheet(html, handler) {
  const sh = $('#sheet'); $('.sheet-panel', sh).innerHTML = html; sh.hidden = false; sheetHandler = handler || null;
  document.body.style.overflow = 'hidden';
}
function closeSheet() { $('#sheet').hidden = true; sheetHandler = null; document.body.style.overflow = ''; }

const CAT_ICON = {
  'スイッチ': '<rect x="30" y="18" width="40" height="64" rx="6"/><rect x="38" y="30" width="24" height="40" rx="4" fill="#d1fae5"/><circle cx="50" cy="62" r="3" fill="#16a34a" stroke="none"/>',
  'ハンドル': '<rect x="34" y="22" width="32" height="56" rx="8"/><line x1="40" y1="68" x2="60" y2="68"/>',
  'コンセント': '<rect x="24" y="18" width="52" height="64" rx="8"/><line x1="40" y1="36" x2="40" y2="48"/><line x1="60" y1="36" x2="60" y2="48"/><line x1="40" y1="58" x2="40" y2="70"/><line x1="60" y1="58" x2="60" y2="70"/>',
  'プレート': '<rect x="22" y="12" width="56" height="76" rx="8"/><rect x="36" y="30" width="28" height="40" rx="3"/>',
  '取付枠': '<rect x="26" y="14" width="48" height="72" rx="3"/><rect x="36" y="26" width="28" height="48"/><circle cx="50" cy="20" r="2"/><circle cx="50" cy="80" r="2"/>',
  '取付金具': '<path d="M30 20h20v60H30zM50 30h20M50 70h20"/>',
  'テレビ': '<rect x="24" y="18" width="52" height="64" rx="8"/><circle cx="50" cy="50" r="12"/><circle cx="50" cy="50" r="3"/>',
  'LAN・通信': '<rect x="24" y="18" width="52" height="64" rx="8"/><path d="M38 40h24v18h-6v6H44v-6h-6z"/>',
  '照明': '<path d="M30 30h40l-8 22H38z"/><line x1="50" y1="14" x2="50" y2="30"/><path d="M42 60a8 8 0 0 0 16 0"/><line x1="36" y1="72" x2="32" y2="80"/><line x1="64" y1="72" x2="68" y2="80"/><line x1="50" y1="74" x2="50" y2="84"/>',
  '配管・ボックス': '<rect x="40" y="30" width="36" height="40" rx="4"/><path d="M12 44h28M12 56h28"/><circle cx="58" cy="50" r="6"/>',
  'ブレーカー・分電盤': '<rect x="22" y="14" width="56" height="72" rx="4"/><rect x="32" y="28" width="10" height="20"/><rect x="45" y="28" width="10" height="20"/><rect x="58" y="28" width="10" height="20"/><line x1="32" y1="64" x2="68" y2="64"/>',
  'その他': '<rect x="30" y="26" width="40" height="48" rx="6"/>',
};
function placeholder(p) {
  const icon = CAT_ICON[p.category] || CAT_ICON['その他'];
  return `<svg class="ph" viewBox="0 0 100 100" aria-hidden="true"><g fill="#fff" stroke="#16a34a" stroke-width="3" stroke-linecap="round" stroke-linejoin="round" transform="translate(10 10) scale(.8)">${icon}</g></svg>`;
}
function imgHtml(p) {
  // 優先順位: 端末で登録した写真 > メーカー公式画像(設定ON) > 同梱の撮影写真 > カテゴリー図
  const u = S.images.get(p.id);
  if (u) return `<div class="pimg"><img src="${esc(u)}" alt="${esc(p.model)}" loading="lazy"></div>`;
  const photo = p.image && p.image.photoUrl;
  if (S.settings.showOfficialImages && p.image && p.image.officialUrl) {
    return `<div class="pimg" data-ph="${esc(p.id)}"><img src="${esc(p.image.officialUrl)}" alt="${esc(p.model)}" loading="lazy" referrerpolicy="no-referrer" data-imgfail ${photo ? `data-fallback="${esc(photo)}"` : ''}></div>`;
  }
  if (photo) return `<div class="pimg" data-ph="${esc(p.id)}"><img src="${esc(photo)}" alt="${esc(p.model)}" loading="lazy" data-imgfail></div>`;
  return `<div class="pimg is-ph">${placeholder(p)}</div>`;
}
document.addEventListener('error', (e) => {
  const el = e.target;
  if (el.tagName === 'IMG' && el.hasAttribute('data-imgfail')) {
    if (el.dataset.fallback) { const f = el.dataset.fallback; el.removeAttribute('data-fallback'); el.src = f; return; }
    const box = el.closest('[data-ph]'); const p = box && S.byId.get(box.dataset.ph);
    if (p) { box.innerHTML = placeholder(p); box.classList.add('is-ph'); }
  }
}, true);
const unitOf = (p) => p.unit || '個';
function boxLabel(p) {
  if (isPieceOrder(p)) return `1${esc(unitOf(p))}から発注`;
  return `${p.boxQty}${esc(unitOf(p))}入り`;
}
const supName = (id) => (S.suppliers.find((s) => s.id === id) || { name: '(削除された発注先)' }).name;
const cartFor = (sid) => S.cart.filter((c) => c.supplierId === sid && S.byId.has(c.productId));
const fmtDate = (t) => { const d = new Date(t); return `${d.getFullYear()}/${d.getMonth() + 1}/${d.getDate()} ${d.getHours()}:${String(d.getMinutes()).padStart(2, '0')}`; };

const isSupplier = () => !!(S.me && S.me.role === 'supplier');
function applyRole() {
  // 受注側（電材屋）は「受注」タブ、発注側は「お気に入り・発注リスト・発注履歴」を表示
  const sup = isSupplier();
  document.querySelectorAll('#nav [data-role="orderer"]').forEach((x) => { x.hidden = sup; });
  document.querySelectorAll('#nav [data-role="supplier"]').forEach((x) => { x.hidden = !sup; });
}
function updateBadges() {
  const ob = $('#ordersBadge'); const nn = S.orders.filter((o) => o.status === 'new').length;
  if (ob) { ob.hidden = !nn; ob.textContent = nn; }
  if (isSupplier()) { $('#cartbar').hidden = true; return; }
  const n = S.cart.filter((c) => S.byId.has(c.productId)).length;
  const b = $('#navBadge'); b.hidden = !n; b.textContent = n;
  const bar = $('#cartbar');
  const route = location.hash.slice(1).split('/')[0] || 'home';
  if (n && (route === 'home' || route === 'fav')) {
    bar.hidden = false;
    bar.innerHTML = `<a href="#cart"><span>発注リスト ${n}品目</span><span>確認する ›</span></a>`;
  } else bar.hidden = true;
}

/* ================= ルーティング ================= */
function route() {
  const [r, a, b] = location.hash.slice(1).split('/');
  const name = r || 'home';
  document.querySelectorAll('#nav a').forEach((x) => x.setAttribute('aria-current', x.dataset.nav === name ? 'page' : 'false'));
  const v = $('#view');
  if (name === 'home' || name === 'fav') v.innerHTML = viewHome(name === 'fav');
  else if (name === 'cart') v.innerHTML = viewCart();
  else if (name === 'history') v.innerHTML = a ? viewHistoryDetail(a) : viewHistory();
  else if (name === 'settings') v.innerHTML = viewSettings(a, b);
  else if (name === 'orders') v.innerHTML = a ? viewOrderDetail(a) : viewOrders();
  else v.innerHTML = viewHome(false);
  applyRole();
  updateBadges();
  if (name === 'settings' && (a === 'add' || a === 'edit')) initProductForm(a === 'edit' ? b : null);
  if (name === 'settings' && !a) renderPushBox();
}
window.addEventListener('hashchange', () => { window.scrollTo(0, 0); route(); });

/* ================= ホーム ================= */
function sortedProducts(list) {
  const s = S.settings.sort;
  const arr = [...list];
  if (s === 'model') arr.sort((a, b) => a.model.localeCompare(b.model));
  else if (s === 'usage') arr.sort((a, b) => (S.usage[b.id] || 0) - (S.usage[a.id] || 0) || (a.sortOrder ?? 9999) - (b.sortOrder ?? 9999));
  else arr.sort((a, b) => (a.sortOrder ?? 9999) - (b.sortOrder ?? 9999));
  return arr;
}
function filtered(favOnly) {
  const cat = favOnly ? 'お気に入り' : S.ui.cat;
  return sortedProducts(S.products.filter((p) => {
    if (cat === 'お気に入り' && !S.favorites.includes(p.id)) return false;
    if (cat !== 'すべて' && cat !== 'お気に入り' && p.category !== cat) return false;
    if (S.ui.maker && p.maker !== S.ui.maker) return false;
    return matchesQuery(p, S.ui.q);
  }));
}
function cardHtml(p) {
  const fav = S.favorites.includes(p.id);
  const inC = S.cart.find((c) => c.productId === p.id && c.supplierId === S.ui.supplier);
  const t = inC ? calcTotal(p, inC.boxes, inC.loose).total : 0;
  return `<article class="card" data-id="${esc(p.id)}">
    ${t ? `<span class="incart">リスト ${t}${esc(unitOf(p))}</span>` : ''}
    <button class="tap" data-action="open-qty" data-id="${esc(p.id)}" aria-label="${esc(p.model)} 数量を選ぶ">
      ${imgHtml(p)}
      <div class="info"><div class="model">${esc(p.model)}</div><div class="name">${esc(p.name)}</div><div class="qty">${boxLabel(p)}</div></div>
    </button>
    ${isSupplier() ? '' : `<div class="acts">
      <button class="fav" data-action="fav" data-id="${esc(p.id)}" aria-pressed="${fav}" aria-label="お気に入り"><svg viewBox="0 0 24 24"><path d="m12 3 2.7 5.6 6.1.9-4.4 4.3 1 6.1L12 17l-5.4 2.9 1-6.1-4.4-4.3 6.1-.9z"/></svg></button>
      <button class="add" data-action="quick-add" data-id="${esc(p.id)}">＋ 追加</button>
    </div>`}
  </article>`;
}
function gridHtml(favOnly) {
  const list = filtered(favOnly);
  if (!list.length) {
    return favOnly && !S.favorites.length
      ? '<div class="empty">お気に入りはまだありません。<br>商品カードの ☆ をタップすると登録できます。</div>'
      : '<div class="empty">該当する商品がありません。<br><a href="#settings/add" class="btn">＋ 商品を追加する</a></div>';
  }
  const shown = list.slice(0, S.ui.limit);
  const rest = list.length - shown.length;
  return `<p class="count">${list.length.toLocaleString()}件${rest > 0 ? `（${shown.length}件を表示中）` : ''}</p><div class="grid">${shown.map(cardHtml).join('')}</div>
    ${rest > 0 ? `<button class="btn more" data-action="more">もっと見る（残り${rest.toLocaleString()}件）</button>` : ''}`;
}
function viewHome(favOnly) {
  const cats = favOnly ? '' : `<div class="chips" role="toolbar" aria-label="カテゴリー">${CATEGORY_FILTERS.map((c) => `<button class="chip" data-action="cat" data-cat="${esc(c)}" aria-pressed="${S.ui.cat === c}">${esc(c)}</button>`).join('')}</div>`;
  return `<header class="top">
    <h1>${favOnly ? '★ お気に入り' : '電材かんたん発注'}<span class="sub">${S.suppliers.length > 1 ? '発注先：' + esc(supName(S.ui.supplier)) : ''}</span></h1>
    <div class="search">
      <input type="search" id="q" placeholder="型番・商品名で検索" value="${esc(S.ui.q)}" autocomplete="off" enterkeyhint="search" inputmode="search">
      <select id="maker" aria-label="メーカー"><option value="">全メーカー</option>${makerList().map((m) => `<option value="${esc(m)}"${S.ui.maker === m ? ' selected' : ''}>${esc(m)}</option>`).join('')}</select>
      <select id="sort" aria-label="並び順">
        <option value="usage"${S.settings.sort === 'usage' ? ' selected' : ''}>よく使う順</option>
        <option value="default"${S.settings.sort === 'default' ? ' selected' : ''}>標準順</option>
        <option value="model"${S.settings.sort === 'model' ? ' selected' : ''}>型番順</option>
      </select>
    </div>
    ${cats}
  </header>
  <div id="gridwrap">${gridHtml(favOnly)}</div>`;
}
function makerList() {
  const n = new Map(); for (const p of S.products) if (p.maker) n.set(p.maker, (n.get(p.maker) || 0) + 1);
  return [...n.keys()];
}
function refreshGrid() {
  const w = $('#gridwrap'); if (w) w.innerHTML = gridHtml(location.hash.startsWith('#fav'));
  updateBadges();
}

/* ================= 数量選択シート ================= */
function openQty(id, { mode = 'add', supplierId = S.ui.supplier } = {}) {
  const p = S.byId.get(id); if (!p) return;
  const existing = S.cart.find((c) => c.productId === id && c.supplierId === supplierId);
  const st = mode === 'edit' && existing ? { boxes: existing.boxes, loose: existing.loose } : { boxes: canOrderBox(p) ? 1 : 0, loose: canOrderBox(p) ? 0 : (canOrderLoose(p) ? 1 : 0) };
  st.supplierId = supplierId;
  const u = unitOf(p);
  const render = () => {
    const q = calcTotal(p, st.boxes, st.loose);
    const looseOk = canOrderLoose(p);
    const boxOk = canOrderBox(p);
    openSheet(`
      <div class="sheet-head">${imgHtml(p)}<div><div class="model">${esc(p.model)}</div><div>${esc(p.name)}</div><div class="muted">${esc(p.maker || '')}${p.listPriceExTax ? `　希望小売 ${esc(p.listPriceExTax.toLocaleString())}円（税抜）` : ''}</div><div style="margin-top:4px;font-weight:700">${boxLabel(p)}</div></div></div>
      ${p.catalog ? `<p class="muted spec">${esc(p.spec)}${p.spec ? '<br>' : ''}<a href="${esc(p.verification.url)}" target="_blank" rel="noopener">メーカー公式ページで仕様・画像を確認 ›</a></p>` : ''}
      ${S.suppliers.length > 1 ? `<div class="chips" style="padding-top:0">${S.suppliers.map((s) => `<button class="chip sm" data-sa="sup" data-v="${esc(s.id)}" aria-pressed="${s.id === st.supplierId}">${esc(s.name)}</button>`).join('')}</div>` : ''}
      ${isPieceOrder(p) ? '' : `<div class="stepper${boxOk ? '' : ' disabled'}"><div class="lbl">箱数<small>${boxOk ? `1箱＝${p.boxQty}${esc(u)}` : '箱入数が要確認のため選択できません'}</small></div>
        <div class="ctl"><button data-sa="box-" aria-label="箱数を減らす" ${boxOk ? '' : 'disabled'}>－</button><input id="inBox" type="number" inputmode="numeric" min="0" value="${q.boxes}" ${boxOk ? '' : 'disabled'} aria-label="箱数"><button class="plus" data-sa="box+" aria-label="箱数を増やす" ${boxOk ? '' : 'disabled'}>＋</button></div></div>`}
      ${boxOk ? `<div class="quick">${[1, 2, 3, 5, 10].map((n) => `<button data-sa="boxset" data-v="${n}">${n}箱</button>`).join('')}</div>` : ''}
      <div class="stepper${looseOk ? '' : ' disabled'}"><div class="lbl">${isPieceOrder(p) ? '数量' : 'バラ'}<small>${looseOk ? `1${esc(u)}単位` : '箱単位でのみ発注できます'}</small></div>
        <div class="ctl"><button data-sa="loose-" aria-label="バラを減らす" ${looseOk ? '' : 'disabled'}>－</button><input id="inLoose" type="number" inputmode="numeric" min="0" value="${q.loose}" ${looseOk ? '' : 'disabled'} aria-label="バラ数量"><button class="plus" data-sa="loose+" aria-label="バラを増やす" ${looseOk ? '' : 'disabled'}>＋</button></div></div>
      <div class="sumline"><span>合計発注数量${q.boxes && q.loose ? `<br><small class="muted">${p.boxQty}${esc(u)}×${q.boxes}箱＋バラ${q.loose}${esc(u)}</small>` : ''}</span><b id="sumTotal">${q.total}${esc(u)}</b></div>
      ${q.total <= 0 ? '<p class="err" style="text-align:center">数量を1以上にしてください</p>' : ''}
      <div class="stack">
        <button class="btn primary" data-sa="commit" ${q.total <= 0 || isSupplier() ? 'disabled' : ''}>${mode === 'edit' ? '数量を変更する' : '発注リストに追加'}</button>
        <button class="btn" data-action="close-sheet">閉じる</button>
      </div>`, handler);
  };
  const handler = (act, el) => {
    if (act === 'box+') st.boxes++;
    if (act === 'box-') st.boxes = Math.max(0, st.boxes - 1);
    if (act === 'loose+') st.loose++;
    if (act === 'loose-') st.loose = Math.max(0, st.loose - 1);
    if (act === 'boxset') st.boxes = Number(el.dataset.v);
    if (act === 'sup') st.supplierId = el.dataset.v;
    if (act === 'input') { st.boxes = $('#inBox') ? Math.max(0, parseInt($('#inBox').value, 10) || 0) : 0; st.loose = Math.max(0, parseInt($('#inLoose').value, 10) || 0); }
    if (act === 'commit') {
      try {
        S.cart = addToCart(S.cart, p, st.boxes, st.loose, st.supplierId, { replace: mode === 'edit' });
      } catch (e) { toast(e.message); return; }
      if (mode !== 'edit') { S.usage[p.id] = (S.usage[p.id] || 0) + 1; save('usage'); }
      save('cart'); closeSheet();
      const c = S.cart.find((x) => x.productId === p.id && x.supplierId === st.supplierId);
      toast(`${p.model} を${mode === 'edit' ? '変更' : '追加'}（計${calcTotal(p, c.boxes, c.loose).total}${u}）`);
      if (location.hash.startsWith('#cart')) route(); else refreshGrid();
      return;
    }
    if (act === 'input') { const q = calcTotal(p, st.boxes, st.loose); $('#sumTotal').textContent = q.total + u; const btn = $('[data-sa="commit"]'); if (btn) btn.disabled = q.total <= 0; return; }
    render();
  };
  render();
}
function quickAdd(id) {
  const p = S.byId.get(id);
  if (!p) return;
  const piece = isPieceOrder(p) && canOrderLoose(p);
  if (!piece && !canOrderBox(p)) { openQty(id); return; }
  S.cart = piece ? addToCart(S.cart, p, 0, 1, S.ui.supplier) : addToCart(S.cart, p, 1, 0, S.ui.supplier);
  S.usage[p.id] = (S.usage[p.id] || 0) + 1;
  save('usage'); save('cart');
  const c = S.cart.find((x) => x.productId === p.id && x.supplierId === S.ui.supplier);
  toast(`${p.model} ${piece ? '1' + unitOf(p) : '1箱'}追加（計${calcTotal(p, c.boxes, c.loose).total}${unitOf(p)}）`);
  refreshGrid();
}

/* ================= 発注リスト ================= */
/** 発注リストの箱数・バラ数をタップしたときの数量選択 */
function pickQty(id, field) {
  const c = S.cart.find((x) => x.productId === id && x.supplierId === S.ui.supplier); const p = S.byId.get(id);
  if (!c || !p) return;
  const u = unitOf(p);
  const isBox = field === 'boxes';
  const other = isBox ? c.loose : c.boxes;
  const nums = [...Array(20)].map((_, i) => i + 1).concat([25, 30, 40, 50]);
  if (other > 0) nums.unshift(0);
  const label = (n) => (isBox ? `${n}箱` : isPieceOrder(p) ? `${n}${u}` : `バラ${n}`);
  const sub = (n) => (isBox ? `${p.boxQty * n}${u}` : '');
  openSheet(`<h3 style="margin:4px 0 4px"><span class="model">${esc(p.model)}</span></h3><p class="muted" style="margin:0 0 10px">${esc(p.name)}<br>${isBox ? `1箱＝${p.boxQty}${esc(u)}　` : ''}選んだ数に変更します</p>
    <div class="pick-grid">${nums.map((n) => `<button data-sa="pick" data-v="${n}" aria-pressed="${c[field] === n}">${esc(label(n))}${sub(n) ? `<small>${esc(sub(n))}</small>` : ''}</button>`).join('')}</div>
    <div class="stack" style="margin-top:12px"><button class="btn" data-action="close-sheet">閉じる</button></div>`, (act, el) => {
    if (act !== 'pick') return;
    const n = { boxes: c.boxes, loose: c.loose }; n[field] = Number(el.dataset.v);
    S.cart = addToCart(S.cart, p, n.boxes, n.loose, S.ui.supplier, { replace: true });
    save('cart'); closeSheet(); toast(`${p.model} を ${calcTotal(p, n.boxes, n.loose).total}${u} にしました`); route();
  });
}
function cartLines(sid) {
  return cartFor(sid).map((c) => ({ ...c, product: S.byId.get(c.productId) }));
}
function metaFor(sid) { return (S.cartMeta[sid] = S.cartMeta[sid] || {}); }
function orderText(sid, orderNo) {
  const m = metaFor(sid);
  return buildOrderText(cartLines(sid), {
    greeting: S.settings.greeting, closing: S.settings.closing, deliveryDate: m.deliveryDate, place: m.place, site: m.site, note: m.note,
    orderNo, includeOrderNo: S.settings.includeOrderNo, supplierName: S.settings.includeSupplierName ? supName(sid) : '',
  });
}
function viewCart() {
  const sid = S.ui.supplier;
  const lines = cartLines(sid);
  const m = metaFor(sid);
  const supChips = S.suppliers.length > 1 ? `<div class="chips">${S.suppliers.map((s) => `<button class="chip" data-action="cart-sup" data-v="${esc(s.id)}" aria-pressed="${s.id === sid}">${esc(s.name)} (${cartFor(s.id).length})</button>`).join('')}</div>` : '';
  if (!lines.length) {
    return `<h2 class="page-title">発注リスト</h2>${supChips}<div class="empty">発注リストは空です。<a class="btn primary" href="#home">商品を選ぶ</a></div>`;
  }
  const today = new Date();
  const dstr = (n) => { const d = new Date(today); d.setDate(d.getDate() + n); return `${d.getMonth() + 1}/${d.getDate()}`; };
  let preview = '';
  try { preview = orderText(sid, m.pendingOrderNo || nextOrderNo(S.history)); } catch (e) { preview = e.message; }
  return `<h2 class="page-title">発注リスト <span class="muted">発注先：${esc(supName(sid))}</span></h2>${supChips}
  <div class="box">${lines.map((l) => {
    const p = l.product; const q = calcTotal(p, l.boxes, l.loose); const u = esc(unitOf(p));
    return `<div class="citem"><button class="tap" style="border:0;background:none;padding:0" data-action="edit-qty" data-id="${esc(p.id)}">${imgHtml(p)}</button>
      <div><div class="model">${esc(p.model)}</div><div class="nm">${esc(p.name)}</div><div class="muted">${isPieceOrder(p) ? `1${u}から発注` : `箱入数：${p.boxQty ? `${p.boxQty}${u}` : '<span class="tag-warn">要確認</span>'}`}</div></div>
      <div class="qrow">
        ${canOrderBox(p) ? `<div class="mini-step"><button data-action="cq" data-id="${esc(p.id)}" data-f="boxes" data-d="-1" aria-label="箱を減らす">－</button><button class="mini-val" data-action="cq-pick" data-id="${esc(p.id)}" data-f="boxes" aria-label="箱数を選ぶ">${q.boxes}箱 ▾</button><button data-action="cq" data-id="${esc(p.id)}" data-f="boxes" data-d="1" aria-label="箱を増やす">＋</button></div>` : ''}
        ${canOrderLoose(p) ? `<div class="mini-step"><button data-action="cq" data-id="${esc(p.id)}" data-f="loose" data-d="-1" aria-label="バラを減らす">－</button><button class="mini-val" data-action="cq-pick" data-id="${esc(p.id)}" data-f="loose" aria-label="数量を選ぶ">${isPieceOrder(p) ? q.loose + u : 'バラ' + q.loose} ▾</button><button data-action="cq" data-id="${esc(p.id)}" data-f="loose" data-d="1" aria-label="バラを増やす">＋</button></div>` : ''}
        <span class="total">計 ${q.total}${u}</span>
        <button class="del" data-action="cart-del" data-id="${esc(p.id)}">削除</button>
      </div></div>`;
  }).join('')}
  <a class="btn small" href="#home" style="margin-top:8px">＋ 商品を追加</a></div>

  <details class="box" ${m.deliveryDate || m.place || m.site || m.note ? 'open' : ''}><summary>希望納期・納品場所・現場名・備考（任意）</summary>
    <div class="field"><span class="lbl">希望納期</span><div class="chips">${['本日', '明日', '明後日'].map((t, i) => `<button class="chip sm" data-action="meta-set" data-f="deliveryDate" data-v="${esc(`${dstr(i)}（${t}）`)}" aria-pressed="${m.deliveryDate === `${dstr(i)}（${t}）`}">${t} ${dstr(i)}</button>`).join('')}<button class="chip sm" data-action="meta-set" data-f="deliveryDate" data-v="急ぎ" aria-pressed="${m.deliveryDate === '急ぎ'}">急ぎ</button></div>
      <input type="date" data-meta="deliveryDateRaw" aria-label="日付を選ぶ" style="margin-top:8px"></div>
    <div class="field"><label for="m-place">納品場所</label><input id="m-place" data-meta="place" value="${esc(m.place || '')}" placeholder="例：倉庫、現場直送">
      ${S.recentPlaces.length ? `<div class="chips">${S.recentPlaces.map((v) => `<button class="chip sm" data-action="meta-set" data-f="place" data-v="${esc(v)}">${esc(v)}</button>`).join('')}</div>` : ''}</div>
    <div class="field"><label for="m-site">現場名</label><input id="m-site" data-meta="site" value="${esc(m.site || '')}" placeholder="例：〇〇様邸">
      ${S.recentSites.length ? `<div class="chips">${S.recentSites.map((v) => `<button class="chip sm" data-action="meta-set" data-f="site" data-v="${esc(v)}">${esc(v)}</button>`).join('')}</div>` : ''}</div>
    <div class="field"><label for="m-note">備考</label><textarea id="m-note" data-meta="note" placeholder="例：午前中着希望">${esc(m.note || '')}</textarea></div>
    ${m.deliveryDate || m.place || m.site || m.note ? '<button class="btn small" data-action="meta-clear">入力をクリア</button>' : ''}
  </details>

  <div class="box"><h3>送信内容プレビュー</h3><pre class="preview" id="preview">${esc(preview)}</pre></div>
  ${m.pendingHistoryId ? `<div class="warnbox">この発注リストは履歴「${esc((S.history.find((h) => h.id === m.pendingHistoryId) || {}).orderNo || '')}」として保存済みです。送信・保存すると同じ履歴が更新されます。</div>` : ''}
  ${serverWarn()}
  <div class="field"><label for="ordererName">発注者名（電材屋に表示されます）</label><input id="ordererName" data-setting-text="ordererName" value="${esc(S.settings.ordererName)}" placeholder="例：山田電気 山田"></div>
  <div class="stack">
    <button class="btn primary" data-action="send-order" ${S.me && !S.me.error ? '' : 'disabled'}>電材屋へ発注する</button>
    <button class="btn" data-action="save-draft">発注リストを保存（まだ送らない）</button>
    <button class="btn danger small" data-action="cart-clear" style="width:100%">この発注先のリストを空にする</button>
  </div>`;
}
/** 受注サーバーにつながらないときの案内 */
function serverWarn() {
  if (!S.me) return '<div class="warnbox">受注サーバーに接続しています…</div>';
  if (S.me.error) return `<div class="warnbox">${esc(S.me.error)} <button class="btn small" data-action="retry-me">再接続</button></div>`;
  return '';
}
function upsertHistory(sid, status) {
  const m = metaFor(sid);
  let h = m.pendingHistoryId && S.history.find((x) => x.id === m.pendingHistoryId && (x.status === 'draft' || x.status === 'shared'));
  const orderNo = h ? h.orderNo : nextOrderNo(S.history);
  const text = orderText(sid, orderNo);
  const items = cartLines(sid).map((l) => {
    const q = calcTotal(l.product, l.boxes, l.loose);
    return { productId: l.product.id, model: l.product.model, name: l.product.name, maker: l.product.maker, boxQty: l.product.boxQty, unit: unitOf(l.product), boxes: q.boxes, loose: q.loose, total: q.total, received: 0 };
  });
  const now = Date.now();
  if (!h) {
    h = { id: 'h' + now.toString(36) + Math.random().toString(36).slice(2, 6), orderNo, createdAt: now, supplierId: sid, supplierName: supName(sid), statusLog: [] };
    S.history.unshift(h);
  }
  Object.assign(h, { updatedAt: now, items, text, status, deliveryDate: m.deliveryDate || '', place: m.place || '', site: m.site || '', note: m.note || '', supplierName: supName(sid) });
  h.statusLog.push({ status, at: now });
  m.pendingHistoryId = h.id; m.pendingOrderNo = orderNo;
  rememberRecent(m);
  save('history'); save('cartMeta');
  return h;
}
function rememberRecent(m) {
  const push = (key, v) => { if (!v) return; S[key] = [v, ...S[key].filter((x) => x !== v)].slice(0, 6); save(key); };
  push('recentPlaces', m.place); push('recentSites', m.site);
}
async function copyText(text) {
  try { await navigator.clipboard.writeText(text); return true; } catch {
    const ta = document.createElement('textarea'); ta.value = text; ta.setAttribute('readonly', ''); ta.style.position = 'fixed'; ta.style.opacity = '0';
    document.body.appendChild(ta); ta.select(); ta.setSelectionRange(0, text.length);
    let ok = false; try { ok = document.execCommand('copy'); } catch { ok = false; }
    ta.remove(); return ok;
  }
}
function sendOrderSheet(sid) {
  const lines = cartLines(sid);
  const m = metaFor(sid);
  openSheet(`<h3 style="margin:4px 0 8px">電材屋へ発注しますか？</h3>
    <p class="muted">${lines.length}品目${m.site ? `／現場：${esc(m.site)}` : ''}${m.deliveryDate ? `／納期：${esc(m.deliveryDate)}` : ''}<br>送信すると電材屋のアプリに届き、通知が出ます。</p>
    <div class="stack"><button class="btn primary" data-sa="send">発注する</button><button class="btn" data-action="close-sheet">やめる</button></div>`, async (act, el) => {
    if (act !== 'send') return;
    el.disabled = true; el.textContent = '送信中…';
    let h;
    try { h = upsertHistory(sid, 'draft'); } catch (err) { toast(err.message); closeSheet(); return; }
    try {
      const { order } = await api('orders', { method: 'POST', body: {
        clientId: h.id, orderNo: h.orderNo, ordererName: S.settings.ordererName, supplierName: h.supplierName, items: h.items,
        deliveryDate: h.deliveryDate, place: h.place, site: h.site, note: h.note, text: h.text,
      } });
      h.serverId = order.id; h.serverStatus = order.status;
      markOrdered(h.id);
      toast(`${h.orderNo} を電材屋へ発注しました`);
    } catch (err) {
      closeSheet(); route();
      toast(`送信できませんでした：${err.message}（発注リストは残っています）`);
    }
  });
}
function markOrdered(hid) {
  const h = S.history.find((x) => x.id === hid); if (!h) return;
  h.status = 'ordered'; h.orderedAt = Date.now(); h.statusLog.push({ status: 'ordered', at: h.orderedAt });
  // 送信済みになった発注先のリストを空にする
  if (S.cartMeta[h.supplierId] && S.cartMeta[h.supplierId].pendingHistoryId === hid) {
    S.cart = S.cart.filter((c) => c.supplierId !== h.supplierId);
    S.cartMeta[h.supplierId] = {};
    save('cart'); save('cartMeta');
  }
  save('history'); closeSheet();
  route();
}

/* ================= 発注履歴 ================= */
function viewHistory() {
  if (!S.history.length) return '<h2 class="page-title">発注履歴</h2><div class="empty">発注履歴はまだありません。</div>';
  const f = S.ui.hfilter || 'all';
  const list = S.history.filter((h) => f === 'all' || h.status === f);
  return `<h2 class="page-title">発注履歴</h2>
  <div class="chips"><button class="chip sm" data-action="hfilter" data-v="all" aria-pressed="${f === 'all'}">すべて</button>${STATUSES.map((s) => `<button class="chip sm" data-action="hfilter" data-v="${s.key}" aria-pressed="${f === s.key}">${s.label}</button>`).join('')}</div><div style="height:8px"></div>
  ${list.map((h) => `<button class="hitem" data-action="goto" data-v="#history/${esc(h.id)}">
    <div class="h1"><span>${esc(fmtDate(h.createdAt))}</span><span class="st st-${h.status}">${esc(statusLabel(h.status))}</span></div>
    <div class="h2">No.${esc(h.orderNo)} ／ ${esc(h.supplierName)} ／ ${h.items.length}品目</div>
    <div class="h2 model" style="font-weight:600">${esc(h.items.slice(0, 3).map((i) => i.model).join('・'))}${h.items.length > 3 ? ' 他' : ''}</div>
  </button>`).join('') || '<div class="empty">該当する履歴はありません</div>'}`;
}
function viewHistoryDetail(id) {
  const h = S.history.find((x) => x.id === id);
  if (!h) return '<div class="empty">履歴が見つかりません</div>';
  const canReceive = OPEN_STATUSES.includes(h.status);
  return `<h2 class="page-title"><button class="back" data-action="goto" data-v="#history" aria-label="戻る">‹</button>発注 No.${esc(h.orderNo)}</h2>
  <div class="box"><table class="kv">
    <tr><th>発注日</th><td>${esc(fmtDate(h.createdAt))}</td></tr>
    <tr><th>発注番号</th><td>${esc(h.orderNo)}</td></tr>
    <tr><th>発注先</th><td>${esc(h.supplierName)}</td></tr>
    <tr><th>ステータス</th><td><span class="st st-${h.status}">${esc(statusLabel(h.status))}</span></td></tr>
    ${h.orderedAt ? `<tr><th>${h.serverId ? '送信日時' : '送信確認'}</th><td>${esc(fmtDate(h.orderedAt))}</td></tr>` : ''}
    ${h.supplierNote ? `<tr><th>電材屋から</th><td><b>${esc(h.supplierNote)}</b></td></tr>` : ''}
    ${h.deliveryDate ? `<tr><th>希望納期</th><td>${esc(h.deliveryDate)}</td></tr>` : ''}
    ${h.place ? `<tr><th>納品場所</th><td>${esc(h.place)}</td></tr>` : ''}
    ${h.site ? `<tr><th>現場名</th><td>${esc(h.site)}</td></tr>` : ''}
    ${h.note ? `<tr><th>備考</th><td>${esc(h.note)}</td></tr>` : ''}
  </table></div>
  <div class="box"><h3>発注商品</h3>${h.items.map((it) => `<div class="list-row"><div class="grow"><div class="model">${esc(it.model)}</div><div class="muted">${esc(it.name)}</div>
      <div>${it.boxes ? `${it.boxQty}${esc(it.unit)}入り×${it.boxes}箱 ` : ''}${it.loose ? `バラ${it.loose}${esc(it.unit)} ` : ''}<b>計${it.total}${esc(it.unit)}</b>${it.received ? ` <span class="tag-ok">入荷${it.received}</span>` : ''}</div></div>
      <button class="btn small" data-action="reorder-one" data-h="${esc(h.id)}" data-id="${esc(it.productId)}">再発注</button></div>`).join('')}</div>
  <div class="stack" style="margin-bottom:12px">
    <button class="btn primary" data-action="reorder" data-v="${esc(h.id)}">同じ内容で再発注（リストに追加）</button>
    ${h.serverId && h.status === 'ordered' ? `<button class="btn danger" data-action="cancel-order" data-v="${esc(h.id)}">この発注を取り消す（電材屋が受け付ける前のみ）</button>` : ''}
    ${h.status === 'draft' || h.status === 'shared' ? `<button class="btn" data-action="resume" data-v="${esc(h.id)}">この内容を発注リストに戻して編集</button>` : ''}
    ${canReceive ? `<button class="btn" data-action="receive" data-v="${esc(h.id)}">入荷を記録する</button>` : ''}
  </div>
  ${h.serverId ? `<div class="box"><h3>入荷</h3><div class="status-grid">${['partial', 'received'].map((k) => `<button class="chip" data-action="set-status" data-h="${esc(h.id)}" data-v="${k}" aria-pressed="${h.status === k}">${statusLabel(k)}</button>`).join('')}</div>
    <p class="muted">受付済み・出荷済みは電材屋の操作で自動的に変わります。</p></div>`
    : `<div class="box"><h3>ステータスを変更</h3><div class="status-grid">${STATUSES.filter((s) => !['accepted', 'shipped'].includes(s.key)).map((s) => `<button class="chip" data-action="set-status" data-h="${esc(h.id)}" data-v="${s.key}" aria-pressed="${h.status === s.key}">${s.label}</button>`).join('')}</div>
    <p class="muted">下書きを送るときは「この内容を発注リストに戻して編集」→「電材屋へ発注する」を使ってください。</p></div>`}
  <div class="box"><h3>発注文章</h3><pre class="preview">${esc(h.text)}</pre><div style="height:8px"></div><button class="btn small" data-action="copy-hist" data-v="${esc(h.id)}" style="width:100%">文章をコピー</button></div>
  <button class="btn danger small" data-action="hist-del" data-v="${esc(h.id)}" style="width:100%">この履歴を削除</button>`;
}
function receiveSheet(h) {
  const rec = Object.fromEntries(h.items.map((it) => [it.productId, Math.max(0, it.total - (it.received || 0))]));
  const render = () => openSheet(`<h3 style="margin:4px 0">入荷を記録 No.${esc(h.orderNo)}</h3><p class="muted">今回入荷した数量を入れてください（初期値は残り全数）。在庫数が登録済みの商品は在庫に加算されます。</p>
    ${h.items.map((it) => `<div class="stepper"><div class="lbl"><span class="model">${esc(it.model)}</span><small>発注${it.total}・入荷済${it.received || 0}・残${Math.max(0, it.total - (it.received || 0))}${esc(it.unit)}</small></div>
      <div class="ctl"><button data-sa="dec" data-id="${esc(it.productId)}">－</button><input type="number" inputmode="numeric" data-rid="${esc(it.productId)}" value="${rec[it.productId]}"><button class="plus" data-sa="inc" data-id="${esc(it.productId)}">＋</button></div></div>`).join('')}
    <div class="stack" style="margin-top:12px"><button class="btn primary" data-sa="save">記録する</button><button class="btn" data-action="close-sheet">閉じる</button></div>`, handler);
  const handler = (act, el) => {
    if (act === 'inc') rec[el.dataset.id]++;
    if (act === 'dec') rec[el.dataset.id] = Math.max(0, rec[el.dataset.id] - 1);
    if (act === 'input') { document.querySelectorAll('[data-rid]').forEach((i) => { rec[i.dataset.rid] = Math.max(0, parseInt(i.value, 10) || 0); }); return; }
    if (act === 'save') {
      const now = Date.now();
      for (const it of h.items) {
        const n = rec[it.productId] || 0; if (!n) continue;
        it.received = (it.received || 0) + n;
        addMovement({ productId: it.productId, type: 'in', qty: n, at: now, ref: h.orderNo, note: '入荷' });
      }
      const all = h.items.every((it) => (it.received || 0) >= it.total);
      const any = h.items.some((it) => (it.received || 0) > 0);
      h.status = all ? 'received' : any ? 'partial' : h.status;
      h.statusLog.push({ status: h.status, at: now });
      save('history'); closeSheet(); toast(all ? '入荷済みにしました' : '一部入荷として記録しました'); route();
      return;
    }
    render();
  };
  render();
}

/* ================= 受注サーバー ================= */
async function loadMe() {
  try { S.me = await api('me'); } catch (err) { S.me = { error: err.message, kind: err.kind }; }
  applyRole();
}
function applyServerOrder(h, o) {
  const next = mergeServerStatus(h.status, o.status);
  if (next !== h.status) { h.status = next; h.statusLog.push({ status: next, at: o.updatedAt, by: 'server' }); }
  h.serverStatus = o.status; h.supplierNote = o.supplierNote || '';
}
/** 発注側: 電材屋の受付・出荷状況を発注履歴に反映 */
async function syncHistory() {
  if (!S.me || S.me.error || isSupplier() || !S.history.some((h) => h.serverId)) return false;
  let changed = false;
  try {
    const { orders } = await api('orders');
    for (const o of orders) {
      const h = S.history.find((x) => x.serverId === o.id); if (!h) continue;
      const before = `${h.status}|${h.supplierNote || ''}`;
      applyServerOrder(h, o);
      if (before !== `${h.status}|${h.supplierNote || ''}`) changed = true;
    }
    if (changed) await save('history');
  } catch { /* 通信できないときは次回 */ }
  return changed;
}
/** 受注側: 受注一覧を取得 */
async function loadOrders() {
  try { const { orders } = await api('orders'); S.orders = orders; S.ordersLoadedAt = Date.now(); S.ordersError = ''; } catch (err) { S.ordersError = err.message; }
}
let refreshing = false;
async function refreshServer() {
  if (refreshing) return; refreshing = true;
  try {
    if (!S.me || S.me.error) await loadMe();
    const r = location.hash.slice(1).split('/')[0];
    if (isSupplier()) {
      const before = JSON.stringify(S.orders.map((o) => [o.id, o.updatedAt]));
      await loadOrders();
      if (r === 'orders' && before !== JSON.stringify(S.orders.map((o) => [o.id, o.updatedAt])) && $('#sheet').hidden) route(); else updateBadges();
    } else if (await syncHistory()) { if (r === 'history') route(); }
  } finally { refreshing = false; }
}
const ORDER_ST = { new: '受付待ち', accepted: '受付済み', shipped: '出荷済み', cancelled: 'キャンセル' };
const ORDER_CLS = { new: 'shared', accepted: 'ordered', shipped: 'received', cancelled: 'cancelled' };
function viewOrders() {
  if (!isSupplier()) return '<div class="empty">受注側のアカウントで開いてください</div>';
  const f = S.ui.ofilter || 'open';
  const list = S.orders.filter((o) => f === 'all' || (f === 'open' ? o.status === 'new' || o.status === 'accepted' : o.status === f));
  const cnt = (k) => S.orders.filter((o) => o.status === k).length;
  return `<h2 class="page-title">受注一覧</h2>
  ${S.ordersError ? `<div class="warnbox">${esc(S.ordersError)}</div>` : ''}
  <div class="chips">${[['open', `未出荷（${cnt('new') + cnt('accepted')}）`], ['new', `受付待ち（${cnt('new')}）`], ['accepted', '受付済み'], ['shipped', '出荷済み'], ['cancelled', 'キャンセル'], ['all', 'すべて']]
    .map(([k, l]) => `<button class="chip sm" data-action="ofilter" data-v="${k}" aria-pressed="${f === k}">${l}</button>`).join('')}</div><div style="height:8px"></div>
  ${list.map((o) => `<button class="hitem ${o.status === 'new' ? 'is-new' : ''}" data-action="goto" data-v="#orders/${esc(o.id)}">
    <div class="h1"><span>${esc(fmtDate(o.createdAt))}</span><span class="st st-${ORDER_CLS[o.status]}">${ORDER_ST[o.status] || esc(o.status)}</span></div>
    <div class="h2"><b>${esc(o.ordererName || o.orderer)}</b> ／ No.${esc(o.orderNo)} ／ ${o.items.length}品目</div>
    ${o.site || o.deliveryDate ? `<div class="h2">${o.site ? `現場：${esc(o.site)}　` : ''}${o.deliveryDate ? `納期：${esc(o.deliveryDate)}` : ''}</div>` : ''}
    <div class="h2 model" style="font-weight:600">${esc(o.items.slice(0, 3).map((i) => i.model).join('・'))}${o.items.length > 3 ? ' 他' : ''}</div>
  </button>`).join('') || `<div class="empty">${S.ordersLoadedAt ? '該当する発注はありません' : '読み込み中…'}</div>`}
  <p class="muted">${S.ordersLoadedAt ? `最終更新 ${esc(fmtDate(S.ordersLoadedAt))}（開いている間は1分ごとに更新）` : ''}</p>`;
}
function viewOrderDetail(id) {
  const o = S.orders.find((x) => x.id === id);
  if (!o) return `<h2 class="page-title"><button class="back" data-action="goto" data-v="#orders" aria-label="戻る">‹</button>発注</h2><div class="empty">${S.ordersLoadedAt ? '発注が見つかりません' : '読み込み中…'}</div>`;
  const btn = (st, label, cls = '') => `<button class="btn ${cls}" data-action="order-status" data-v="${esc(o.id)}" data-s="${st}">${label}</button>`;
  return `<h2 class="page-title"><button class="back" data-action="goto" data-v="#orders" aria-label="戻る">‹</button>発注 No.${esc(o.orderNo)}</h2>
  <div class="box"><table class="kv">
    <tr><th>状態</th><td><span class="st st-${ORDER_CLS[o.status]}">${ORDER_ST[o.status] || esc(o.status)}</span></td></tr>
    <tr><th>発注者</th><td><b>${esc(o.ordererName || '')}</b><br><small class="muted">${esc(o.orderer)}</small></td></tr>
    <tr><th>発注日時</th><td>${esc(fmtDate(o.createdAt))}</td></tr>
    ${o.supplierName ? `<tr><th>宛先</th><td>${esc(o.supplierName)}</td></tr>` : ''}
    ${o.deliveryDate ? `<tr><th>希望納期</th><td><b>${esc(o.deliveryDate)}</b></td></tr>` : ''}
    ${o.place ? `<tr><th>納品場所</th><td>${esc(o.place)}</td></tr>` : ''}
    ${o.site ? `<tr><th>現場名</th><td>${esc(o.site)}</td></tr>` : ''}
    ${o.note ? `<tr><th>備考</th><td>${esc(o.note)}</td></tr>` : ''}
  </table></div>
  <div class="box"><h3>商品（${o.items.length}品目）</h3>${o.items.map((it) => { const p = S.byId.get(it.productId); return `<div class="list-row">${p ? `<div style="width:64px;flex:none">${imgHtml(p)}</div>` : ''}<div class="grow"><div class="model">${esc(it.model)}</div><div class="muted">${esc(it.maker ? `${it.maker}　` : '')}${esc(it.name)}</div>
      <div>${it.boxes ? `${it.boxQty}${esc(it.unit)}入り×${it.boxes}箱 ` : ''}${it.loose && it.boxes ? `バラ${it.loose}${esc(it.unit)} ` : ''}<b class="total">計${it.total}${esc(it.unit)}</b></div></div></div>`; }).join('')}</div>
  <div class="stack" style="margin-bottom:12px">
    ${o.status === 'new' ? btn('accepted', 'この発注を受け付ける', 'primary') : ''}
    ${o.status === 'accepted' ? btn('shipped', '出荷済みにする', 'primary') : ''}
  </div>
  <div class="box"><h3>発注者へのメッセージ（任意）</h3><textarea id="supNote" placeholder="例：WTF7007は明後日入荷です">${esc(o.supplierNote || '')}</textarea>
    <div style="height:8px"></div><button class="btn small" data-action="order-msg" data-v="${esc(o.id)}" style="width:100%">メッセージだけ送る</button>
    <p class="muted">受付・出荷・キャンセルのときも、ここに書いた内容が一緒に届きます。</p></div>
  <div class="box"><h3>発注文章</h3><pre class="preview">${esc(o.text || '')}</pre><div style="height:8px"></div><button class="btn small" data-action="copy-order-text" data-v="${esc(o.id)}" style="width:100%">文章をコピー</button></div>
  ${o.status === 'new' || o.status === 'accepted' ? btn('cancelled', 'この発注をキャンセルする（受けられない）', 'danger small') : ''}
  <div class="box" style="margin-top:12px"><h3>履歴</h3>${(o.log || []).map((l) => `<div class="muted">${esc(fmtDate(l.at))}　${ORDER_ST[l.status] || esc(l.status)}${l.note ? `　「${esc(l.note)}」` : ''}</div>`).join('')}</div>`;
}
async function setOrderStatus(id, status) {
  const o = S.orders.find((x) => x.id === id); if (!o) return;
  const note = ($('#supNote') || {}).value ?? '';
  const st = status || o.status;
  if (st === 'cancelled' && !confirm(`発注 ${o.orderNo}（${o.ordererName || o.orderer}）をキャンセルします。発注者に通知されます。よろしいですか？`)) return;
  if (!status && !note.trim()) { toast('メッセージを入力してください'); return; }
  try {
    const { order } = await api(`orders/${id}/status`, { method: 'POST', body: { status: st, note } });
    S.orders = S.orders.map((x) => (x.id === id ? order : x));
    toast(status ? `「${ORDER_ST[st]}」にしました。発注者に通知しました` : 'メッセージを送りました');
  } catch (err) { toast(err.message); await loadOrders(); }
  route();
}

/* ================= 在庫 ================= */
function addMovement(mv) {
  S.movements.unshift({ id: 'm' + Date.now().toString(36) + Math.random().toString(36).slice(2, 5), ...mv });
  S.inventory = applyMovement(S.inventory, mv);
  save('movements'); save('inventory');
}
function viewInventory() {
  const onlyShort = S.ui.invShort;
  const rows = S.products.map((p) => {
    const inv = S.inventory[p.id] || { stock: null, minStock: null };
    const pend = pendingQty(S.history, p.id);
    const rec = recommendedQty(p, inv, pend);
    const short = inv.stock !== null && inv.minStock !== null && inv.stock + pend < inv.minStock;
    return { p, inv, pend, rec, short };
  }).filter((r) => !onlyShort || r.short);
  return `<h2 class="page-title"><button class="back" data-action="goto" data-v="#settings" aria-label="戻る">‹</button>在庫管理（β）</h2>
  <div class="okbox">発注しただけでは在庫は増えません。入荷を記録した時点で加算されます。初期在庫が未登録の商品は「未登録」と表示し、0個とはみなしません。</div>
  <div class="chips"><button class="chip sm" data-action="inv-short" aria-pressed="${!onlyShort}" data-v="0">すべて</button><button class="chip sm" data-action="inv-short" data-v="1" aria-pressed="${!!onlyShort}">在庫不足のみ</button></div>
  <div class="box">${rows.map(({ p, inv, pend, rec, short }) => `<div class="list-row"><div class="grow"><div class="model">${esc(p.model)} ${short ? '<span class="tag-warn">不足</span>' : ''}</div><div class="muted">${esc(p.name)}</div>
    <div style="font-size:14px">在庫：<b>${inv.stock === null || inv.stock === undefined ? '未登録' : inv.stock + esc(unitOf(p))}</b> ／ 最低：${inv.minStock ?? '—'} ／ 発注残：${pend}${rec ? ` ／ <b style="color:var(--green-d)">推奨発注 ${rec}${esc(unitOf(p))}</b>` : ''}</div></div>
    <button class="btn small" data-action="inv-edit" data-id="${esc(p.id)}">操作</button></div>`).join('') || '<div class="empty">在庫不足の商品はありません</div>'}</div>
  <div class="box"><h3>入出庫履歴（直近50件）</h3>${S.movements.slice(0, 50).map((m) => { const p = S.byId.get(m.productId); return `<div class="list-row"><div class="grow"><span class="model">${esc(p ? p.model : m.productId)}</span> ${esc({ init: '初期在庫', in: '入庫', out: '使用', adjust: '棚卸' }[m.type])} ${m.qty}<div class="muted">${esc(fmtDate(m.at))} ${esc(m.ref || '')} ${esc(m.note || '')}</div></div></div>`; }).join('') || '<p class="muted">まだありません</p>'}</div>`;
}
function invSheet(id) {
  const p = S.byId.get(id); const inv = S.inventory[id] || { stock: null, minStock: null };
  let mode = inv.stock === null || inv.stock === undefined ? 'init' : 'out'; let qty = mode === 'init' ? 0 : 1; let minS = inv.minStock ?? 0;
  const render = () => openSheet(`<div class="sheet-head">${imgHtml(p)}<div><div class="model">${esc(p.model)}</div><div>${esc(p.name)}</div><div>現在庫：<b>${inv.stock === null || inv.stock === undefined ? '未登録' : inv.stock}</b></div></div></div>
    <div class="chips">${[['init', '初期在庫登録'], ['out', '使用（出庫）'], ['in', '手動入庫'], ['adjust', '棚卸（実数）']].map(([k, l]) => `<button class="chip sm" data-sa="mode" data-v="${k}" aria-pressed="${mode === k}">${l}</button>`).join('')}</div>
    ${(mode !== 'init' && (inv.stock === null || inv.stock === undefined)) ? '<div class="warnbox">先に「初期在庫登録」をしてください（未登録の在庫は加減算しません）。</div>' : ''}
    <div class="stepper"><div class="lbl">数量（${esc(unitOf(p))}）</div><div class="ctl"><button data-sa="q-">－</button><input type="number" inputmode="numeric" id="invQ" value="${qty}"><button class="plus" data-sa="q+">＋</button></div></div>
    <div class="stepper"><div class="lbl">最低在庫数</div><div class="ctl"><button data-sa="m-">－</button><input type="number" inputmode="numeric" id="invM" value="${minS}"><button class="plus" data-sa="m+">＋</button></div></div>
    <div class="stack" style="margin-top:10px"><button class="btn primary" data-sa="save">保存</button><button class="btn" data-action="close-sheet">閉じる</button></div>`, handler);
  const handler = (act, el) => {
    if (act === 'input') { qty = Math.max(0, parseInt($('#invQ').value, 10) || 0); minS = Math.max(0, parseInt($('#invM').value, 10) || 0); return; }
    if (act === 'mode') { mode = el.dataset.v; }
    if (act === 'q+') qty++; if (act === 'q-') qty = Math.max(0, qty - 1);
    if (act === 'm+') minS++; if (act === 'm-') minS = Math.max(0, minS - 1);
    if (act === 'save') {
      if (mode === 'init' || inv.stock !== null && inv.stock !== undefined) {
        if (mode === 'init' || qty > 0 || mode === 'adjust') addMovement({ productId: id, type: mode, qty, at: Date.now(), note: '' });
      }
      S.inventory[id] = { ...(S.inventory[id] || { stock: null }), minStock: minS };
      save('inventory'); closeSheet(); toast('保存しました'); route(); return;
    }
    render();
  };
  render();
}

/* ================= 設定 ================= */
function viewSettings(a, b) {
  if (a === 'suppliers') return viewSuppliers();
  if (a === 'message') return viewMessage();
  if (a === 'products') return viewProducts();
  if (a === 'add' || a === 'edit') return viewProductForm(a === 'edit' ? b : null);
  if (a === 'backup') return viewBackup();
  if (a === 'inventory') return viewInventory();
  if (a === 'about') return viewAbout();
  const days = S.settings.lastBackupAt ? Math.floor((Date.now() - S.settings.lastBackupAt) / 864e5) : null;
  return `<h2 class="page-title">設定</h2>
  ${days === null || days > 14 ? `<div class="warnbox">${days === null ? 'まだバックアップがありません。' : `最後のバックアップから${days}日経っています。`}<a href="#settings/backup">バックアップする</a></div>` : ''}
  <div class="box menu">
    <a href="#settings/add">＋ 商品を追加（写真・OCR・JAN）</a>
    <a href="#settings/products">商品マスター管理（${S.products.length}件）</a>
    <a href="#settings/suppliers">発注先の管理（${S.suppliers.length}件）</a>
    <a href="#settings/message">発注文章の設定</a>
    <a href="#settings/inventory">在庫管理（β）</a>
    <a href="#settings/backup">バックアップ・復元</a>
    <a href="#settings/about">使い方・アプリ情報</a>
  </div>
  ${viewAccountBox()}
  <div class="box"><h3>商品画像</h3>
    <label class="toggle"><span>メーカー公式画像を表示<br><small class="muted">各メーカー公式サイトの画像を端末が直接読み込みます（通信が必要）。オーデリックの画像は公式画像を縮小してアプリに同梱しています。</small></span><input type="checkbox" data-setting="showOfficialImages" ${S.settings.showOfficialImages ? 'checked' : ''}></label>
    <p class="muted">公式画像がない商品・OFFの場合はカテゴリー図を表示します。各商品は「商品マスター管理」から自分で撮った写真を登録できます（登録写真が最優先）。</p></div>`;
}
function viewAccountBox() {
  const me = S.me;
  if (!me) return '<div class="box"><h3>アカウント・通知</h3><p class="muted">受注サーバーに接続しています…</p></div>';
  if (me.error) return `<div class="box"><h3>アカウント・通知</h3><p class="muted">${esc(me.error)}</p><button class="btn small" data-action="retry-me">再接続</button></div>`;
  const sup = isSupplier();
  let note = '';
  if (!pushSupported()) note = isIOS() && !isStandalone() ? 'iPhoneでは、Safariで「ホーム画面に追加」したアプリから開くと通知を受け取れます（iOS 16.4以降）。' : 'この端末・ブラウザは通知に対応していません。';
  return `<div class="box"><h3>アカウント・通知</h3>
    <table class="kv"><tr><th>ログイン</th><td>${esc(me.email)}</td></tr><tr><th>種類</th><td>${sup ? '<b>受注側（電材屋）</b>' : '発注側'}</td></tr></table>
    ${sup ? '' : `<div class="field"><label for="ordererName2">発注者名（電材屋に表示されます）</label><input id="ordererName2" data-setting-text="ordererName" value="${esc(S.settings.ordererName)}" placeholder="例：山田電気 山田"></div>`}
    <p class="muted">${sup ? '新しい発注が届いたときに' : '電材屋が発注を受け付けた・出荷したときに'}この端末へ通知します。</p>
    ${note ? `<p class="muted">${note}</p>` : `<div id="pushBox"><p class="muted">確認中…</p></div>`}</div>`;
}
async function renderPushBox() {
  const box = $('#pushBox'); if (!box || !S.me || S.me.error) return;
  const st = await pushState(S.me.vapidPublicKey).catch(() => 'off');
  if (!$('#pushBox')) return;
  box.innerHTML = st === 'on'
    ? '<p><span class="tag-ok">この端末で通知を受け取ります</span></p><div class="btn-row"><button class="btn small" data-action="push-test">テスト通知</button><button class="btn small" data-action="push-off">通知を止める</button></div>'
    : st === 'denied' ? '<p class="muted">通知がブロックされています。端末の設定でこのアプリの通知を許可してください。</p>'
      : '<button class="btn primary" data-action="push-on">この端末で通知を受け取る</button>';
}
function viewSuppliers() {
  return `<h2 class="page-title"><button class="back" data-action="goto" data-v="#settings" aria-label="戻る">‹</button>発注先の管理</h2>
  <div class="box">${S.suppliers.map((s) => `<div class="list-row"><div class="grow"><b>${esc(s.name)}</b>${s.id === S.ui.supplier ? ' <span class="tag-ok">選択中</span>' : ''}<div class="muted">発注リスト ${cartFor(s.id).length}品目</div></div>
    ${s.id !== S.ui.supplier ? `<button class="btn small" data-action="sup-use" data-v="${esc(s.id)}">選択</button>` : ''}
    <button class="btn small" data-action="sup-rename" data-v="${esc(s.id)}">名前</button>
    ${S.suppliers.length > 1 ? `<button class="del" data-action="sup-del" data-v="${esc(s.id)}">削除</button>` : ''}</div>`).join('')}</div>
  <div class="field"><label for="newSup">発注先を追加</label><input id="newSup" placeholder="例：〇〇電材 本店"></div>
  <button class="btn primary" data-action="sup-add">追加する</button>
  <p class="muted">発注リストは発注先ごとに分けて保存されます。発注は受注側のアプリ（電材屋）に届き、発注先名も一緒に表示されます。</p>`;
}
function viewMessage() {
  return `<h2 class="page-title"><button class="back" data-action="goto" data-v="#settings" aria-label="戻る">‹</button>発注文章の設定</h2>
  <div class="field"><label for="greet">書き出し</label><textarea id="greet" data-setting-text="greeting">${esc(S.settings.greeting)}</textarea></div>
  <div class="field"><label for="close">結び</label><textarea id="close" data-setting-text="closing">${esc(S.settings.closing)}</textarea></div>
  <div class="box">
    <label class="toggle"><span>発注番号を文章に入れる</span><input type="checkbox" data-setting="includeOrderNo" ${S.settings.includeOrderNo ? 'checked' : ''}></label>
    <label class="toggle"><span>発注先名（〇〇 御中）を入れる</span><input type="checkbox" data-setting="includeSupplierName" ${S.settings.includeSupplierName ? 'checked' : ''}></label>
  </div>
  <button class="btn" data-action="msg-reset">初期の文章に戻す</button>`;
}
function viewProducts() {
  return `<h2 class="page-title"><button class="back" data-action="goto" data-v="#settings" aria-label="戻る">‹</button>商品マスター管理</h2>
  <a class="btn primary" href="#settings/add">＋ 商品を追加</a><div style="height:10px"></div>
  <p class="muted">メーカーWebカタログから取り込んだ${S.catalogProducts.length.toLocaleString()}件は、ホームで商品カードをタップ→数量画面から発注できます（ここには基本商品と追加商品を表示）。</p>
  <div class="box">${S.allProducts.filter((p) => !p.catalog || S.overrides[p.id]).map((p) => `<div class="list-row"><div style="width:56px;flex:none">${imgHtml(p)}</div><div class="grow"><div class="model">${esc(p.model)}${p.hidden ? ' <span class="tag-warn">非表示</span>' : ''}</div><div class="muted">${esc(p.name)}</div>
    <div>${p.boxQty ? `<span class="tag-ok">${p.boxQty}${esc(unitOf(p))}入</span>` : '<span class="tag-warn">箱入数 未登録（1個から発注）</span>'} ${p.allowLoose === false ? '<span class="tag-warn">箱単位のみ</span>' : ''} ${p.source === 'custom' ? '<span class="tag-ok">追加商品</span>' : ''}</div></div>
    <button class="btn small" data-action="goto" data-v="#settings/edit/${esc(p.id)}">編集</button></div>`).join('')}</div>`;
}
function viewBackup() {
  return `<h2 class="page-title"><button class="back" data-action="goto" data-v="#settings" aria-label="戻る">‹</button>バックアップ・復元</h2>
  <div class="box"><h3>バックアップ</h3><p class="muted">発注リスト・履歴・お気に入り・追加商品・登録写真・在庫・設定を1つのファイルに保存します。iPhoneでは共有画面から「ファイルに保存」で保存できます。</p>
    <button class="btn primary" data-action="backup">バックアップファイルを作成</button>
    <p class="muted">最終バックアップ：${S.settings.lastBackupAt ? esc(fmtDate(S.settings.lastBackupAt)) : 'なし'}</p></div>
  <div class="box"><h3>復元</h3><p class="muted">バックアップファイルを選ぶと、現在のデータを置き換えて復元します。</p>
    <label class="btn" for="restoreFile">バックアップファイルを選ぶ</label><input id="restoreFile" type="file" accept="application/json,.json" hidden></div>
  <div class="box"><h3>データの初期化</h3><button class="btn danger" data-action="reset-all">全データを削除して初期状態に戻す</button></div>`;
}
function viewAbout() {
  return `<h2 class="page-title"><button class="back" data-action="goto" data-v="#settings" aria-label="戻る">‹</button>使い方・アプリ情報</h2>
  <div class="box"><h3>ホーム画面に追加</h3><p><b>iPhone：</b>Safariで開き、下の共有ボタン（□↑）→「ホーム画面に追加」。<br><b>Android：</b>Chromeで開き、右上︙→「ホーム画面に追加」または「アプリをインストール」。</p></div>
  <div class="box"><h3>発注の流れ</h3><ol style="padding-left:20px;margin:0"><li>商品カードをタップ → 箱数・バラを＋－で選ぶ</li><li>「発注リスト」で内容を確認</li><li>「電材屋へ発注する」→ 電材屋のアプリに届き、通知が出ます</li><li>電材屋が受け付ける・出荷すると「発注履歴」の状態が変わり、通知が届きます</li></ol></div>
  <div class="box"><h3>アプリ情報</h3><table class="kv"><tr><th>バージョン</th><td>${APP_VERSION}</td></tr><tr><th>商品マスター</th><td>${esc(S.master.updatedAt)}（基本${S.master.products.length}件）</td></tr>
    ${S.catalogs.map((c) => `<tr><th>${esc(c.maker)}</th><td>${c.items.length.toLocaleString()}件（${esc(c.checkedAt)}確認）<br><a href="${esc(c.sourceUrl)}" target="_blank" rel="noopener">${esc(c.source)}</a></td></tr>`).join('')}<tr><th>保存先</th><td>この端末のブラウザ内（IndexedDB）</td></tr></table></div>`;
}

/* ---------- 商品追加・編集 ---------- */
let PF = null; // フォーム状態
function viewProductForm(id) {
  const p = id ? S.byId.get(id) : null;
  if (id && !p) return '<div class="empty">商品が見つかりません</div>';
  const cats = S.master.categories;
  const units = S.master.units;
  return `<h2 class="page-title"><button class="back" data-action="goto" data-v="${id ? '#settings/products' : '#settings'}" aria-label="戻る">‹</button>${id ? '商品を編集' : '商品を追加'}</h2>
  ${p && p.source === 'master' ? `<div class="box"><h3>メーカー照合情報</h3><table class="kv">
    <tr><th>正式名称</th><td>${esc(p.officialName || '')}</td></tr><tr><th>仕様</th><td>${esc(p.spec || '')}</td></tr>
    <tr><th>希望小売価格</th><td>${p.listPriceExTax ? esc(p.listPriceExTax.toLocaleString()) + '円（税抜）' : '—'}</td></tr>
    <tr><th>箱入数の根拠</th><td>${esc(p.boxQtyStatus || '')}</td></tr><tr><th>メーカー販売単位</th><td>${esc(p.officialSalesUnit || '')}</td></tr>
    <tr><th>公式画像URL</th><td>${p.image && p.image.officialUrl ? `<a href="${esc(p.image.officialUrl)}" target="_blank" rel="noopener">${esc(p.image.officialUrl)}</a>` : 'なし'}</td></tr>
    <tr><th>確認元</th><td><a href="${esc(p.verification.url)}" target="_blank" rel="noopener">${esc(p.verification.source)}</a></td></tr><tr><th>確認日</th><td>${esc(p.verification.checkedAt)}</td></tr>
    ${p.verification.note ? `<tr><th>メモ</th><td>${esc(p.verification.note)}</td></tr>` : ''}</table></div>` : ''}
  <div class="box"><h3>① 写真（撮影・複数選択可）</h3>
    <div class="btn-row"><label class="btn" for="camIn">📷 撮影</label><label class="btn" for="picIn">写真を選ぶ</label></div>
    <input id="camIn" type="file" accept="image/*" capture="environment" hidden><input id="picIn" type="file" accept="image/*" multiple hidden>
    <div id="photos" style="margin-top:10px"></div>
  </div>
  <div class="box"><h3>② 商品情報（読み取り結果は必ず確認・修正してください）</h3>
    <div class="field"><label for="f-model">型番（必須）</label><input id="f-model" class="model" value="${esc(p ? p.model : '')}" autocapitalize="characters" autocomplete="off" ${p && p.source === 'master' ? 'readonly' : ''}><div id="dupMsg"></div>
      <div class="btn-row" style="margin-top:6px"><button class="btn small" data-action="pf-lookup">メーカーサイトで確認</button></div></div>
    <div class="field"><label for="f-name">商品名（必須）</label><input id="f-name" value="${esc(p ? p.name : '')}"></div>
    <div class="field"><label for="f-maker">メーカー</label><input id="f-maker" value="${esc(p ? p.maker : 'Panasonic')}" list="makers"><datalist id="makers"><option>Panasonic</option><option>未来工業</option><option>JAPPY</option><option>神保電器</option><option>東芝ライテック</option></datalist></div>
    <div class="field"><span class="lbl">カテゴリー</span><div class="chips" style="flex-wrap:wrap">${cats.map((c) => `<button class="chip sm" data-action="pf-cat" data-v="${esc(c)}" aria-pressed="${(p ? p.category : 'その他') === c}">${esc(c)}</button>`).join('')}</div></div>
    <div class="field"><label for="f-box">箱入数（不明なら空欄＝要確認）</label><input id="f-box" type="number" inputmode="numeric" min="1" value="${p && p.boxQty ? p.boxQty : ''}"></div>
    <div class="field"><span class="lbl">単位</span><div class="chips" style="flex-wrap:wrap">${units.map((u) => `<button class="chip sm" data-action="pf-unit" data-v="${esc(u)}" aria-pressed="${(p ? unitOf(p) : '個') === u}">${esc(u)}</button>`).join('')}</div></div>
    <label class="toggle"><span>バラ発注を許可（OFF＝箱単位のみ）</span><input type="checkbox" id="f-loose" ${!p || p.allowLoose !== false ? 'checked' : ''}></label>
    <div class="field"><label for="f-jan">JANコード（任意）</label><input id="f-jan" inputmode="numeric" value="${esc(p && p.jan ? p.jan : '')}"><div id="janMsg" class="muted"></div></div>
  </div>
  <div id="pfErr"></div>
  <div class="stack">
    <button class="btn primary" data-action="pf-confirm">${id ? '内容を確認して保存' : '内容を確認して登録'}</button>
    ${p && p.source === 'master' ? `<button class="btn" data-action="pf-hide" data-v="${esc(p.id)}">${p.hidden ? '一覧に再表示する' : '一覧から非表示にする'}</button>` : ''}
    ${p && S.images.has(p.id) ? `<button class="btn" data-action="pf-delimg" data-v="${esc(p.id)}">登録写真を削除</button>` : ''}
    ${p && p.source === 'custom' ? `<button class="btn danger" data-action="pf-delete" data-v="${esc(p.id)}">この商品を削除</button>` : ''}
  </div>`;
}
function initProductForm(id) {
  const p = id ? S.byId.get(id) : null;
  PF = { id, photos: [], selected: -1, image: null, category: p ? p.category : 'その他', unit: p ? unitOf(p) : '個', ocrText: '', candidates: [] };
  const onFiles = async (files) => {
    for (const f of files) PF.photos.push(await readAsDataURL(f));
    PF.selected = PF.photos.length - 1; renderPhotos();
  };
  $('#camIn').addEventListener('change', (e) => onFiles([...e.target.files]));
  $('#picIn').addEventListener('change', (e) => onFiles([...e.target.files]));
  $('#f-model').addEventListener('input', checkDup);
  $('#f-jan').addEventListener('input', () => { const v = $('#f-jan').value.trim(); $('#janMsg').textContent = v ? (isValidJan(v) ? '✓ JANコードの形式OK' : '桁数またはチェックディジットが正しくありません') : ''; });
  renderPhotos(); checkDup();
}
function checkDup() {
  const v = normalizeModel($('#f-model').value);
  const hit = v && S.allProducts.find((x) => normalizeModel(x.model) === v && x.id !== PF.id);
  $('#dupMsg').innerHTML = hit ? `<p class="err">この型番は登録済みです：${esc(hit.model)} ${esc(hit.name)}${hit.hidden ? '（非表示中）' : ''}</p>` : '';
}
function readAsDataURL(f) { return new Promise((res, rej) => { const r = new FileReader(); r.onload = () => res(r.result); r.onerror = rej; r.readAsDataURL(f); }); }
function renderPhotos() {
  const w = $('#photos'); if (!w) return;
  if (!PF.photos.length) { w.innerHTML = `<p class="muted">型番が写るように撮影してください。読み取った文字から型番の候補を表示します（端末内で処理・無料）。${PF.image ? '<br>✓ 商品画像を切り出し済み' : ''}</p>`; return; }
  const bd = 'BarcodeDetector' in window;
  w.innerHTML = `<div class="thumbs">${PF.photos.map((u, i) => `<button data-action="pf-sel" data-v="${i}" aria-pressed="${i === PF.selected}"><img src="${u}" alt="写真${i + 1}"></button>`).join('')}</div>
    ${PF.selected >= 0 ? `<div class="btn-row" style="margin-top:8px;flex-wrap:wrap"><button class="btn small" data-action="pf-ocr">文字を読み取る(OCR)</button><button class="btn small" data-action="pf-crop">商品画像として切り出す</button>${bd ? '<button class="btn small" data-action="pf-barcode">JANを読む</button>' : ''}</div>` : ''}
    <div id="ocrOut">${PF.candidates.length ? `<p class="lbl" style="font-weight:700;margin:10px 0 4px">型番の候補（タップで入力）</p><div class="chips" style="flex-wrap:wrap">${PF.candidates.map((c) => `<button class="chip sm model" data-action="pf-cand" data-v="${esc(c)}">${esc(c)}</button>`).join('')}</div>` : ''}
    ${PF.ocrText ? `<details><summary>読み取った全文</summary><pre class="preview">${esc(PF.ocrText)}</pre></details>` : ''}</div>
    ${PF.image ? `<div class="okbox" style="margin-top:8px;display:flex;gap:10px;align-items:center"><img src="${PF.image}" alt="" style="width:64px;height:64px;object-fit:contain;background:#fff;border-radius:8px">商品画像を切り出しました（保存時に登録）</div>` : ''}`;
}
function cropSheet(src) {
  openSheet(`<h3 style="margin:4px 0 8px">商品部分を枠で囲んでください</h3><div class="crop-wrap" id="cropWrap"><img id="cropImg" src="${src}" alt=""><div class="crop-box" id="cropBox"></div></div>
    <p class="muted">枠をドラッグで移動、下のスライダーで大きさを変更します。</p><input type="range" id="cropSize" min="15" max="100" value="70" style="width:100%;height:40px;accent-color:var(--green)">
    <div class="stack"><button class="btn primary" data-sa="do">この範囲を使う</button><button class="btn" data-action="close-sheet">キャンセル</button></div>`, async (act) => {
    if (act !== 'do') return;
    const img = $('#cropImg'); const box = $('#cropBox');
    const sx = img.naturalWidth / img.clientWidth;
    const c = document.createElement('canvas'); c.width = 480; c.height = 480;
    const ctx = c.getContext('2d'); ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, 480, 480);
    ctx.drawImage(img, box.offsetLeft * sx, box.offsetTop * sx, box.offsetWidth * sx, box.offsetHeight * sx, 0, 0, 480, 480);
    PF.image = c.toDataURL('image/jpeg', 0.82); closeSheet(); renderPhotos();
  });
  const img = $('#cropImg'); const box = $('#cropBox'); const size = $('#cropSize');
  let x = 0; let y = 0;
  const layout = () => {
    const W = img.clientWidth; const H = img.clientHeight; const s = Math.min(W, H) * size.value / 100;
    x = Math.min(Math.max(0, x), W - s); y = Math.min(Math.max(0, y), H - s);
    Object.assign(box.style, { left: x + 'px', top: y + 'px', width: s + 'px', height: s + 'px' });
  };
  img.onload = () => { const s = Math.min(img.clientWidth, img.clientHeight) * 0.7; x = (img.clientWidth - s) / 2; y = (img.clientHeight - s) / 2; layout(); };
  if (img.complete) img.onload();
  size.oninput = layout;
  let drag = null;
  box.addEventListener('pointerdown', (e) => { drag = { px: e.clientX, py: e.clientY, x, y }; box.setPointerCapture(e.pointerId); });
  box.addEventListener('pointermove', (e) => { if (!drag) return; x = drag.x + e.clientX - drag.px; y = drag.y + e.clientY - drag.py; layout(); });
  box.addEventListener('pointerup', () => { drag = null; });
}
async function downscale(dataUrl, max = 1600) {
  const img = new Image(); img.src = dataUrl; await img.decode();
  const s = Math.min(1, max / Math.max(img.naturalWidth, img.naturalHeight));
  const c = document.createElement('canvas'); c.width = Math.round(img.naturalWidth * s); c.height = Math.round(img.naturalHeight * s);
  c.getContext('2d').drawImage(img, 0, 0, c.width, c.height); return c;
}
function readForm() {
  const box = $('#f-box').value.trim();
  return {
    model: normalizeModel($('#f-model').value), name: $('#f-name').value.trim(), maker: $('#f-maker').value.trim() || '未設定',
    category: PF.category, unit: PF.unit, boxQty: box === '' ? null : Number(box), allowLoose: $('#f-loose').checked, jan: $('#f-jan').value.trim() || null,
  };
}
function confirmProduct() {
  const f = readForm();
  const errors = validateNewProduct(f, S.allProducts, { editingId: PF.id });
  if (errors.length) { $('#pfErr').innerHTML = `<div class="warnbox">${errors.map(esc).join('<br>')}</div>`; $('#pfErr').scrollIntoView({ block: 'center' }); return; }
  $('#pfErr').innerHTML = '';
  const pv = { ...f, id: PF.id || f.model };
  openSheet(`<h3 style="margin:4px 0 10px">この内容で${PF.id ? '保存' : '登録'}しますか？</h3>
    <div class="sheet-head">${PF.image ? `<div class="pimg"><img src="${PF.image}" alt=""></div>` : imgHtml(pv)}<div><div class="model">${esc(f.model)}</div><div>${esc(f.name)}</div><div class="muted">${esc(f.maker)} ／ ${esc(f.category)}</div></div></div>
    <table class="kv"><tr><th>箱入数</th><td>${f.boxQty ? `${f.boxQty}${esc(f.unit)}` : '要確認'}</td></tr><tr><th>単位</th><td>${esc(f.unit)}</td></tr><tr><th>バラ発注</th><td>${f.allowLoose ? '可' : '不可（箱単位のみ）'}</td></tr><tr><th>JAN</th><td>${esc(f.jan || '—')}</td></tr></table>
    <div class="stack" style="margin-top:12px"><button class="btn primary" data-sa="ok">${PF.id ? '保存する' : '登録する'}</button><button class="btn" data-action="close-sheet">戻って修正</button></div>`, async (act) => {
    if (act !== 'ok') return;
    const id = PF.id || f.model;
    if (PF.id && S.byId.get(PF.id).source === 'master') {
      const base = S.master.products.find((x) => x.id === PF.id);
      const ov = { ...(S.overrides[id] || {}) };
      for (const k of ['name', 'maker', 'category', 'unit', 'boxQty', 'allowLoose', 'jan']) { if (base[k] !== f[k]) ov[k] = f[k]; else delete ov[k]; }
      if (ov.boxQty !== undefined) ov.boxQtyStatus = f.boxQty ? '利用者が修正' : '要確認';
      S.overrides[id] = ov; await save('overrides');
    } else if (PF.id) {
      const i = S.custom.findIndex((x) => x.id === PF.id);
      S.custom[i] = { ...S.custom[i], ...f, boxQtyStatus: f.boxQty ? '利用者登録' : '要確認', updatedAt: Date.now() };
      await save('custom');
    } else {
      S.custom.push({ ...f, id, officialName: '', spec: '', boxQtyStatus: f.boxQty ? '利用者登録' : '要確認', sortOrder: 1000 + S.custom.length, image: { officialUrl: null, sourcePage: null, checkedAt: null }, verification: { source: '利用者登録', url: '', checkedAt: new Date().toISOString().slice(0, 10), note: '' }, createdAt: Date.now() });
      await save('custom');
    }
    if (PF.image) { S.images.set(id, PF.image); await db.set(id, PF.image, 'images'); }
    rebuildProducts(); closeSheet(); toast(PF.id ? '保存しました' : '登録しました');
    location.hash = '#settings/products';
  });
}
async function runOcr() {
  const out = $('#ocrOut'); out.innerHTML = '<p class="muted">読み取り中…（初回は読み取りエンジンをダウンロードするため数十秒かかります）</p>';
  try {
    const { recognizeModelNumbers } = await import('./ocr.js');
    const canvas = await downscale(PF.photos[PF.selected]);
    const r = await recognizeModelNumbers(canvas, (m) => { out.innerHTML = `<p class="muted">${esc(m)}</p>`; });
    PF.ocrText = r.text; PF.candidates = r.candidates;
    if (!r.candidates.length) toast('型番らしき文字が見つかりませんでした');
  } catch (e) { PF.ocrText = ''; PF.candidates = []; toast('読み取りに失敗しました（通信状況を確認）'); }
  renderPhotos();
  const known = PF.candidates.map((c) => S.allProducts.find((p) => normalizeModel(p.model) === c)).filter(Boolean);
  if (known.length) $('#ocrOut').insertAdjacentHTML('afterbegin', `<div class="warnbox">登録済みの型番が見つかりました：${known.map((p) => esc(p.model)).join('、')}</div>`);
}
async function runBarcode() {
  try {
    const det = new window.BarcodeDetector({ formats: ['ean_13', 'ean_8'] });
    const canvas = await downscale(PF.photos[PF.selected]);
    const codes = await det.detect(canvas);
    if (!codes.length) { toast('バーコードが見つかりませんでした'); return; }
    $('#f-jan').value = codes[0].rawValue; $('#f-jan').dispatchEvent(new Event('input'));
    const hit = S.allProducts.find((p) => p.jan === codes[0].rawValue);
    toast(hit ? `登録済みのJANです：${hit.model}` : `JAN ${codes[0].rawValue} を入力しました`);
  } catch { toast('この端末はバーコード読取に対応していません'); }
}

/* ================= バックアップ ================= */
async function doBackup() {
  const data = await db.exportAll();
  const d = new Date(); const name = `denzai-backup-${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}.json`;
  const blob = new Blob([JSON.stringify(data)], { type: 'application/json' });
  const file = new File([blob], name, { type: 'application/json' });
  let done = false;
  if (navigator.canShare && navigator.canShare({ files: [file] }) && /iPhone|iPad|Android/i.test(navigator.userAgent)) {
    try { await navigator.share({ files: [file], title: name }); done = true; } catch (e) { if (e.name === 'AbortError') return; }
  }
  if (!done) {
    const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = name; document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 4000);
  }
  S.settings.lastBackupAt = Date.now(); await save('settings');
  toast('バックアップを作成しました'); route();
}
async function doRestore(file) {
  try {
    const data = JSON.parse(await file.text());
    if (!confirm('現在のデータを置き換えて復元します。よろしいですか？')) return;
    await db.importAll(data);
    toast('復元しました'); setTimeout(() => location.reload(), 600);
  } catch (e) { toast(e.message || '復元に失敗しました'); }
}

/* ================= イベント ================= */
document.addEventListener('click', async (e) => {
  const sa = e.target.closest('[data-sa]');
  if (sa && sheetHandler && sa.closest('#sheet')) { e.preventDefault(); sheetHandler(sa.dataset.sa, sa); return; }
  const el = e.target.closest('[data-action]'); if (!el) return;
  const a = el.dataset.action; const id = el.dataset.id; const v = el.dataset.v;
  switch (a) {
    case 'close-sheet': closeSheet(); break;
    case 'goto': location.hash = v; break;
    case 'more': S.ui.limit += PAGE * 2; refreshGrid(); break;
    case 'cat': S.ui.limit = PAGE; S.ui.cat = el.dataset.cat; document.querySelectorAll('[data-action="cat"]').forEach((c) => c.setAttribute('aria-pressed', c === el)); refreshGrid(); break;
    case 'open-qty': openQty(id); break;
    case 'edit-qty': openQty(id, { mode: 'edit' }); break;
    case 'quick-add': quickAdd(id); break;
    case 'fav': {
      const on = !S.favorites.includes(id);
      S.favorites = on ? [...S.favorites, id] : S.favorites.filter((x) => x !== id); save('favorites');
      el.setAttribute('aria-pressed', on); toast(on ? 'お気に入りに追加しました' : 'お気に入りから外しました');
      if (location.hash.startsWith('#fav') || S.ui.cat === 'お気に入り') refreshGrid();
      break;
    }
    case 'cart-sup': S.ui.supplier = v; S.settings.currentSupplier = v; save('settings'); route(); break;
    case 'cq-pick': pickQty(id, el.dataset.f); break;
    case 'cq': {
      const c = S.cart.find((x) => x.productId === id && x.supplierId === S.ui.supplier); const p = S.byId.get(id);
      const n = { boxes: c.boxes, loose: c.loose }; n[el.dataset.f] = Math.max(0, n[el.dataset.f] + Number(el.dataset.d));
      if (calcTotal(p, n.boxes, n.loose).total <= 0) { if (confirm(`${p.model} を発注リストから削除しますか？`)) { S.cart = S.cart.filter((x) => x !== c); save('cart'); } route(); break; }
      S.cart = addToCart(S.cart, p, n.boxes, n.loose, S.ui.supplier, { replace: true }); save('cart'); route(); break;
    }
    case 'cart-del': { const p = S.byId.get(id); if (confirm(`${p.model} を発注リストから削除しますか？`)) { S.cart = S.cart.filter((x) => !(x.productId === id && x.supplierId === S.ui.supplier)); save('cart'); route(); } break; }
    case 'cart-clear': if (confirm('この発注先の発注リストを空にしますか？')) { S.cart = S.cart.filter((x) => x.supplierId !== S.ui.supplier); S.cartMeta[S.ui.supplier] = {}; save('cart'); save('cartMeta'); route(); } break;
    case 'meta-set': { const m = metaFor(S.ui.supplier); m[el.dataset.f] = m[el.dataset.f] === v && el.dataset.f === 'deliveryDate' ? '' : v; save('cartMeta'); route(); break; }
    case 'meta-clear': { const m = metaFor(S.ui.supplier); ['deliveryDate', 'place', 'site', 'note'].forEach((k) => delete m[k]); save('cartMeta'); route(); break; }
    case 'send-order': {
      if (!S.me || S.me.error) { toast(S.me ? S.me.error : '受注サーバーに接続中です'); break; }
      if (!cartLines(S.ui.supplier).length) { toast('発注する商品がありません'); break; }
      if (!String(S.settings.ordererName || '').trim()) { toast('発注者名を入力してください'); $('#ordererName') && $('#ordererName').focus(); break; }
      sendOrderSheet(S.ui.supplier); break;
    }
    case 'retry-me': await loadMe(); route(); break;
    case 'cancel-order': {
      const h = S.history.find((x) => x.id === v);
      if (!confirm(`発注 ${h.orderNo} を取り消しますか？`)) break;
      try { const { order } = await api(`orders/${h.serverId}/status`, { method: 'POST', body: { status: 'cancelled' } }); applyServerOrder(h, order); save('history'); toast('取り消しました'); } catch (err) { toast(err.message); await syncHistory(); }
      route(); break;
    }
    case 'push-on': try { await enablePush(S.me.vapidPublicKey); toast('通知をオンにしました'); } catch (err) { toast(err.message); } renderPushBox(); break;
    case 'push-off': await disablePush(); toast('この端末の通知を止めました'); renderPushBox(); break;
    case 'push-test': try { const r = await api('push/test', { method: 'POST' }); toast(r.sent ? 'テスト通知を送りました' : '通知を送れませんでした。もう一度「通知を受け取る」を押してください'); } catch (err) { toast(err.message); } break;
    case 'ofilter': S.ui.ofilter = v; route(); break;
    case 'order-status': await setOrderStatus(v, el.dataset.s); break;
    case 'order-msg': await setOrderStatus(v, null); break;
    case 'copy-order-text': { const o = S.orders.find((x) => x.id === v); toast((await copyText(o.text || '')) ? 'コピーしました' : 'コピーできませんでした'); break; }
    case 'save-draft': try { const h = upsertHistory(S.ui.supplier, 'draft'); toast(`下書き ${h.orderNo} として保存しました`); route(); } catch (err) { toast(err.message); } break;
    case 'hfilter': S.ui.hfilter = v; route(); break;
    case 'reorder': case 'reorder-one': {
      const h = S.history.find((x) => x.id === (v || el.dataset.h));
      const items = a === 'reorder' ? h.items : h.items.filter((i) => i.productId === id);
      const sid = S.suppliers.some((s) => s.id === h.supplierId) ? h.supplierId : S.ui.supplier;
      const r = reorderToCart(S.cart, items, S.byId, sid);
      S.cart = r.cart; S.ui.supplier = sid; save('cart');
      toast(r.missing.length ? `追加しました（商品マスターにない型番：${r.missing.join('、')}）` : '発注リストに追加しました');
      location.hash = '#cart'; break;
    }
    case 'resume': {
      const h = S.history.find((x) => x.id === v);
      const sid = S.suppliers.some((s) => s.id === h.supplierId) ? h.supplierId : S.ui.supplier;
      const r = reorderToCart(S.cart.filter((c) => c.supplierId !== sid), h.items, S.byId, sid);
      S.cart = r.cart; S.ui.supplier = sid;
      S.cartMeta[sid] = { deliveryDate: h.deliveryDate, place: h.place, site: h.site, note: h.note, pendingHistoryId: h.id, pendingOrderNo: h.orderNo };
      save('cart'); save('cartMeta'); location.hash = '#cart'; break;
    }
    case 'receive': receiveSheet(S.history.find((x) => x.id === v)); break;
    case 'set-status': {
      const h = S.history.find((x) => x.id === el.dataset.h);
      if (v === h.status) break;
      if (!h.serverId && h.status === 'draft' && v !== 'cancelled') { toast('下書きは「発注リストに戻して編集」→「電材屋へ発注する」で送ってください'); break; }
      if (v === 'received' && !confirm('入荷済みにします。在庫への加算は「入荷を記録する」から行えます。よろしいですか？')) break;
      h.status = v; h.statusLog.push({ status: v, at: Date.now() }); save('history'); toast(`「${statusLabel(v)}」にしました`); route(); break;
    }
    case 'copy-hist': { const h = S.history.find((x) => x.id === v); toast((await copyText(h.text)) ? 'コピーしました' : 'コピーできませんでした'); break; }
    case 'hist-del': if (confirm('この履歴を削除しますか？')) { S.history = S.history.filter((x) => x.id !== v); Object.values(S.cartMeta).forEach((m) => { if (m.pendingHistoryId === v) { delete m.pendingHistoryId; delete m.pendingOrderNo; } }); save('history'); save('cartMeta'); location.hash = '#history'; } break;
    case 'sup-add': { const n = $('#newSup').value.trim(); if (!n) { toast('発注先名を入力してください'); break; } S.suppliers.push({ id: 's' + Date.now().toString(36), name: n }); save('suppliers'); route(); break; }
    case 'sup-use': S.ui.supplier = v; S.settings.currentSupplier = v; save('settings'); route(); break;
    case 'sup-rename': { const s = S.suppliers.find((x) => x.id === v); const n = prompt('発注先名', s.name); if (n && n.trim()) { s.name = n.trim(); save('suppliers'); route(); } break; }
    case 'sup-del': if (cartFor(v).length) { toast('発注リストに商品がある発注先は削除できません'); break; } if (confirm('この発注先を削除しますか？')) { S.suppliers = S.suppliers.filter((x) => x.id !== v); if (S.ui.supplier === v) S.ui.supplier = S.suppliers[0].id; save('suppliers'); route(); } break;
    case 'msg-reset': S.settings.greeting = DEFAULT_SETTINGS.greeting; S.settings.closing = DEFAULT_SETTINGS.closing; save('settings'); route(); break;
    case 'inv-short': S.ui.invShort = v === '1'; route(); break;
    case 'inv-edit': invSheet(id); break;
    case 'backup': doBackup(); break;
    case 'reset-all': if (confirm('全データ（発注リスト・履歴・追加商品・写真・在庫）を削除します。バックアップは取りましたか？') && confirm('本当に削除しますか？')) { await db.clear('kv'); await db.clear('images'); location.reload(); } break;
    case 'pf-sel': PF.selected = Number(v); renderPhotos(); break;
    case 'pf-ocr': runOcr(); break;
    case 'pf-crop': cropSheet(PF.photos[PF.selected]); break;
    case 'pf-barcode': runBarcode(); break;
    case 'pf-cand': $('#f-model').value = v; checkDup(); $('#f-model').scrollIntoView({ block: 'center' }); break;
    case 'pf-cat': PF.category = v; el.parentElement.querySelectorAll('.chip').forEach((c) => c.setAttribute('aria-pressed', c === el)); break;
    case 'pf-unit': PF.unit = v; el.parentElement.querySelectorAll('.chip').forEach((c) => c.setAttribute('aria-pressed', c === el)); break;
    case 'pf-lookup': {
      const m = normalizeModel($('#f-model').value); if (!m) { toast('先に型番を入力してください'); break; }
      const maker = $('#f-maker').value;
      const url = /panasonic|パナソニック/i.test(maker) ? `https://www2.panasonic.biz/scvb/a2A/opnItemDetail?contents_view_flg=1&item_cd=${encodeURIComponent(m)}&item_no=${encodeURIComponent(m)}&b_cd=301&vcata_flg=1` : `https://www.google.com/search?q=${encodeURIComponent(maker + ' ' + m)}`;
      window.open(url, '_blank', 'noopener'); break;
    }
    case 'pf-confirm': confirmProduct(); break;
    case 'pf-hide': { const ov = S.overrides[v] || {}; ov.hidden = !ov.hidden; S.overrides[v] = ov; await save('overrides'); rebuildProducts(); toast(ov.hidden ? '非表示にしました' : '再表示しました'); route(); break; }
    case 'pf-delimg': if (confirm('登録写真を削除しますか？')) { S.images.delete(v); await db.del(v, 'images'); route(); } break;
    case 'pf-delete': if (confirm('この商品を削除しますか？（履歴は残ります）')) { S.custom = S.custom.filter((x) => x.id !== v); S.cart = S.cart.filter((c) => c.productId !== v); await save('custom'); await save('cart'); S.images.delete(v); await db.del(v, 'images'); rebuildProducts(); location.hash = '#settings/products'; } break;
    default: break;
  }
});
let qTimer;
document.addEventListener('input', (e) => {
  const t = e.target;
  if (t.id === 'q') { clearTimeout(qTimer); qTimer = setTimeout(() => { S.ui.q = t.value; S.ui.limit = PAGE; refreshGrid(); }, 150); return; }
  if (t.closest('#sheet') && sheetHandler && t.matches('input[type=number]')) { sheetHandler('input', t); return; }
  if (t.dataset.meta) {
    const m = metaFor(S.ui.supplier);
    if (t.dataset.meta === 'deliveryDateRaw') { if (t.value) { const [y, mo, d] = t.value.split('-'); m.deliveryDate = `${Number(mo)}/${Number(d)}`; save('cartMeta'); route(); } return; }
    m[t.dataset.meta] = t.value; save('cartMeta');
    const pv = $('#preview'); if (pv) { try { pv.textContent = orderText(S.ui.supplier, m.pendingOrderNo || nextOrderNo(S.history)); } catch { /* noop */ } }
    return;
  }
  if (t.dataset.settingText) { S.settings[t.dataset.settingText] = t.value; save('settings'); }
});
document.addEventListener('change', (e) => {
  const t = e.target;
  if (t.id === 'sort') { S.settings.sort = t.value; save('settings'); refreshGrid(); }
  if (t.id === 'maker') { S.ui.maker = t.value; S.ui.limit = PAGE; refreshGrid(); }
  if (t.dataset.setting) { S.settings[t.dataset.setting] = t.checked; save('settings'); if (t.dataset.setting === 'showOfficialImages') toast(t.checked ? '公式画像を表示します' : 'カテゴリー図を表示します'); }
  if (t.id === 'restoreFile' && t.files[0]) doRestore(t.files[0]);
});
// アプリに戻ってきたら最新の受注・発注状況を取得
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') refreshServer(); });
setInterval(() => { if (document.visibilityState === 'visible' && isSupplier()) refreshServer(); }, 60e3);

/* ================= 起動 ================= */
(async function init() {
  try {
    await load();
    localStorage.removeItem('denzai-awaiting-confirm');
    if (!location.hash) history.replaceState(null, '', '#home');
    route();
    await loadMe();
    if (isSupplier() && (location.hash === '#home' || location.hash === '#cart' || location.hash === '#fav')) history.replaceState(null, '', '#orders');
    route();
    refreshServer();
  } catch (e) {
    $('#view').innerHTML = `<div class="empty">読み込みに失敗しました。<br>${esc(e.message)}<br><button class="btn" onclick="location.reload()">再読み込み</button></div>`;
  }
  if ('serviceWorker' in navigator && location.protocol !== 'file:') {
    // 更新を確実に反映: sw.js は毎回サーバーに確認し、新しい版に切り替わったら1回だけ再読み込み
    const hadController = !!navigator.serviceWorker.controller;
    let reloaded = false;
    navigator.serviceWorker.addEventListener('controllerchange', () => { if (hadController && !reloaded) { reloaded = true; location.reload(); } });
    navigator.serviceWorker.register('sw.js', { updateViaCache: 'none' }).then((reg) => {
      document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') reg.update().catch(() => {}); });
    }).catch(() => {});
  }
})();
// テスト用の参照
window.__denzai = { S };
