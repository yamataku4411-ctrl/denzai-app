// 純粋関数（UI・保存に依存しない）— Node のテストからも import する
export const STATUSES = [
  { key: 'draft', label: '下書き' },
  { key: 'ordered', label: '発注済み（受付待ち）' },
  { key: 'accepted', label: '受付済み' },
  { key: 'shipped', label: '出荷済み' },
  { key: 'partial', label: '一部入荷' },
  { key: 'received', label: '入荷済み' },
  { key: 'cancelled', label: 'キャンセル' },
];
const LEGACY_LABELS = { shared: 'LINE共有・送信未確認（旧）' };
export const statusLabel = (k) => (STATUSES.find((s) => s.key === k) || { label: LEGACY_LABELS[k] || k }).label;
/** 発注済みで、まだ入荷していない状態（発注残の対象） */
export const OPEN_STATUSES = ['ordered', 'accepted', 'shipped', 'partial'];

/**
 * サーバー（電材屋側）のステータスを端末の履歴に反映する。
 * 入荷記録（一部入荷・入荷済み）は端末側の情報なので上書きしない。
 */
export function mergeServerStatus(local, server) {
  if (local === 'partial' || local === 'received') return local;
  const map = { new: 'ordered', accepted: 'accepted', shipped: 'shipped', cancelled: 'cancelled' };
  return map[server] || local;
}

/** 箱入数が不明（または1個単位指定）の商品は「1個から発注」：箱数を使わず個数だけで注文する */
export const isPieceOrder = (p) => !!p.pieceOnly || !Number(p.boxQty);

export const CATEGORY_FILTERS = ['すべて', 'スイッチ', 'ハンドル', 'コンセント', 'プレート', '取付枠', '取付金具', 'テレビ', 'LAN・通信', '照明', '配管・ボックス', 'ブレーカー・分電盤', 'その他', 'お気に入り'];

/** 型番の正規化（重複判定・検索用）: 全角→半角、大文字化、空白とハイフンを除去 */
export function normalizeModel(s) {
  return String(s || '')
    .replace(/[Ａ-Ｚａ-ｚ０-９]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xfee0))
    .replace(/[ー－‐−]/g, '-')
    .toUpperCase()
    .replace(/[\s\-_]/g, '');
}

/** 検索用テキストの正規化（かな/カナ・全角半角のゆれを吸収） */
export function normalizeText(s) {
  return String(s || '')
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[ぁ-ゖ]/g, (c) => String.fromCharCode(c.charCodeAt(0) + 0x60))
    .replace(/\s+/g, '');
}

/** 検索用キーを商品ごとに1回だけ作る（数千件でも入力のたびに再計算しない） */
const KEY = new WeakMap();
function searchKey(p) {
  let k = KEY.get(p);
  if (!k) { k = { m: normalizeModel(p.model) + ' ' + normalizeModel(p.officialModel), t: normalizeText([p.name, p.officialName, p.spec, p.maker, p.category].join(' ')) }; KEY.set(p, k); }
  return k;
}
export function matchesQuery(p, q) {
  if (!q) return true;
  const k = searchKey(p);
  const nm = normalizeModel(q);
  if (nm && k.m.includes(nm)) return true;
  if (p.jan && String(p.jan).includes(q.trim())) return true;
  // 空白区切りの複数語はすべて含むものに絞り込む（例: 「ダウンライト 100」）
  const words = String(q).trim().split(/[\s　]+/).map(normalizeText).filter(Boolean);
  return words.length > 0 && words.every((w) => k.t.includes(w) || k.m.includes(normalizeModel(w)));
}

/** メーカーWebカタログの圧縮データを商品オブジェクトに展開する（箱入数はカタログに無いため常に要確認） */
export function expandCatalog(cat, startOrder = 10000) {
  return cat.items.map(([id, model, name, category, spec, price, img, url, boxQty], i) => ({
    id, model, maker: cat.maker, name, officialName: name, category, spec: spec || '',
    listPriceExTax: price || null, boxQty: Number(boxQty) > 0 ? Number(boxQty) : null, unit: '個',
    boxQtyStatus: Number(boxQty) > 0 ? 'メーカー公式（一梱入数）' : '要確認（メーカーWebカタログに箱入数の記載なし）→1個から発注',
    officialSalesUnit: '', allowLoose: true, jan: null,
    sortOrder: startOrder + i, catalog: cat.key,
    // 画像: http(s) はメーカーサイトから端末が直接表示、相対パスはアプリ同梱（メーカー公式画像を縮小保存したもの）
    image: /^https?:/.test(img || '') ? { officialUrl: img, checkedAt: cat.checkedAt, usage: 'hotlink' }
      : { officialUrl: null, photoUrl: img || null, photoSource: cat.imageSource || '', checkedAt: cat.checkedAt, usage: 'bundled' },
    verification: { source: cat.source, url: url || cat.sourceUrl, checkedAt: cat.checkedAt, nameMatched: true, note: '' },
  }));
}

