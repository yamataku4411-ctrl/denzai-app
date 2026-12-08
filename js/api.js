// 受注サーバー（Cloudflare Pages Functions）との通信と、プッシュ通知の登録
export class ApiError extends Error {
  constructor(message, kind) { super(message); this.kind = kind; }
}

export async function api(path, { method = 'GET', body } = {}) {
  let res;
  try {
    res = await fetch(`api/${path}`, {
      method, cache: 'no-store', credentials: 'same-origin', redirect: 'manual',
      headers: body ? { 'Content-Type': 'application/json' } : {},
      body: body ? JSON.stringify(body) : undefined,
    });
  } catch {
    throw new ApiError('通信できませんでした。電波の良い場所でもう一度お試しください', 'network');
  }
  // Cloudflare Access のログインが切れるとログイン画面へ転送される
  if (res.type === 'opaqueredirect' || res.status === 0) throw new ApiError('ログインの有効期限が切れました。アプリを開き直してログインしてください', 'login');
  if (!(res.headers.get('content-type') || '').includes('application/json')) {
    throw new ApiError('受注サーバーに接続できません（Cloudflare で公開したアプリから開いてください）', 'noserver');
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new ApiError(data.error || `エラーが発生しました（${res.status}）`, res.status === 401 ? 'login' : 'server');
  return data;
}

const toBytes = (b64) => {
  const s = b64.replace(/-/g, '+').replace(/_/g, '/');
  const bin = atob(s + '==='.slice((s.length + 3) % 4));
  return Uint8Array.from(bin, (c) => c.charCodeAt(0));
};
const sameKey = (buf, b64) => {
  if (!buf) return false;
  const a = new Uint8Array(buf); const b = toBytes(b64);
  return a.length === b.length && a.every((v, i) => v === b[i]);
};

export const pushSupported = () => 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;
export const isStandalone = () => window.matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;
export const isIOS = () => /iPhone|iPad|iPod/.test(navigator.userAgent);

/** この端末が通知を受け取る設定になっているか */
export async function pushState(vapidKey) {
  if (!pushSupported()) return 'unsupported';
  if (Notification.permission === 'denied') return 'denied';
  const reg = await navigator.serviceWorker.getRegistration();
  const sub = reg && await reg.pushManager.getSubscription();
  return sub && sameKey(sub.options.applicationServerKey, vapidKey) ? 'on' : 'off';
}

export async function enablePush(vapidKey) {
  if (!pushSupported()) throw new Error('この端末・ブラウザは通知に対応していません');
  const perm = await Notification.requestPermission();
  if (perm !== 'granted') throw new Error('通知が許可されませんでした。端末の設定でこのアプリの通知を許可してください');
  const reg = await navigator.serviceWorker.ready;
  let sub = await reg.pushManager.getSubscription();
  if (sub && !sameKey(sub.options.applicationServerKey, vapidKey)) { await sub.unsubscribe(); sub = null; }
  if (!sub) sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: toBytes(vapidKey) });
  await api('push/subscribe', { method: 'POST', body: { subscription: sub.toJSON() } });
}

export async function disablePush() {
  const reg = await navigator.serviceWorker.getRegistration();
  const sub = reg && await reg.pushManager.getSubscription();
  if (!sub) return;
  await api('push/unsubscribe', { method: 'POST', body: { endpoint: sub.endpoint } }).catch(() => {});
  await sub.unsubscribe();
}
