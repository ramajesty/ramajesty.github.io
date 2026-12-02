// @ts-nocheck
// Outline Todo: 通知を送る Supabase Edge Function(名前: notify)
// - 5分ごとに pg_cron から呼ばれ、朝のまとめと「時刻つき期日の少し前」の通知を送る
// - アプリからは「公開鍵の取得」「テスト通知」に使う
// 外部ライブラリは使わず、Web Push(VAPID 署名と暗号化)を Web Crypto で行う。

const SUPABASE_URL = env('SUPABASE_URL');
const SERVICE_KEY = serviceKey();
const CONTACT = 'https://ramajesty.github.io/todo/';

function env(name) {
  return globalThis.Deno?.env.get(name) ?? globalThis.process?.env[name] ?? '';
}
function serviceKey() {
  const legacy = env('SUPABASE_SERVICE_ROLE_KEY');
  if (legacy) return legacy;
  try { return Object.values(JSON.parse(env('SUPABASE_SECRET_KEYS')))[0]; } catch { return ''; }
}

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, GET, OPTIONS',
};
const json = (data, status = 200) => new Response(JSON.stringify(data), { status, headers: { ...CORS, 'Content-Type': 'application/json' } });

// ---------------------------------------------------------------- データベース(REST)
function keyHeaders() {
  return SERVICE_KEY.startsWith('sb_') ? { apikey: SERVICE_KEY } : { apikey: SERVICE_KEY, Authorization: `Bearer ${SERVICE_KEY}` };
}
async function db(path, { method = 'GET', body, prefer } = {}) {
  const res = await fetch(`${SUPABASE_URL}/rest/v1/${path}`, {
    method,
    headers: { ...keyHeaders(), 'Content-Type': 'application/json', ...(prefer && { Prefer: prefer }) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`${method} ${path.split('?')[0]}: ${res.status} ${await res.text()}`);
  const text = await res.text();
  return text ? JSON.parse(text) : null;
}
const q = encodeURIComponent;

async function userFromToken(req) {
  const token = (req.headers.get('authorization') || '').replace(/^Bearer\s+/i, '');
  if (!token) return null;
  const res = await fetch(`${SUPABASE_URL}/auth/v1/user`, { headers: { apikey: SERVICE_KEY, Authorization: `Bearer ${token}` } });
  if (!res.ok) return null;
  return (await res.json())?.id ?? null;
}

// ---------------------------------------------------------------- Web Push
const enc = new TextEncoder();
export const b64u = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
export const unb64u = (s) => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (s.length % 4)) % 4)), (c) => c.charCodeAt(0));
const concat = (...parts) => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let i = 0;
  for (const p of parts) { out.set(p, i); i += p.length; }
  return out;
};

export async function generateVapid() {
  const kp = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
  const jwk = await crypto.subtle.exportKey('jwk', kp.privateKey);
  const pub = new Uint8Array(await crypto.subtle.exportKey('raw', kp.publicKey));
  return { publicKey: b64u(pub), privateJwk: JSON.stringify({ kty: jwk.kty, crv: jwk.crv, x: jwk.x, y: jwk.y, d: jwk.d }) };
}

async function vapidHeader(endpoint, vapid) {
  const key = await crypto.subtle.importKey('jwk', JSON.parse(vapid.privateJwk), { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
  const head = b64u(enc.encode(JSON.stringify({ typ: 'JWT', alg: 'ES256' })));
  const body = b64u(enc.encode(JSON.stringify({ aud: new URL(endpoint).origin, exp: Math.floor(Date.now() / 1000) + 12 * 3600, sub: CONTACT })));
  const sig = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key, enc.encode(`${head}.${body}`));
  return `vapid t=${head}.${body}.${b64u(sig)}, k=${vapid.publicKey}`;
}

async function hkdf(salt, ikm, info, bits) {
  const key = await crypto.subtle.importKey('raw', ikm, 'HKDF', false, ['deriveBits']);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt, info }, key, bits));
}

// RFC 8291 / 8188(aes128gcm)で本文を暗号化する
export async function encryptPayload(sub, text) {
  const uaPublic = unb64u(sub.p256dh);
  const authSecret = unb64u(sub.auth);
  const as = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
  const asPublic = new Uint8Array(await crypto.subtle.exportKey('raw', as.publicKey));
  const uaKey = await crypto.subtle.importKey('raw', uaPublic, { name: 'ECDH', namedCurve: 'P-256' }, false, []);
  const shared = new Uint8Array(await crypto.subtle.deriveBits({ name: 'ECDH', public: uaKey }, as.privateKey, 256));
  const ikm = await hkdf(authSecret, shared, concat(enc.encode('WebPush: info\0'), uaPublic, asPublic), 256);
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const cek = await hkdf(salt, ikm, enc.encode('Content-Encoding: aes128gcm\0'), 128);
  const nonce = await hkdf(salt, ikm, enc.encode('Content-Encoding: nonce\0'), 96);
  const aes = await crypto.subtle.importKey('raw', cek, 'AES-GCM', false, ['encrypt']);
  const cipher = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: nonce }, aes, concat(enc.encode(text), new Uint8Array([2]))));
  const rs = new Uint8Array([0, 0, 16, 0]); // レコードサイズ 4096
  return concat(salt, rs, new Uint8Array([asPublic.length]), asPublic, cipher);
}

