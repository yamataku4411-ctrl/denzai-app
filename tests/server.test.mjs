// サーバー部品のテスト: Web Push 暗号化（ブラウザ側の復号手順で元に戻るか）・VAPID 署名・Access 検証
import test from 'node:test';
import assert from 'node:assert/strict';
import { b64u, encryptPayload, generateVapidKeys, sendPush } from '../server/webpush.js';
import { verifyAccess } from '../server/access.js';

const te = new TextEncoder();
const concat = (...a) => { const o = new Uint8Array(a.reduce((n, x) => n + x.length, 0)); let i = 0; for (const x of a) { o.set(x, i); i += x.length; } return o; };
async function hkdf(salt, ikm, info, n) {
  const k = await crypto.subtle.importKey('raw', ikm, 'HKDF', false, ['deriveBits']);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt, info }, k, n * 8));
}
async function makeBrowserSub() {
  const kp = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
  const pub = new Uint8Array(await crypto.subtle.exportKey('raw', kp.publicKey));
  const auth = crypto.getRandomValues(new Uint8Array(16));
  return { kp, pub, auth, sub: { endpoint: 'https://push.example.com/abc', keys: { p256dh: b64u.enc(pub), auth: b64u.enc(auth) } } };
}
// RFC 8291 の受信側（ブラウザ）の復号
async function decrypt(b, body) {
  const salt = body.slice(0, 16); const rs = new DataView(body.buffer, body.byteOffset + 16, 4).getUint32(0);
  const idlen = body[20]; const asPub = body.slice(21, 21 + idlen); const ct = body.slice(21 + idlen);
  assert.equal(rs, 4096); assert.equal(idlen, 65);
  const asKey = await crypto.subtle.importKey('raw', asPub, { name: 'ECDH', namedCurve: 'P-256' }, false, []);
  const shared = new Uint8Array(await crypto.subtle.deriveBits({ name: 'ECDH', public: asKey }, b.kp.privateKey, 256));
  const ikm = await hkdf(b.auth, shared, concat(te.encode('WebPush: info\0'), b.pub, asPub), 32);
  const cek = await hkdf(salt, ikm, te.encode('Content-Encoding: aes128gcm\0'), 16);
  const nonce = await hkdf(salt, ikm, te.encode('Content-Encoding: nonce\0'), 12);
  const k = await crypto.subtle.importKey('raw', cek, 'AES-GCM', false, ['decrypt']);
  const plain = new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: nonce }, k, ct));
  assert.equal(plain[plain.length - 1], 2, '最終レコードの区切り');
  return new TextDecoder().decode(plain.slice(0, -1));
}

test('Web Push: 暗号化した通知をブラウザの手順で復号できる', async () => {
  const b = await makeBrowserSub();
  const payload = { title: '新しい発注 No.0001', body: '山田電気／3品目' };
  const body = await encryptPayload(b.sub, payload);
  assert.deepEqual(JSON.parse(await decrypt(b, body)), payload);
});

