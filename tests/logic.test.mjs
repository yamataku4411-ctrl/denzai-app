import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import {
  calcTotal, addToCart, buildOrderText, mergeServerStatus, statusLabel, nextOrderNo, reorderToCart, normalizeModel, matchesQuery,
  validateNewProduct, extractModelCandidates, isValidJan, applyMovement, pendingQty, recommendedQty, canOrderLoose,
  expandCatalog, CATEGORY_FILTERS,
} from '../js/logic.js';

const master = JSON.parse(readFileSync(new URL('../data/products.json', import.meta.url)));
const P = Object.fromEntries(master.products.map((p) => [p.id, p]));

test('商品マスター: 33件・型番重複なし・必須項目あり', () => {
  assert.equal(master.products.length, 33);
  assert.equal(new Set(master.products.map((p) => normalizeModel(p.model))).size, 33);
  for (const p of master.products) {
    assert.ok(p.model && p.name && p.category && p.unit, p.model);
    assert.ok(master.categories.includes(p.category), p.model);
    assert.ok(p.verification.url && p.verification.checkedAt, p.model);
    assert.ok(p.image.checkedAt, p.model);
    if (p.image.officialUrl) assert.ok(p.image.officialUrl.split('/').pop().startsWith(p.model), `画像URLが型番と一致: ${p.model}`);
  }
  assert.equal(P.WTF7007W.boxQty, null, 'WTF7007W は要確認');
  assert.equal(P.WTF113238W.boxQty, 5);
  assert.equal(P.WT3700020.allowLoose, false);
});

test('数量計算: 10個入り×2箱＋バラ5個＝25個', () => {
  assert.deepEqual(calcTotal(P.WT50519, 2, 5), { boxes: 2, loose: 5, total: 25 });
  assert.equal(calcTotal(P.WTF113238W, 3, 0).total, 15);
  assert.equal(calcTotal(P.WT50519, -1, -3).total, 0);
});
test('箱単位のみの商品はバラが無視される', () => {
  assert.equal(canOrderLoose(P.WT3700020), false);
  assert.deepEqual(calcTotal(P.WT3700020, 1, 7), { boxes: 1, loose: 0, total: 20 });
});
test('箱入数不明の商品は箱数を使えずバラのみ', () => {
  assert.deepEqual(calcTotal(P.WTF7007W, 3, 4), { boxes: 0, loose: 4, total: 4 });
});

test('発注リスト: 同一商品は合算、0は追加禁止、発注先ごとに分離', () => {
  let c = addToCart([], P.WT50519, 1, 0, 's1');
  c = addToCart(c, P.WT50519, 1, 5, 's1');
  assert.equal(c.length, 1);
  assert.equal(c[0].boxes, 2); assert.equal(c[0].loose, 5);
  assert.throws(() => addToCart(c, P.WT50519, 0, 0, 's1'), /0/);
  assert.throws(() => addToCart(c, P.WT3700020, 0, 5, 's1'), /0/, '箱単位のみ商品のバラだけは0扱い');
  c = addToCart(c, P.WT50519, 1, 0, 's2');
  assert.equal(c.length, 2);
  c = addToCart(c, P.WT50519, 4, 0, 's1', { replace: true });
  assert.equal(c.find((x) => x.supplierId === 's1').boxes, 4);
  assert.equal(c.find((x) => x.supplierId === 's1').loose, 0);
});