// 戻り値: 'ok' | 'gone'(端末側で購読が無効) | 'error'
async function sendPush(sub, message, vapid) {
  try {
    const res = await fetch(sub.endpoint, {
      method: 'POST',
      headers: {
        Authorization: await vapidHeader(sub.endpoint, vapid),
        'Content-Encoding': 'aes128gcm',
        'Content-Type': 'application/octet-stream',
        TTL: '43200',
        Urgency: 'high',
      },
      body: await encryptPayload(sub, JSON.stringify(message)),
    });
    if (res.status === 404 || res.status === 410) return 'gone';
    if (!res.ok) { console.warn('push', res.status, await res.text()); return 'error'; }
    return 'ok';
  } catch (err) {
    console.warn('push', err);
    return 'error';
  }
}

async function loadVapid() {
  const [row] = await db('notify_private?id=eq.1&select=vapid_public,vapid_private,cron_secret');
  if (!row) throw new Error('notify_private がありません。SQL を実行してください');
  if (row.vapid_public && row.vapid_private) return { publicKey: row.vapid_public, privateJwk: row.vapid_private, cronSecret: row.cron_secret };
  // 初回だけ鍵を作って保存する(同時に作られたときは先に保存された方を使う)
  const v = await generateVapid();
  await db('notify_private?id=eq.1&vapid_public=is.null', { method: 'PATCH', body: { vapid_public: v.publicKey, vapid_private: v.privateJwk } });
  const [saved] = await db('notify_private?id=eq.1&select=vapid_public,vapid_private,cron_secret');
  return { publicKey: saved.vapid_public, privateJwk: saved.vapid_private, cronSecret: saved.cron_secret };
}

async function sendToUser(userId, message, vapid) {
  const subs = await db(`push_subscriptions?user_id=eq.${userId}&select=id,endpoint,p256dh,auth,app_url`);
  let sent = 0;
  for (const s of subs) {
    const url = new URL(message.url || '', s.app_url || CONTACT).href;
    const r = await sendPush(s, { ...message, url }, vapid);
    if (r === 'ok') sent++;
    if (r === 'gone') await db(`push_subscriptions?id=eq.${s.id}`, { method: 'DELETE' });
  }
  return { sent, devices: subs.length };
}

// ---------------------------------------------------------------- 本文の読み取り(アプリの syntax.js と同じ書き方)
const DATE_RE = /!\((\d{4})-(\d{2})-(\d{2})(?:\s+(\d{1,2}):(\d{2}))?[^)\n]*\)/;
export function hasTime(content) {
  const m = DATE_RE.exec(content || '');
  return !!(m && m[4]);
}
export function plainTitle(content) {
  return (content || '')
    .replace(/\{\{att:[0-9a-f-]{36}\}\}/g, '📎')
    .replace(/\[([^\[\]\n]+)\]\(((?:onenote:)?https?:\/\/[^\s)]+)\)/g, '$1')
    .replace(/!\([^)\n]*\)/g, '')
    .replace(/\s+/g, ' ').trim() || '(無題)';
}

// ---------------------------------------------------------------- 時刻(利用者のタイムゾーン)
export function localParts(date, tz) {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-US', {
    timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', weekday: 'short', hourCycle: 'h23',
  }).formatToParts(date).map((x) => [x.type, x.value]));
  return { date: `${p.year}-${p.month}-${p.day}`, minutes: +p.hour * 60 + +p.minute, hm: `${+p.hour}:${p.minute}`, weekday: p.weekday };
}
const toMinutes = (hm) => { const [h, m] = String(hm || '8:00').split(':'); return +h * 60 + +m; };

// 朝のまとめを送るか(設定時刻から2時間以内で、今日まだ送っていない)
export function morningDue(s, now) {
  if (!s.morning_enabled) return false;
  const lp = localParts(now, s.tz);
  if (s.weekdays_only && (lp.weekday === 'Sat' || lp.weekday === 'Sun')) return false;
  if (s.last_morning === lp.date) return false;
  const diff = lp.minutes - toMinutes(s.morning_time);
  return diff >= 0 && diff < 120;
}

