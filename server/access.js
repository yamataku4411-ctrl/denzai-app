// Cloudflare Access のログイン情報（JWT）を検証して、ログイン中のメールアドレスを返す。
// 設定（Cloudflare の環境変数）: ACCESS_TEAM_DOMAIN（例 yourteam.cloudflareaccess.com）, ACCESS_AUD（アプリの Audience タグ）
import { b64u } from './webpush.js';

let certCache = { team: '', at: 0, keys: [] };

async function getKeys(team, fetchImpl) {
  if (certCache.team === team && Date.now() - certCache.at < 3600e3 && certCache.keys.length) return certCache.keys;
  const res = await fetchImpl(`https://${team}/cdn-cgi/access/certs`);
  if (!res.ok) throw new Error('Access の公開鍵を取得できません');
  const { keys = [] } = await res.json();
  certCache = { team, at: Date.now(), keys };
  return keys;
}

const normTeam = (s) => String(s || '').trim().replace(/^https?:\/\//, '').replace(/\/.*$/, '').toLowerCase();

/** 成功時 { email }、失敗時 { error, status } */
export async function verifyAccess(request, env, fetchImpl = fetch) {
  // ローカル開発専用（.dev.vars に DEV_AUTH=1 を置いたときだけ、localhost からのみ有効）
  if (env.DEV_AUTH === '1') {
    const host = new URL(request.url).hostname;
    if (host === 'localhost' || host === '127.0.0.1') {
      const email = request.headers.get('X-Dev-Email');
      if (email) return { email: email.toLowerCase() };
    }
  }
  const team = normTeam(env.ACCESS_TEAM_DOMAIN);
  const aud = String(env.ACCESS_AUD || '').trim();
  if (!team || !aud) return { error: 'サーバーのログイン設定（ACCESS_TEAM_DOMAIN / ACCESS_AUD）が未設定です', status: 503 };
  const token = request.headers.get('Cf-Access-Jwt-Assertion');
  if (!token) return { error: 'ログインしていません', status: 401 };
  const parts = token.split('.');
  if (parts.length !== 3) return { error: 'ログイン情報が不正です', status: 401 };
  let header, claims;
  try {
    header = JSON.parse(new TextDecoder().decode(b64u.dec(parts[0])));
    claims = JSON.parse(new TextDecoder().decode(b64u.dec(parts[1])));
  } catch { return { error: 'ログイン情報が不正です', status: 401 }; }
  if (header.alg !== 'RS256') return { error: 'ログイン情報が不正です', status: 401 };
  let keys;
  try { keys = await getKeys(team, fetchImpl); } catch (e) { return { error: e.message, status: 503 }; }
  const jwk = keys.find((k) => k.kid === header.kid);
  if (!jwk) { certCache.at = 0; return { error: 'ログイン情報の鍵が見つかりません。再読み込みしてください', status: 401 }; }
  const key = await crypto.subtle.importKey('jwk', { kty: jwk.kty, n: jwk.n, e: jwk.e, alg: 'RS256', ext: true }, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['verify']);
  const ok = await crypto.subtle.verify('RSASSA-PKCS1-v1_5', key, b64u.dec(parts[2]), new TextEncoder().encode(`${parts[0]}.${parts[1]}`));
  if (!ok) return { error: 'ログイン情報が不正です', status: 401 };
  const now = Math.floor(Date.now() / 1000);
  const auds = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
  if (!auds.includes(aud)) return { error: 'このアプリ用のログインではありません', status: 403 };
  if (claims.iss !== `https://${team}`) return { error: 'ログイン情報の発行元が違います', status: 403 };
  if (!claims.exp || claims.exp < now) return { error: 'ログインの有効期限が切れました。再読み込みしてください', status: 401 };
  if (!claims.email) return { error: 'メールアドレスが取得できません', status: 401 };
  return { email: String(claims.email).toLowerCase() };
}