test('Web Push: VAPID 署名ヘッダーが検証でき、無効な購読は gone になる', async () => {
  const b = await makeBrowserSub();
  const vapid = await generateVapidKeys();
  let captured;
  const fake = async (url, init) => { captured = { url, init }; return new Response('', { status: 410 }); };
  const r = await sendPush(b.sub, { title: 't' }, vapid, 'https://denzai.example', fake);
  assert.equal(r.gone, true);
  const h = captured.init.headers;
  assert.equal(h['Content-Encoding'], 'aes128gcm');
  const [, t, k] = h.Authorization.match(/^vapid t=([^,]+), k=(.+)$/);
  assert.equal(k, vapid.publicKey);
  const [hd, cl, sig] = t.split('.');
  const claims = JSON.parse(new TextDecoder().decode(b64u.dec(cl)));
  assert.equal(claims.aud, 'https://push.example.com');
  assert.equal(claims.sub, 'https://denzai.example');
  const pub = await crypto.subtle.importKey('raw', b64u.dec(vapid.publicKey), { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify']);
  assert.ok(await crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, pub, b64u.dec(sig), te.encode(`${hd}.${cl}`)));
  assert.equal(await decrypt(b, captured.init.body), JSON.stringify({ title: 't' }));
});

// --- Cloudflare Access の JWT 検証 ---
async function makeAccess() {
  const kp = await crypto.subtle.generateKey({ name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' }, true, ['sign', 'verify']);
  const kid = 'k' + Math.random().toString(36).slice(2);
  const jwk = { ...(await crypto.subtle.exportKey('jwk', kp.publicKey)), kid };
  const sign = async (claims) => {
    const h = b64u.enc(te.encode(JSON.stringify({ alg: 'RS256', kid })));
    const c = b64u.enc(te.encode(JSON.stringify(claims)));
    const s = new Uint8Array(await crypto.subtle.sign('RSASSA-PKCS1-v1_5', kp.privateKey, te.encode(`${h}.${c}`)));
    return `${h}.${c}.${b64u.enc(s)}`;
  };
  const fetchImpl = async (url) => { assert.equal(url, 'https://team.cloudflareaccess.com/cdn-cgi/access/certs'); return new Response(JSON.stringify({ keys: [jwk] })); };
  return { sign, fetchImpl };
}
const env = { ACCESS_TEAM_DOMAIN: 'team.cloudflareaccess.com', ACCESS_AUD: 'aud123' };
const req = (token, url = 'https://denzai.pages.dev/api/me', extra = {}) => new Request(url, { headers: { ...(token ? { 'Cf-Access-Jwt-Assertion': token } : {}), ...extra } });
const now = () => Math.floor(Date.now() / 1000);

test('Access: 正しいログインはメールを返す', async () => {
  const a = await makeAccess();
  const t = await a.sign({ aud: ['aud123'], iss: 'https://team.cloudflareaccess.com', exp: now() + 60, email: 'Taro@Example.com' });
  assert.deepEqual(await verifyAccess(req(t), env, a.fetchImpl), { email: 'taro@example.com' });
});

test('Access: 不正・期限切れ・別アプリ・未設定・ヘッダー偽装は拒否', async () => {
  const a = await makeAccess();
  const good = { aud: ['aud123'], iss: 'https://team.cloudflareaccess.com', exp: now() + 60, email: 'a@b.c' };
  assert.equal((await verifyAccess(req(null), env, a.fetchImpl)).status, 401);
  assert.equal((await verifyAccess(req(await a.sign({ ...good, exp: now() - 1 })), env, a.fetchImpl)).status, 401);
  assert.equal((await verifyAccess(req(await a.sign({ ...good, aud: ['other'] })), env, a.fetchImpl)).status, 403);
  assert.equal((await verifyAccess(req(await a.sign({ ...good, iss: 'https://evil.cloudflareaccess.com' })), env, a.fetchImpl)).status, 403);
  const t = await a.sign(good); const [h, c] = t.split('.');
  const forged = `${h}.${b64u.enc(te.encode(JSON.stringify({ ...good, email: 'boss@b.c' })))}.${t.split('.')[2]}`;
  assert.equal((await verifyAccess(req(forged), env, a.fetchImpl)).status, 401);
  assert.equal((await verifyAccess(req(t), {}, a.fetchImpl)).status, 503);
  // 開発用ヘッダーは DEV_AUTH=1 かつ localhost のときだけ
  assert.equal((await verifyAccess(req(null, undefined, { 'X-Dev-Email': 'x@y.z' }), env, a.fetchImpl)).status, 401);
  assert.equal((await verifyAccess(req(null, undefined, { 'X-Dev-Email': 'x@y.z' }), { ...env, DEV_AUTH: '1' }, a.fetchImpl)).status, 401);
  assert.deepEqual(await verifyAccess(req(null, 'http://localhost:8788/api/me', { 'X-Dev-Email': 'x@y.z' }), { ...env, DEV_AUTH: '1' }, a.fetchImpl), { email: 'x@y.z' });
});
