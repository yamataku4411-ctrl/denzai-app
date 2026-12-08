// 実ブラウザでの動作テスト（iPhone相当の画面）: node tests/e2e.cjs http://localhost:8788/ [screenshotDir]
// 受注サーバー込みで動かすには wrangler pages dev（.dev.vars に DEV_AUTH=1, SUPPLIER_EMAILS=denzai@test.local）で起動する
const { chromium, devices } = require('playwright');
const assert = require('assert/strict');
const BASE = process.argv[2] || 'http://localhost:8788/';
const ORDERER = 'taro@test.local'; const SUPPLIER = 'denzai@test.local';
// ローカル開発用ログイン（Cloudflare Access の代わり）: API へのリクエストにだけ付ける
const devLogin = (ctx, email) => ctx.route('**/api/**', (r) => r.continue({ headers: { ...r.request().headers(), 'x-dev-email': email } }));
const SHOTS = process.argv[3];
const results = [];
const step = async (name, fn) => {
  try { await fn(); results.push(['OK', name]); } catch (e) { results.push(['NG', name, e.message.split('\n').slice(0, 6).join(' ')]); }
};

(async () => {
  const browser = await chromium.launch();
  const ctx = await browser.newContext({ ...devices['iPhone 13'], acceptDownloads: true, permissions: ['clipboard-read', 'clipboard-write'] });
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await devLogin(ctx, ORDERER);
  const shot = async (n) => { if (SHOTS) await page.screenshot({ path: `${SHOTS}/${n}.png` }); };
  const sheetBtn = (t) => page.locator('#sheet .sheet-panel button', { hasText: t });

  await page.goto(BASE);
  await page.waitForSelector('.card');

  await step('ホーム: 基本33商品が先頭・60件ずつ表示・2列カード・型番を省略なし表示', async () => {
    assert.equal(await page.locator('.card').count(), 60);
    const first = await page.locator('.card').evaluateAll((els) => els.slice(0, 33).map((e) => e.dataset.id));
    const base = await page.evaluate(() => window.__denzai.S.master.products.map((p) => p.id));
    assert.deepEqual([...first].sort(), [...base].sort());
    assert.match(await page.textContent('.count'), /^[\d,]+件（60件を表示中）/);
    const boxes = await page.locator('.card').evaluateAll((els) => els.slice(0, 2).map((e) => e.getBoundingClientRect().top));
    assert.equal(Math.round(boxes[0]), Math.round(boxes[1]));
    const m = await page.locator('.card .model').allTextContents();
    assert.ok(m.includes('WN39929020') && m.includes('WTF113238W'));
    const clipped = await page.locator('.card .model').evaluateAll((els) => els.filter((e) => e.scrollWidth > e.clientWidth + 1).length);
    assert.equal(clipped, 0);
    await shot('01-home');
  });
  const shownCats = () => page.evaluate(() => [...document.querySelectorAll('.card')].map((e) => window.__denzai.S.byId.get(e.dataset.id).category));
  await step('カテゴリー絞り込み（プレート・テレビ・照明）', async () => {
    await page.click('[data-cat="プレート"]'); let c = await shownCats(); assert.ok(c.length >= 10 && c.every((x) => x === 'プレート'));
    await page.click('[data-cat="テレビ"]'); c = await shownCats(); assert.ok(c.length >= 2 && c.every((x) => x === 'テレビ'));
    await page.click('[data-cat="照明"]'); c = await shownCats(); assert.ok(c.length > 0 && c.every((x) => x === '照明'));
    await page.click('[data-cat="すべて"]');
  });
  await step('メーカー絞り込み・もっと見る', async () => {
    const makers = await page.locator('#maker option').allTextContents();
    for (const m of ['Panasonic', '神保電器', '東芝ライテック', 'ODELIC']) assert.ok(makers.includes(m), m);
    await page.selectOption('#maker', '東芝ライテック');
    const mk = await page.evaluate(() => [...document.querySelectorAll('.card')].map((e) => window.__denzai.S.byId.get(e.dataset.id).maker));
    assert.ok(mk.length === 60 && mk.every((x) => x === '東芝ライテック'));
    await page.click('[data-action="more"]'); assert.equal(await page.locator('.card').count(), 180);
    await shot('01b-toshiba');
    await page.selectOption('#maker', ''); assert.equal(await page.locator('.card').count(), 60);
  });
  await step('型番部分一致・商品名検索', async () => {
    try {
      await page.fill('#q', '7007'); await page.waitForTimeout(300);
      assert.equal((await page.locator('.card .model').allTextContents())[0], 'WTF7007');
      await page.fill('#q', 'テレホン'); await page.waitForTimeout(300);
      const ids = await page.locator('.card').evaluateAll((els) => els.map((e) => e.dataset.id));
      assert.ok(ids.includes('WCS4711W') || ids.length >= 2, ids.join());
      await page.fill('#q', 'ダウンライト φ100'); await page.waitForTimeout(300);
      assert.ok(await page.locator('.card').count() > 0, '複数語検索');
    } finally { await page.fill('#q', ''); await page.waitForTimeout(300); }
  });
  await step('カタログ商品: 箱入数不明は1個から発注・公式ページリンク', async () => {
    try {
      await page.fill('#q', 'LEDD87050L(S)-LS'); await page.waitForTimeout(300);
      await page.click('.card .tap');
      assert.equal(await page.locator('#sheet [data-sa="box+"]').count(), 0, '箱数の操作は出さない');
      assert.match(await page.textContent('#sheet'), /1個から発注/);
      assert.match(await page.getAttribute('#sheet .spec a', 'href'), /^https:\/\/saturn\.tlt\.co\.jp\//);
      await page.click('[data-sa="loose+"]'); await page.click('[data-sa="loose+"]');
      assert.equal(await page.textContent('#sumTotal'), '3個', '初期1個＋2');
      await shot('02b-catalog');
    } finally {
      if (await page.locator('#sheet:not([hidden])').count()) await page.click('#sheet [data-action="close-sheet"].btn');
      await page.fill('#q', ''); await page.waitForTimeout(300);
    }
  });
  await step('数量選択: 2箱＋バラ5個＝合計25個', async () => {
    await page.click('.card[data-id="WT50519"] .tap');
    await page.waitForSelector('#sheet:not([hidden])');
    await page.click('[data-sa="box+"]');
    for (let i = 0; i < 5; i++) await page.click('[data-sa="loose+"]');
    assert.equal(await page.textContent('#sumTotal'), '25個');
    await shot('02-qty');
    await sheetBtn('発注リストに追加').click();
  });
  await step('数量0では追加不可', async () => {
    await page.click('.card[data-id="WTC7101W"] .tap');
    await page.click('[data-sa="box-"]');
    assert.equal(await page.textContent('#sumTotal'), '0枚');
    assert.ok(await page.locator('[data-sa="commit"]').isDisabled());
    await page.click('#sheet [data-action="close-sheet"].btn');
  });
  await step('箱単位のみ商品はバラ選択不可（WT3700020）', async () => {
    await page.click('.card[data-id="WT3700020"] .tap');
    assert.ok(await page.locator('[data-sa="loose+"]').isDisabled());
    await page.click('#sheet [data-action="close-sheet"].btn');
  });
  await step('箱入数要確認商品（WTF7007W）は箱数不可・バラで発注', async () => {
    await page.click('.card[data-id="WTF7007W"] .tap');
    assert.equal(await page.locator('[data-sa="box+"]').count(), 0, '箱数の操作は出さない');
    assert.match(await page.textContent('.card[data-id="WTF7007W"] .qty'), /1枚から発注/);
    await page.click('[data-sa="loose+"]');
    assert.equal(await page.textContent('#sumTotal'), '2枚');
    await sheetBtn('発注リストに追加').click();
  });
  await step('「＋追加」ボタンで1箱追加・同一商品は合算', async () => {
    await page.click('.card[data-id="WTF13033WK"] [data-action="quick-add"]');
    await page.click('.card[data-id="WTF13033WK"] [data-action="quick-add"]');
    await page.click('.card[data-id="WTF13033WK"] [data-action="quick-add"]');
    const c = await page.evaluate(() => window.__denzai.S.cart.find((x) => x.productId === 'WTF13033WK'));
    assert.equal(c.boxes, 3);
    assert.equal(await page.textContent('#navBadge'), '3');
  });
  await step('お気に入り登録と絞り込み', async () => {
    await page.click('.card[data-id="NR3170W"] [data-action="fav"]');
    await page.click('#nav [data-nav="fav"]');
    await page.waitForFunction(() => document.querySelectorAll('.card').length === 1);
    assert.deepEqual(await page.locator('.card .model').allTextContents(), ['NR3170W']);
    await page.click('#nav [data-nav="home"]');
    await page.waitForFunction(() => document.querySelectorAll('.card').length === 60);
  });
  await step('再読み込み後も発注リスト・お気に入りが残る（永続保存）', async () => {
    await page.reload(); await page.waitForSelector('.card');
    const s = await page.evaluate(() => ({ c: window.__denzai.S.cart.length, f: window.__denzai.S.favorites }));
    assert.equal(s.c, 3); assert.deepEqual(s.f, ['NR3170W']);
  });
  await step('よく使う順で上位表示', async () => {
    const first = await page.locator('.card .model').first().textContent();
    assert.equal(first, 'WTF13033WK');
  });
  await step('発注リスト: 表示・数量変更・任意項目・プレビュー', async () => {
    await page.click('#nav [data-nav="cart"]');
    await page.waitForSelector('.citem');
    assert.equal(await page.locator('.citem').count(), 3);
    await page.click('[data-action="cq"][data-id="WTF13033WK"][data-f="boxes"][data-d="-1"]');
    await page.click('summary');
    await page.fill('#m-site', '山田様邸');
    await page.click('[data-action="meta-set"][data-f="deliveryDate"] >> nth=1');
    const pv = await page.textContent('#preview');
    assert.match(pv, /① WT50519\n埋込ほたるスイッチB\n10個入り × 2箱\nバラ：5個\n合計：25個/);
    assert.match(pv, /10個入り × 2箱\n合計：20個/);
    assert.match(pv, /現場名：山田様邸/);
    assert.match(pv, /希望納期：/);
    await shot('03-cart');
  });
  await step('発注リスト: 箱数をタップして一覧から選ぶ（5箱）', async () => {
    await page.click('[data-action="cq-pick"][data-id="WT50519"][data-f="boxes"]');
    await page.waitForSelector('.pick-grid');
    await page.click('.pick-grid button[data-v="5"]');
    const c = await page.evaluate(() => window.__denzai.S.cart.find((x) => x.productId === 'WT50519'));
    assert.equal(c.boxes, 5); assert.equal(c.loose, 5);
    await page.click('[data-action="cq-pick"][data-id="WT50519"][data-f="boxes"]');
    await page.click('.pick-grid button[data-v="2"]');
    assert.equal(await page.evaluate(() => window.__denzai.S.cart.find((x) => x.productId === 'WT50519').boxes), 2);
  });
  await step('発注リストを保存→下書き履歴', async () => {
    await page.click('[data-action="save-draft"]');
    const h = await page.evaluate(() => window.__denzai.S.history);
    assert.equal(h.length, 1); assert.equal(h[0].status, 'draft');
  });
  await step('LINEの送信ボタンはない・発注者名が必要', async () => {
    assert.equal(await page.locator('[data-action="send-line"], .btn.line').count(), 0);
    assert.equal(await page.locator('text=LINE').count(), 0);
    await page.click('[data-action="send-order"]');
    assert.equal(await page.evaluate(() => window.__denzai.S.history[0].status), 'draft', '発注者名なしでは送らない');
  });
  let sentText;
  await step('アプリ内で電材屋へ発注 → 発注済み・リストを空に', async () => {
    await page.fill('#ordererName', '山田電気 山田');
    await page.click('[data-action="send-order"]');
    await sheetBtn('発注する').click();
    await page.waitForFunction(() => window.__denzai.S.history[0].status === 'ordered');
    const s = await page.evaluate(() => ({ h: window.__denzai.S.history[0], n: window.__denzai.S.history.length, c: window.__denzai.S.cart.length }));
    assert.equal(s.n, 1, '下書きと同じ履歴を更新'); assert.equal(s.c, 0);
    assert.ok(s.h.serverId); assert.ok(s.h.items.every((i) => i.model && i.total > 0));
    assert.match(s.h.text, /^【電材発注依頼】\n\nお世話になっております。/);
    sentText = s.h.text;
  });
  await step('受注側（電材屋）: 受注一覧に届き、受け付けてメッセージを送る', async () => {
    const sctx = await browser.newContext({ ...devices['iPhone 13'] });
    await devLogin(sctx, SUPPLIER);
    const sp = await sctx.newPage(); sp.on('pageerror', (e) => errors.push('[受注側] ' + e.message));
    await sp.goto(BASE);
    await sp.waitForSelector('.hitem.is-new');
    assert.match(sp.url(), /#orders$/);
    assert.equal(await sp.locator('#nav [data-nav="cart"]').isVisible(), false, '受注側に発注リストは出さない');
    assert.equal(await sp.textContent('#ordersBadge'), '1');
    assert.match(await sp.textContent('.hitem'), /山田電気 山田.*3品目/s);
    await sp.click('.hitem');
    await sp.waitForSelector('#supNote');
    assert.equal(await sp.locator('.list-row').count(), 3);
    assert.equal(await sp.textContent('#view pre.preview'), sentText);
    if (SHOTS) await sp.screenshot({ path: `${SHOTS}/04-supplier-order.png`, fullPage: true });
    await sp.fill('#supNote', '明日の午前に届けます');
    await sp.click('[data-action="order-status"][data-s="accepted"]');
    await sp.waitForSelector('text=出荷済みにする');
    assert.equal(await sp.evaluate(() => window.__denzai.S.orders[0].status), 'accepted');
    // 受注側は発注できない
    const r = await sp.evaluate(() => fetch('api/orders', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ clientId: 'x', orderNo: '1', items: [{ model: 'A', total: 1 }] }) }).then((x) => x.status));
    assert.equal(r, 403);
    await sp.click('#nav [data-nav="home"]'); await sp.waitForSelector('.card');
    assert.equal(await sp.locator('[data-action="quick-add"]').count(), 0, '受注側のホームは閲覧のみ');
    await sctx.close();
  });
  await step('発注側: 受付済み・電材屋からのメッセージが履歴に反映', async () => {
    await page.click('#nav [data-nav="history"]');
    await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
    await page.waitForFunction(() => window.__denzai.S.history[0].status === 'accepted');
    await page.waitForSelector('.st-accepted');
    await page.click('.hitem');
    await page.waitForSelector('th:has-text("電材屋から")');
    assert.match(await page.textContent('#view'), /電材屋から\s*明日の午前に届けます/);
    assert.equal(await page.locator('[data-action="cancel-order"]').count(), 0, '受付後は取り消せない');
    await shot('04-history-accepted');
  });
  await step('発注履歴から再発注', async () => {
    await page.click('#nav [data-nav="history"]');
    await page.click('.hitem');
    await shot('05-history');
    await page.click('[data-action="reorder"]');
    await page.waitForSelector('.citem');
    assert.equal(await page.locator('.citem').count(), 3);
  });
  await step('入荷記録: 一部入荷→入荷済み', async () => {
    await page.click('#nav [data-nav="history"]');
    await page.click('.hitem');
    await page.click('[data-action="receive"]');
    await page.fill('[data-rid="WT50519"]', '10');
    await sheetBtn('記録する').click();
    assert.equal(await page.evaluate(() => window.__denzai.S.history[0].status), 'partial');
    await page.click('[data-action="receive"]');
    await sheetBtn('記録する').click();
    assert.equal(await page.evaluate(() => window.__denzai.S.history[0].status), 'received');
  });
  await step('在庫: 初期在庫未登録の商品は入荷しても未登録のまま', async () => {
    const inv = await page.evaluate(() => window.__denzai.S.inventory.WT50519);
    assert.equal(inv.stock, null);
  });
  await step('商品追加: 重複型番は登録不可', async () => {
    await page.goto(BASE + '#settings/add');
    await page.fill('#f-model', 'wt-50519');
    assert.match(await page.textContent('#dupMsg'), /登録済み/);
    await page.fill('#f-name', 'テスト');
    await page.click('[data-action="pf-confirm"]');
    assert.match(await page.textContent('#pfErr'), /既に登録/);
  });
  await step('商品追加: 写真付きで新規登録（確認画面を経由）', async () => {
    await page.fill('#f-model', 'abc1234w');
    await page.fill('#f-name', 'テスト商品');
    await page.click('[data-action="pf-cat"][data-v="その他"]');
    await page.fill('#f-box', '');
    await page.setInputFiles('#picIn', { name: 'p.png', mimeType: 'image/png', buffer: require('fs').readFileSync(__dirname + '/../icons/icon-192.png') });
    await page.waitForSelector('[data-action="pf-crop"]');
    await page.click('[data-action="pf-crop"]');
    await sheetBtn('この範囲を使う').click();
    await page.click('[data-action="pf-confirm"]');
    await sheetBtn('登録する').click();
    await page.waitForURL(/#settings\/products/);
    const p = await page.evaluate(() => window.__denzai.S.byId.get('ABC1234W'));
    assert.equal(p.boxQty, null);
    assert.ok(await page.evaluate(() => window.__denzai.S.images.has('ABC1234W')));
  });
  let backupPath;
  await step('バックアップ作成', async () => {
    await page.goto(BASE + '#settings/backup');
    const [dl] = await Promise.all([page.waitForEvent('download'), page.click('[data-action="backup"]')]);
    backupPath = await dl.path();
    const j = JSON.parse(require('fs').readFileSync(backupPath, 'utf8'));
    assert.equal(j.app, 'denzai-order'); assert.ok(j.kv.history.length === 1);
  });
  await step('全削除→バックアップから復元', async () => {
    await page.evaluate(async () => { indexedDB.deleteDatabase('denzai-order'); });
    await page.reload(); await page.waitForSelector('.card, .empty, .box');
    await page.goto(BASE + '#settings/backup'); await page.reload(); await page.waitForSelector('#restoreFile', { state: 'attached' });
    assert.equal(await page.evaluate(() => window.__denzai.S.history.length), 0);
    page.once('dialog', (d) => d.accept());
    await page.setInputFiles('#restoreFile', backupPath);
    await page.waitForTimeout(1500); await page.waitForSelector('#view .box');
    assert.equal(await page.evaluate(() => window.__denzai.S.history.length), 1);
    assert.ok(await page.evaluate(() => window.__denzai.S.byId.has('ABC1234W')));
  });
  await step('PWA: manifest・Service Worker・アイコン', async () => {
    const m = await (await page.request.get(BASE + 'manifest.webmanifest')).json();
    assert.equal(m.display, 'standalone');
    for (const i of m.icons) assert.equal((await page.request.get(BASE + i.src)).status(), 200);
    assert.equal((await page.request.get(BASE + 'icons/apple-touch-icon.png')).status(), 200);
    const reg = await page.evaluate(async () => { const r = await navigator.serviceWorker.ready; return !!r.active; });
    assert.ok(reg);
  });
  await step('オフラインでも起動', async () => {
    await page.goto(BASE + '#home'); await page.waitForSelector('.card');
    await ctx.setOffline(true);
    await page.reload(); await page.waitForSelector('.card');
    assert.ok((await page.locator('.card').count()) >= 33);
    await ctx.setOffline(false);
  });
  await step('JavaScriptエラーなし', async () => { assert.deepEqual(errors, []); });

  await browser.close();
  for (const r of results) console.log(r.join(' | '));
  const ng = results.filter((r) => r[0] === 'NG').length;
  console.log(`\n${results.length - ng}/${results.length} passed`);
  process.exit(ng ? 1 : 0);
})();