/** 合計数量 = 箱入数 × 箱数 + バラ数 。箱入数不明なら箱数は計算に使えない */
export function calcTotal(product, boxes, loose) {
  boxes = Math.max(0, Math.floor(Number(boxes) || 0));
  loose = Math.max(0, Math.floor(Number(loose) || 0));
  const per = Number(product.boxQty) || 0;
  if (!per) boxes = 0;
  if (!canOrderLoose(product)) loose = 0;
  return { boxes, loose, total: per * boxes + loose };
}

/** バラ発注可否: 箱単位販売なら不可。箱入数不明ならバラ（実数）でしか指定できない */
export function canOrderLoose(product) {
  if (!product.boxQty) return true;
  return product.allowLoose !== false;
}
export function canOrderBox(product) {
  return !!Number(product.boxQty);
}

/** 発注リストへ追加。同一発注先＋同一商品は数量を合算。合計0は拒否 */
export function addToCart(cart, product, boxes, loose, supplierId, { replace = false } = {}) {
  const q = calcTotal(product, boxes, loose);
  const list = cart.map((x) => ({ ...x }));
  const i = list.findIndex((x) => x.productId === product.id && x.supplierId === supplierId);
  if (replace) {
    if (q.total <= 0) throw new Error('数量が0のため追加できません');
    if (i >= 0) list[i] = { ...list[i], boxes: q.boxes, loose: q.loose };
    else list.push({ productId: product.id, supplierId, boxes: q.boxes, loose: q.loose, addedAt: Date.now() });
    return list;
  }
  if (q.total <= 0) throw new Error('数量が0のため追加できません');
  if (i >= 0) {
    list[i].boxes += q.boxes;
    list[i].loose += q.loose;
  } else {
    list.push({ productId: product.id, supplierId, boxes: q.boxes, loose: q.loose, addedAt: Date.now() });
  }
  return list;
}

const CIRCLED = '①②③④⑤⑥⑦⑧⑨⑩⑪⑫⑬⑭⑮⑯⑰⑱⑲⑳';
export const circled = (n) => (n >= 1 && n <= 20 ? CIRCLED[n - 1] : `(${n})`);
const SEP = '━━━━━━━━━━━';

/**
 * 発注文章を生成
 * lines: [{ product, boxes, loose }]
 * opts: { greeting, closing, deliveryDate, place, site, note, orderNo, includeOrderNo, supplierName }
 */
export function buildOrderText(lines, opts = {}) {
  const valid = lines.filter((l) => calcTotal(l.product, l.boxes, l.loose).total > 0);
  if (!valid.length) throw new Error('発注する商品がありません');
  const out = [];
  out.push('【電材発注依頼】', '');
  if (opts.supplierName) out.push(`${opts.supplierName} 御中`, '');
  out.push(...(opts.greeting || 'お世話になっております。\n下記商品の発注をお願いします。').split('\n'));
  if (opts.includeOrderNo && opts.orderNo) out.push(`発注番号：${opts.orderNo}`);
  out.push('', SEP, '');
  valid.forEach((l, idx) => {
    const p = l.product;
    const { boxes, loose, total } = calcTotal(p, l.boxes, l.loose);
    const u = p.unit || '個';
    out.push(`${circled(idx + 1)} ${p.model}`); // 型番は必ず先頭・省略しない
    out.push(p.name);
    if (boxes > 0) out.push(`${p.boxQty}${u}入り × ${boxes}箱`);
    if (isPieceOrder(p)) out.push(`数量：${loose}${u}`); // 1個から発注する商品（箱入数を使わない）
    else {
      if (loose > 0) out.push(`バラ：${loose}${u}`);
    }
    out.push(`合計：${total}${u}`);
    out.push('', SEP, '');
  });
  out.push(`発注品目：${valid.length}種類`);
  const makers = [...new Set(valid.map((l) => l.product.maker).filter(Boolean))];
  if (makers.length) out.push(`メーカー：${makers.join('、')}`);
  const extra = [];
  if (opts.deliveryDate) extra.push(`希望納期：${opts.deliveryDate}`);
  if (opts.place) extra.push(`納品場所：${opts.place}`);
  if (opts.site) extra.push(`現場名：${opts.site}`);
  if (opts.note) extra.push(`備考：${opts.note}`);
  if (extra.length) out.push('', ...extra);
  out.push('', ...(opts.closing || 'よろしくお願いいたします。').split('\n'));
  return out.join('\n');
}