test('発注文章: 指定フォーマット・型番が先頭', () => {
  const text = buildOrderText([{ product: P.WT50519, boxes: 2, loose: 0 }, { product: P.WTF13033WK, boxes: 3, loose: 0 }]);
  const expected = `【電材発注依頼】

お世話になっております。
下記商品の発注をお願いします。

━━━━━━━━━━━

① WT50519
埋込ほたるスイッチB
10個入り × 2箱
合計：20個

━━━━━━━━━━━

② WTF13033WK
埋込トリプルコンセント
10個入り × 3箱
合計：30個

━━━━━━━━━━━

発注品目：2種類
メーカー：Panasonic

よろしくお願いいたします。`;
  assert.equal(text, expected);
});
test('発注文章: バラ・単位・任意項目・要確認', () => {
  const text = buildOrderText([
    { product: P.WT50519, boxes: 2, loose: 5 },
    { product: P.WTC7101W, boxes: 0, loose: 3 },
    { product: P.WTF7007W, boxes: 0, loose: 2 },
    { product: P.WN3993K020, boxes: 1, loose: 0 },
  ], { deliveryDate: '12/3', site: '山田様邸', note: '午前着', orderNo: '20261201-001', includeOrderNo: true });
  assert.match(text, /① WT50519\n埋込ほたるスイッチB\n10個入り × 2箱\nバラ：5個\n合計：25個/);
  assert.match(text, /② WTC7101W\nスイッチプレート1連用\nバラ：3枚\n合計：3枚/);
  assert.match(text, /③ WTF7007\nコンセントプレート（3＋3＋1）\n数量：2枚\n合計：2枚/);
  assert.doesNotMatch(text, /箱入数要確認/);
  assert.match(text, /④ WN3993K020\n.*\n20セット入り × 1箱\n合計：20セット/);
  assert.match(text, /希望納期：12\/3\n現場名：山田様邸\n備考：午前着/);
  assert.doesNotMatch(text, /納品場所/);
  assert.match(text, /発注番号：20261201-001/);
  assert.match(text, /発注品目：4種類/);
  assert.throws(() => buildOrderText([]));
});
test('全33商品で文章に型番が省略されず含まれる', () => {
  const lines = master.products.map((p) => ({ product: p, boxes: p.boxQty ? 1 : 0, loose: p.boxQty ? 0 : 1 }));
  const text = buildOrderText(lines);
  for (const p of master.products) assert.ok(text.includes(`${p.model}\n`), p.model);
  assert.match(text, /発注品目：33種類/);
  assert.match(text, /\(21\) /);
});

test('電材屋側のステータスを履歴に反映（入荷記録は上書きしない）', () => {
  assert.equal(mergeServerStatus('ordered', 'new'), 'ordered');
  assert.equal(mergeServerStatus('ordered', 'accepted'), 'accepted');
  assert.equal(mergeServerStatus('accepted', 'shipped'), 'shipped');
  assert.equal(mergeServerStatus('ordered', 'cancelled'), 'cancelled');
  assert.equal(mergeServerStatus('partial', 'shipped'), 'partial');
  assert.equal(mergeServerStatus('received', 'cancelled'), 'received');
  assert.equal(statusLabel('shared'), 'LINE共有・送信未確認（旧）');
});
test('発注番号: 日付ごとの連番', () => {
  const d = new Date(2026, 11, 1);
  assert.equal(nextOrderNo([], d), '20261201-001');
  assert.equal(nextOrderNo([{ orderNo: '20261201-001' }, { orderNo: '20261201-007' }, { orderNo: '20261130-020' }], d), '20261201-008');
});

test('再発注: 数量を合算し、マスターにない商品は報告', () => {
  const byId = new Map(master.products.map((p) => [p.id, p]));
  const items = [{ productId: 'WT50519', model: 'WT50519', boxes: 2, loose: 0 }, { productId: 'XX999', model: 'XX999', boxes: 1, loose: 0 }];
  let cart = addToCart([], P.WT50519, 1, 0, 's1');
  const r = reorderToCart(cart, items, byId, 's1');
  assert.equal(r.cart[0].boxes, 3);
  assert.deepEqual(r.missing, ['XX999']);
});

test('検索: 型番部分一致・商品名・かな/全角', () => {
  assert.ok(matchesQuery(P.WTF13033WK, '13033'));
  assert.ok(matchesQuery(P.WTF13033WK, 'ｗｔｆ１３'));
  assert.ok(matchesQuery(P.WTF13033WK, 'wtf-130'));
  assert.ok(matchesQuery(P.WT50519, 'ほたる'));
  assert.ok(matchesQuery(P.WT50519, 'ホタル'));
  assert.ok(!matchesQuery(P.WT50519, 'テレビ'));
});

test('商品登録: 重複型番を防止（全角・小文字・ハイフン違いも同一扱い）', () => {
  const ex = master.products;
  assert.deepEqual(validateNewProduct({ model: 'WT50519', name: 'x' }, ex).length, 1);
  assert.match(validateNewProduct({ model: 'ｗｔ５０５１９', name: 'x' }, ex)[0], /既に登録/);
  assert.match(validateNewProduct({ model: 'wt-50519', name: 'x' }, ex)[0], /既に登録/);
  assert.deepEqual(validateNewProduct({ model: 'WT50519', name: 'x' }, ex, { editingId: 'WT50519' }), []);
  assert.deepEqual(validateNewProduct({ model: 'NEW123', name: '新商品', boxQty: null }, ex), []);
  assert.ok(validateNewProduct({ model: 'NEW123', name: '新商品', boxQty: 0 }, ex).length);
  assert.ok(validateNewProduct({ model: 'NEW123', name: '新商品', jan: '1234567890123' }, ex).length);
});
test('OCR候補抽出とJAN検証', () => {
  const c = extractModelCandidates('Panasonic\nWT50519 10コ入\nWTF 13033WK\nJAN 4989602613206\n100V 15A');
  assert.ok(c.includes('WT50519'));
  assert.ok(c.includes('WTF13033WK'));
  assert.ok(!c.includes('4989602613206'));
  assert.ok(isValidJan('4989602613206'));
  assert.ok(!isValidJan('4989602613207'));
});

