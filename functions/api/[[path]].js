// 発注・受注 API（Cloudflare Pages Functions + D1）
// 必要な設定: D1 バインディング DB / 環境変数 ACCESS_TEAM_DOMAIN, ACCESS_AUD, SUPPLIER_EMAILS（受注側＝電材屋のメール。カンマ区切り）
import { verifyAccess } from '../../server/access.js';
import { generateVapidKeys, sendPush } from '../../server/webpush.js';

const STATUS = ['new', 'accepted', 'shipped', 'cancelled'];
const STATUS_JA = { new: '受付待ち', accepted: '受付済み', shipped: '出荷済み', cancelled: 'キャンセル' };
// 受注側が変更できる遷移 / 発注側が変更できる遷移
const SUPPLIER_NEXT = { new: ['accepted', 'cancelled'], accepted: ['shipped', 'cancelled'], shipped: [], cancelled: [] };
const ORDERER_NEXT = { new: ['cancelled'], accepted: [], shipped: [], cancelled: [] };

const json = (data, status = 200) => new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' } });
const err = (message, status = 400) => json({ error: message }, status);
const str = (v, max) => String(v ?? '').slice(0, max);
const int = (v, min, max) => { const n = Math.floor(Number(v)); return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : min; };

let schemaReady = false;
async function ensureSchema(db) {
  if (schemaReady) return;
  await db.batch([
    db.prepare(`CREATE TABLE IF NOT EXISTS orders (id TEXT PRIMARY KEY, client_id TEXT NOT NULL, order_no TEXT NOT NULL, orderer TEXT NOT NULL,
      orderer_name TEXT, status TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, data TEXT NOT NULL, UNIQUE(orderer, client_id))`),
    db.prepare('CREATE INDEX IF NOT EXISTS orders_updated ON orders(updated_at)'),
    db.prepare('CREATE TABLE IF NOT EXISTS subs (endpoint TEXT PRIMARY KEY, email TEXT NOT NULL, role TEXT NOT NULL, sub TEXT NOT NULL, created_at INTEGER NOT NULL)'),
    db.prepare('CREATE TABLE IF NOT EXISTS kv (k TEXT PRIMARY KEY, v TEXT NOT NULL)'),
  ]);
  schemaReady = true;
}

/** VAPID 鍵はサーバー内（D1）で自動生成して保管。コードやチャットには出さない */
async function getVapid(db) {
  const row = await db.prepare("SELECT v FROM kv WHERE k = 'vapid'").first();
  if (row) return JSON.parse(row.v);
  const keys = await generateVapidKeys();
  await db.prepare("INSERT OR IGNORE INTO kv (k, v) VALUES ('vapid', ?)").bind(JSON.stringify(keys)).run();
  return JSON.parse((await db.prepare("SELECT v FROM kv WHERE k = 'vapid'").first()).v);
}

const suppliersOf = (env) => String(env.SUPPLIER_EMAILS || '').split(/[,\s]+/).map((s) => s.trim().toLowerCase()).filter(Boolean);
const roleOf = (env, email) => (suppliersOf(env).includes(email) ? 'supplier' : 'orderer');

function rowToOrder(r) {
  const d = JSON.parse(r.data);
  return { id: r.id, clientId: r.client_id, orderNo: r.order_no, orderer: r.orderer, ordererName: r.orderer_name, status: r.status, createdAt: r.created_at, updatedAt: r.updated_at, ...d };
}

async function notify(db, vapid, subject, where, binds, payload) {
  const { results = [] } = await db.prepare(`SELECT endpoint, sub FROM subs WHERE ${where}`).bind(...binds).all();
  await Promise.all(results.map(async (r) => {
    try {
      const res = await sendPush(JSON.parse(r.sub), payload, vapid, subject);
      if (res.gone) await db.prepare('DELETE FROM subs WHERE endpoint = ?').bind(r.endpoint).run();
    } catch { /* 1件の失敗で他を止めない */ }
  }));
}