/** 発注番号: YYYYMMDD-NNN（同日内で連番） */
export function nextOrderNo(history, date = new Date()) {
  const d = `${date.getFullYear()}${String(date.getMonth() + 1).padStart(2, '0')}${String(date.getDate()).padStart(2, '0')}`;
  const nums = history.filter((h) => h.orderNo && h.orderNo.startsWith(d + '-')).map((h) => parseInt(h.orderNo.slice(9), 10) || 0);
  const n = (nums.length ? Math.max(...nums) : 0) + 1;
  return `${d}-${String(n).padStart(3, '0')}`;
}

/** 履歴から再発注: 現在の商品マスターに存在する商品のみ数量を合算して発注リストへ */
export function reorderToCart(cart, historyItems, productsById, supplierId) {
  let c = cart;
  const missing = [];
  for (const it of historyItems) {
    const p = productsById.get(it.productId);
    if (!p) { missing.push(it.model); continue; }
    try { c = addToCart(c, p, it.boxes, it.loose, supplierId); } catch { /* 0数量は無視 */ }
  }
  return { cart: c, missing };
}

/** OCRテキストから型番候補を抽出（英字2〜4＋数字を含む5〜12文字） */
export function extractModelCandidates(text) {
  const t = String(text || '').normalize('NFKC').toUpperCase().replace(/[‐−–—]/g, '-');
  const re = /\b([A-Z]{1,4}[- ]?\d[0-9A-Z-]{2,11})\b/g;
  const set = new Set();
  let m;
  while ((m = re.exec(t))) {
    const v = normalizeModel(m[1]);
    if (v.length >= 5 && v.length <= 14 && /\d/.test(v) && !/^\d+$/.test(v)) set.add(v);
  }
  return [...set];
}
/** JAN(EAN-13/8)のチェックディジット検証 */
export function isValidJan(code) {
  const s = String(code || '').replace(/\D/g, '');
  if (s.length !== 13 && s.length !== 8) return false;
  const digits = s.split('').map(Number);
  const check = digits.pop();
  const sum = digits.reverse().reduce((a, d, i) => a + d * (i % 2 === 0 ? 3 : 1), 0);
  return (10 - (sum % 10)) % 10 === check;
}

/** 商品登録の検証（重複型番防止） */
export function validateNewProduct(p, existing, { editingId = null } = {}) {
  const errors = [];
  const model = normalizeModel(p.model);
  if (!model) errors.push('型番を入力してください');
  if (!String(p.name || '').trim()) errors.push('商品名を入力してください');
  if (model && existing.some((x) => normalizeModel(x.model) === model && x.id !== editingId)) errors.push(`型番 ${model} は既に登録されています`);
  if (p.boxQty !== null && p.boxQty !== '' && p.boxQty !== undefined && !(Number(p.boxQty) > 0)) errors.push('箱入数は1以上の数字、または空欄（要確認）にしてください');
  if (p.jan && !isValidJan(p.jan)) errors.push('JANコードの形式が正しくありません');
  return errors;
}

/* ===== 在庫（第4段階の土台） ===== */
/** 在庫: stock が null のものは「未登録」。入出庫履歴から現在庫を計算 */
export function applyMovement(inv, mv) {
  const cur = inv[mv.productId] || { stock: null, minStock: null };
  const next = { ...cur };
  if (mv.type === 'init') next.stock = mv.qty;
  else if (next.stock !== null && next.stock !== undefined) {
    if (mv.type === 'in') next.stock += mv.qty;
    if (mv.type === 'out') next.stock -= mv.qty;
    if (mv.type === 'adjust') next.stock = mv.qty;
  }
  return { ...inv, [mv.productId]: next };
}
/** 発注残数 = 発注済み/一部入荷の履歴の (発注数 − 入荷数) の合計 */
export function pendingQty(history, productId) {
  return history
    .filter((h) => OPEN_STATUSES.includes(h.status))
    .flatMap((h) => h.items)
    .filter((it) => it.productId === productId)
    .reduce((a, it) => a + Math.max(0, it.total - (it.received || 0)), 0);
}
/** 推奨発注数量: 最低在庫 − (現在庫 + 発注残)。箱入数があれば箱単位に切り上げ */
export function recommendedQty(product, inv, pending) {
  if (!inv || inv.stock === null || inv.stock === undefined || inv.minStock === null || inv.minStock === undefined) return null;
  const need = inv.minStock - (inv.stock + pending);
  if (need <= 0) return 0;
  if (product.boxQty) return Math.ceil(need / product.boxQty) * product.boxQty;
  return need;
}