test('在庫: 未登録は加算しない／入荷で増える／推奨発注', () => {
  let inv = {};
  inv = applyMovement(inv, { productId: 'A', type: 'in', qty: 10 });
  assert.equal(inv.A.stock, null, '未登録在庫は0扱いしない');
  inv = applyMovement(inv, { productId: 'A', type: 'init', qty: 5 });
  inv = applyMovement(inv, { productId: 'A', type: 'in', qty: 10 });
  inv = applyMovement(inv, { productId: 'A', type: 'out', qty: 3 });
  assert.equal(inv.A.stock, 12);
  const hist = [{ status: 'ordered', items: [{ productId: 'A', total: 20, received: 5 }] }, { status: 'draft', items: [{ productId: 'A', total: 99 }] }, { status: 'accepted', items: [{ productId: 'A', total: 4 }] }];
  assert.equal(pendingQty(hist, 'A'), 19, '下書きは発注残に含めない・受付済みは含める');
  assert.equal(recommendedQty({ boxQty: 10 }, { stock: 2, minStock: 30 }, 5), 30);
  assert.equal(recommendedQty({ boxQty: 10 }, { stock: null, minStock: 30 }, 0), null);
});

test('メーカーWebカタログ: 形式・重複なし・箱入数は要確認・カテゴリー有効', () => {
  const idx = JSON.parse(readFileSync(new URL('../data/catalog/index.json', import.meta.url)));
  assert.ok(idx.catalogs.length >= 3);
  const ids = new Set(master.products.map((p) => p.id));
  let total = 0; let boxed = 0;
  for (const c of idx.catalogs) {
    const cat = { ...c, ...JSON.parse(readFileSync(new URL(`../data/catalog/${c.file}`, import.meta.url))) };
    assert.equal(cat.items.length, c.count, c.file);
    for (const p of expandCatalog(cat)) {
      assert.ok(p.id && p.model && p.name && p.maker, `${c.file} ${p.model}`);
      assert.ok(!ids.has(p.id), `ID重複: ${p.id}`); ids.add(p.id);
      assert.ok(CATEGORY_FILTERS.includes(p.category), `${p.model} ${p.category}`);
      if (!p.boxQty) assert.match(p.boxQtyStatus, /要確認/, '箱入数は推測しない');
      assert.ok(/^https:\/\//.test(p.verification.url), p.model);
      assert.ok(p.image.officialUrl || p.image.photoUrl, `画像なし: ${p.maker} ${p.model}`);
      if (p.image.officialUrl) assert.ok(/^https:\/\//.test(p.image.officialUrl), p.model);
      if (p.image.photoUrl) assert.ok(existsSync(new URL(`../${p.image.photoUrl}`, import.meta.url)), `同梱画像が無い: ${p.image.photoUrl}`);
      if (p.boxQty) boxed++;
      total++;
    }
  }
  assert.ok(total > 3000, `件数 ${total}`);
});
test('箱入数不明のカタログ商品: 1個から発注でき、文章に型番が入る', () => {
  const cat = { key: 't', maker: 'TestMaker', source: 's', sourceUrl: 'https://example.com', checkedAt: '2026-12-07',
    items: [['TL-X1', 'LEDD-1(K)', 'LEDダウンライト', '照明', 'φ100', 4900, null, 'https://example.com/x']] };
  const [p] = expandCatalog(cat);
  assert.deepEqual(calcTotal(p, 2, 3), { boxes: 0, loose: 3, total: 3 });
  const text = buildOrderText([{ product: p, boxes: 0, loose: 3 }]);
  assert.match(text, /① LEDD-1\(K\)\nLEDダウンライト\n数量：3個\n合計：3個/);
  assert.doesNotMatch(text, /箱入数要確認|バラ/);
  assert.match(text, /メーカー：TestMaker/);
  assert.ok(matchesQuery(p, 'ダウンライト φ100'));
  assert.ok(matchesQuery(p, 'ledd1'));
  assert.ok(!matchesQuery(p, 'ダウンライト φ150'));
});