function cleanOrder(body) {
  const items = Array.isArray(body.items) ? body.items.slice(0, 300).map((it) => ({
    productId: str(it.productId, 80), model: str(it.model, 80), name: str(it.name, 200), maker: str(it.maker, 60),
    boxQty: it.boxQty ? int(it.boxQty, 0, 100000) : null, unit: str(it.unit, 10) || '個',
    boxes: int(it.boxes, 0, 100000), loose: int(it.loose, 0, 1000000), total: int(it.total, 0, 100000000),
  })).filter((it) => it.model && it.total > 0) : [];
  return {
    items,
    supplierName: str(body.supplierName, 60), deliveryDate: str(body.deliveryDate, 60), place: str(body.place, 200),
    site: str(body.site, 200), note: str(body.note, 1000), text: str(body.text, 20000),
  };
}

export async function onRequest(context) {
  const { request, env, params } = context;
  if (!env.DB) return err('サーバーのデータベース（D1 バインディング DB）が未設定です', 503);
  const auth = await verifyAccess(request, env);
  if (auth.error) return err(auth.error, auth.status);
  const { email } = auth;
  const role = roleOf(env, email);
  const db = env.DB;
  await ensureSchema(db);
  const path = (params.path || []).join('/');
  const method = request.method;
  const subject = `https://${new URL(request.url).host}`;
  const body = method === 'POST' ? await request.json().catch(() => ({})) : {};

  // ---- ログイン情報 ----
  if (path === 'me' && method === 'GET') {
    const vapid = await getVapid(db);
    return json({ email, role, vapidPublicKey: vapid.publicKey });
  }

  // ---- 発注一覧（受注側は全件・発注側は自分の分） ----
  if (path === 'orders' && method === 'GET') {
    const url = new URL(request.url);
    const since = int(url.searchParams.get('since'), 0, 9e15);
    const q = role === 'supplier'
      ? db.prepare('SELECT * FROM orders WHERE updated_at > ? ORDER BY created_at DESC LIMIT 300').bind(since)
      : db.prepare('SELECT * FROM orders WHERE orderer = ? AND updated_at > ? ORDER BY created_at DESC LIMIT 300').bind(email, since);
    const { results = [] } = await q.all();
    return json({ orders: results.map(rowToOrder), now: Date.now() });
  }

  // ---- 発注する（発注側のみ） ----
  if (path === 'orders' && method === 'POST') {
    if (role !== 'orderer') return err('受注側のアカウントでは発注できません', 403);
    const clientId = str(body.clientId, 80);
    const orderNo = str(body.orderNo, 40);
    if (!clientId || !orderNo) return err('発注番号がありません');
    const data = cleanOrder(body);
    if (!data.items.length) return err('発注する商品がありません');
    const exist = await db.prepare('SELECT * FROM orders WHERE orderer = ? AND client_id = ?').bind(email, clientId).first();
    if (exist) return json({ order: rowToOrder(exist), duplicate: true }); // 二重送信は同じ発注を返す
    const now = Date.now();
    const id = crypto.randomUUID();
    const ordererName = str(body.ordererName, 60);
    data.log = [{ status: 'new', at: now, by: email }];
    await db.prepare('INSERT INTO orders (id, client_id, order_no, orderer, orderer_name, status, created_at, updated_at, data) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .bind(id, clientId, orderNo, email, ordererName, 'new', now, now, JSON.stringify(data)).run();
    const order = rowToOrder(await db.prepare('SELECT * FROM orders WHERE id = ?').bind(id).first());
    const sup = suppliersOf(env);
    if (sup.length) {
      const vapid = await getVapid(db);
      const who = ordererName || email;
      context.waitUntil(notify(db, vapid, subject, `role = 'supplier' AND email IN (${sup.map(() => '?').join(',')})`, sup, {
        title: `新しい発注 No.${orderNo}`, body: `${who}／${data.items.length}品目${data.site ? `／${data.site}` : ''}${data.deliveryDate ? `／納期 ${data.deliveryDate}` : ''}`,
        url: `./#orders/${id}`, tag: `order-${id}`,
      }));
    }
    return json({ order }, 201);
  }

  // ---- ステータス変更 ----
  const m = path.match(/^orders\/([0-9a-f-]{36})\/status$/);
  if (m && method === 'POST') {
    const row = await db.prepare('SELECT * FROM orders WHERE id = ?').bind(m[1]).first();
    if (!row || (role === 'orderer' && row.orderer !== email)) return err('発注が見つかりません', 404);
    const next = str(body.status, 20);
    const note = str(body.note, 1000);
    const allowed = (role === 'supplier' ? SUPPLIER_NEXT : ORDERER_NEXT)[row.status] || [];
    if (next !== row.status && !allowed.includes(next)) return err(`「${STATUS_JA[row.status] || row.status}」から「${STATUS_JA[next] || next}」には変更できません`, 409);
    if (!STATUS.includes(next)) return err('ステータスが不正です');
    const data = JSON.parse(row.data);
    const now = Date.now();
    if (role === 'supplier' && body.note !== undefined) data.supplierNote = note;
    data.log = [...(data.log || []), { status: next, at: now, by: email, note: note || undefined }];
    await db.prepare('UPDATE orders SET status = ?, updated_at = ?, data = ? WHERE id = ?').bind(next, now, JSON.stringify(data), row.id).run();
    const order = rowToOrder(await db.prepare('SELECT * FROM orders WHERE id = ?').bind(row.id).first());
    const vapid = await getVapid(db);
    if (role === 'supplier') {
      context.waitUntil(notify(db, vapid, subject, 'email = ?', [row.orderer], {
        title: `発注 No.${row.order_no}：${STATUS_JA[next]}`, body: note || (next === row.status ? '電材屋からメッセージがあります' : `電材屋が「${STATUS_JA[next]}」にしました`),
        url: './#history', tag: `order-${row.id}`,
      }));
    } else {
      const sup = suppliersOf(env);
      if (sup.length) {
        context.waitUntil(notify(db, vapid, subject, `role = 'supplier' AND email IN (${sup.map(() => '?').join(',')})`, sup, {
          title: `発注 No.${row.order_no} がキャンセルされました`, body: row.orderer_name || row.orderer, url: `./#orders/${row.id}`, tag: `order-${row.id}`,
        }));
      }
    }
    return json({ order });
  }

  // ---- 通知の登録・解除・テスト ----
  if (path === 'push/subscribe' && method === 'POST') {
    const s = body.subscription || {};
    if (!/^https:\/\//.test(s.endpoint || '') || !s.keys || !s.keys.p256dh || !s.keys.auth) return err('通知の登録情報が不正です');
    const sub = { endpoint: str(s.endpoint, 1000), keys: { p256dh: str(s.keys.p256dh, 200), auth: str(s.keys.auth, 100) } };
    await db.prepare('INSERT OR REPLACE INTO subs (endpoint, email, role, sub, created_at) VALUES (?, ?, ?, ?, ?)').bind(sub.endpoint, email, role, JSON.stringify(sub), Date.now()).run();
    return json({ ok: true });
  }
  if (path === 'push/unsubscribe' && method === 'POST') {
    await db.prepare('DELETE FROM subs WHERE endpoint = ? AND email = ?').bind(str(body.endpoint, 1000), email).run();
    return json({ ok: true });
  }
  if (path === 'push/test' && method === 'POST') {
    const vapid = await getVapid(db);
    const { results = [] } = await db.prepare('SELECT endpoint, sub FROM subs WHERE email = ?').bind(email).all();
    if (!results.length) return err('この端末の通知が登録されていません');
    const out = await Promise.all(results.map(async (r) => {
      try {
        const res = await sendPush(JSON.parse(r.sub), { title: '通知のテスト', body: 'この端末で通知を受け取れます', url: './', tag: 'test' }, vapid, subject);
        if (res.gone) await db.prepare('DELETE FROM subs WHERE endpoint = ?').bind(r.endpoint).run();
        return res.ok;
      } catch { return false; }
    }));
    return json({ sent: out.filter(Boolean).length, total: out.length });
  }

  return err('見つかりません', 404);
}