export function morningMessage(nodes, tz, now) {
  const today = localParts(now, tz).date;
  const todays = [], overdue = [];
  for (const n of nodes) {
    const d = localParts(new Date(n.due_at), tz);
    if (d.date === today) todays.push({ n, d });
    else if (d.date < today) overdue.push({ n, d });
  }
  if (!todays.length && !overdue.length) return null;
  const head = [todays.length && `今日の期日 ${todays.length}件`, overdue.length && `期限切れ ${overdue.length}件`].filter(Boolean).join(' / ');
  const lines = [
    ...todays.map(({ n, d }) => `・${hasTime(n.content) ? `${d.hm} ` : ''}${plainTitle(n.content)}`),
    ...overdue.map(({ n }) => `・(期限切れ) ${plainTitle(n.content)}`),
  ];
  const body = lines.slice(0, 5).join('\n') + (lines.length > 5 ? `\nほか ${lines.length - 5}件` : '');
  return { title: head, body, url: '#/due', tag: 'morning' };
}

// ---------------------------------------------------------------- 定期実行
const LIVE = 'deleted_at=is.null&checked=eq.false&documents.deleted_at=is.null';
const NODE_SELECT = 'select=id,document_id,content,due_at,documents!inner(title,deleted_at)';

async function runUser(s, vapid, now) {
  const result = { morning: 0, reminders: 0 };
  if (morningDue(s, now)) {
    const today = localParts(now, s.tz).date;
    // 先に「送った」と記録して、二重送信を防ぐ
    const marked = await db(`notify_settings?user_id=eq.${s.user_id}&or=(last_morning.is.null,last_morning.neq.${today})`,
      { method: 'PATCH', body: { last_morning: today }, prefer: 'return=representation' });
    if (marked.length) {
      const until = new Date(now.getTime() + 36 * 3600e3).toISOString();
      const nodes = await db(`nodes?user_id=eq.${s.user_id}&${LIVE}&due_at=lt.${q(until)}&${NODE_SELECT}&order=due_at&limit=200`);
      const msg = morningMessage(nodes, s.tz, now);
      if (msg) { await sendToUser(s.user_id, msg, vapid); result.morning = 1; }
    }
  }
  if (s.remind_enabled) {
    const before = Math.max(0, +s.remind_before || 0) * 60e3;
    const from = new Date(now.getTime() - 10 * 60e3).toISOString();
    const to = new Date(now.getTime() + before).toISOString();
    const nodes = await db(`nodes?user_id=eq.${s.user_id}&${LIVE}&due_at=gte.${q(from)}&due_at=lte.${q(to)}&${NODE_SELECT}&order=due_at&limit=50`);
    for (const n of nodes.filter((x) => hasTime(x.content))) {
      const logged = await db('notify_log', {
        method: 'POST', body: { user_id: s.user_id, node_id: n.id, kind: 'remind', due_at: n.due_at },
        prefer: 'resolution=ignore-duplicates,return=representation',
      });
      if (!logged.length) continue; // 送信済み
      const lp = localParts(new Date(n.due_at), s.tz);
      await sendToUser(s.user_id, {
        title: `⏰ ${lp.hm} ${plainTitle(n.content)}`,
        body: n.documents?.title ? `「${n.documents.title}」の項目` : '',
        url: `#/d/${n.document_id}?focus=${n.id}`,
        tag: `remind-${n.id}`,
      }, vapid);
      result.reminders++;
    }
  }
  return result;
}

async function runAll(vapid) {
  const now = new Date();
  const settings = await db('notify_settings?select=*');
  const out = [];
  for (const s of settings) {
    try { out.push(await runUser({ tz: 'Asia/Tokyo', ...s }, vapid, now)); }
    catch (err) { console.error('notify', s.user_id, err); out.push({ error: String(err) }); }
  }
  // 30日より前の送信記録は消す
  await db(`notify_log?sent_at=lt.${q(new Date(now.getTime() - 30 * 86400e3).toISOString())}`, { method: 'DELETE' });
  return out;
}

// ---------------------------------------------------------------- 入口
export async function handler(req) {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: CORS });
  try {
    const body = req.method === 'POST' ? await req.json().catch(() => ({})) : {};
    const action = body.action || new URL(req.url).searchParams.get('action') || 'key';
    const vapid = await loadVapid();
    if (action === 'key') return json({ publicKey: vapid.publicKey });
    if (action === 'run') {
      if (!vapid.cronSecret || req.headers.get('x-cron-secret') !== vapid.cronSecret) return json({ error: 'forbidden' }, 403);
      return json({ ok: true, users: await runAll(vapid) });
    }
    if (action === 'test') {
      const userId = await userFromToken(req);
      if (!userId) return json({ error: 'ログインが必要です' }, 401);
      const r = await sendToUser(userId, { title: '🔔 テスト通知', body: 'この端末で通知を受け取れます', url: '#/due', tag: 'test' }, vapid);
      return json({ ok: true, ...r });
    }
    return json({ error: 'unknown action' }, 400);
  } catch (err) {
    console.error(err);
    return json({ error: String(err?.message || err) }, 500);
  }
}

if (globalThis.Deno?.serve && !globalThis.__NOTIFY_TEST__) Deno.serve(handler);
